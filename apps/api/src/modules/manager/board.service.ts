import { Inject, Injectable } from '@nestjs/common';
import { can, permissionScope } from '@flexa/authz';
import { ReportQuery, type ManagerBoard, type ManagerPeriod, type ReportPeriod, type ReportSection, type z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { ApprovalsService } from '../approvals/approvals.service';
import { TargetsService } from '../approvals/targets.service';
import { DATASETS, datasetAvailable, visibleParts } from '../reports/datasets';
import { todayIn } from '../reports/engine';
import { reportScope, ReportsService } from '../reports/reports.service';
import type { AgentState } from '../telephony/agent-state';

// The manager's board (MGR-02, docs/p11-plan.md §16). People and figures are the caller's reports.view scope; the
// figures come from the report engine (record predicate, FLS, report pool and cache, ADR-0028).

type Board = z.output<typeof ManagerBoard>;
type Section = z.output<typeof ReportSection>;
type Person = Board['people'][number];
type Query = z.output<typeof ReportQuery>;

/** The board's period as a report period: today, the last seven days, or the month so far. */
export function boardPeriod(period: z.output<typeof ManagerPeriod>, tz: string): z.output<typeof ReportPeriod> {
  if (period === 'today') {
    const today = todayIn(tz);
    return { from: today, until: today };
  }
  return { preset: period === 'week' ? 'last7' : 'thisMonth' };
}

/** The people whose work the caller oversees: their teams (and the people they manage) or every active member. */
export async function scopedPeople(db: DbHandle, t: TenantRequestContext): Promise<{ kind: 'team' | 'all'; people: { id: string; displayName: string }[] }> {
  const scope = reportScope(t);
  if (scope.kind === 'own') throw new ProblemError('FORBIDDEN', 'the board is for people who oversee a team');
  const people = await db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ id: string; display_name: string }>(sql`
    SELECT u.id, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.status = 'active' ${scope.owners ? sql`AND m.user_id = ANY(${uuidArray(scope.owners)})` : sql``}
    ORDER BY u.display_name, u.id`)).rows);
  return { kind: scope.kind, people: people.map((p) => ({ id: p.id, displayName: p.display_name })) };
}

/** The board permission: held, and wider than the person themself (B152). */
export function assertBoard(t: TenantRequestContext): void {
  authorize(t, 'manager.cockpit.view', 'read');
  const s = permissionScope(t.authz, 'manager.cockpit.view', 'read');
  if (s.kind === 'scoped' && !s.team) throw new ProblemError('FORBIDDEN', 'the board is for people who oversee a team');
}

const int = (v: unknown): number => (typeof v === 'number' ? v : v === null || v === undefined ? 0 : Number(v));
const money = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? v.toFixed(2) : '0.00');

/** Values of one section by person (the first grouping key) and its totals, by measure key. */
function byPerson(s: Section | undefined): { rows: Map<string, Record<string, unknown>>; totals: Record<string, unknown> } {
  const rows = new Map<string, Record<string, unknown>>();
  if (!s) return { rows, totals: {} };
  const measures = s.columns.filter((c) => c.kind === 'measure').map((c) => c.key);
  for (const r of s.rows) {
    const id = r.keys[0];
    if (id) rows.set(id, Object.fromEntries(measures.map((m, i) => [m, r.values[i]])));
  }
  return { rows, totals: Object.fromEntries(measures.map((m, i) => [m, s.totals[i]])) };
}

@Injectable()
export class ManagerBoardService {
  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly reports: ReportsService,
    private readonly targets: TargetsService,
    private readonly approvals: ApprovalsService,
  ) {}

  /** `live`: straight from the records, past the report cache (the AI summary's figures must be current). */
  async board(t: TenantRequestContext, period: z.output<typeof ManagerPeriod>, opts: { live?: boolean } = {}): Promise<Board> {
    assertBoard(t);
    const { kind, people } = await scopedPeople(this.db, t);
    const oppMeasures = new Set(visibleParts(t, DATASETS.opportunities).measures.map((m) => m.key));
    const q = (dataset: Query['dataset'], measures: string[], group: string, extra: Partial<Query> = {}): Query =>
      ReportQuery.parse({ dataset, measures, groupBy: [{ field: group }], limit: 500, ...extra });
    // A part of the board needs its data set and every date, grouping and measure it asks for to be visible to the
    // caller (field-level security); otherwise the part is left out, never the whole board.
    const fits = (query: Query): boolean => {
      const d = DATASETS[query.dataset];
      if (!datasetAvailable(t, d)) return false;
      const v = visibleParts(t, d);
      return v.dates.includes(query.dateField ?? d.defaultDate)
        && query.groupBy.every((g) => v.dimensions.some((x) => x.key === g.field))
        && query.measures.every((m) => v.measures.some((x) => x.key === m));
    };
    const parts = {
      tasks: [{ key: 'tasksNow', query: q('tasks', ['open', 'overdue'], 'person'), current: true }, { key: 'tasksClosed', query: q('tasks', ['closed'], 'person', { dateField: 'closed' }), current: false }],
      b2b: [
        { key: 'oppNow', query: q('opportunities', ['open', 'stale', ...(oppMeasures.has('pipelineValue') ? ['pipelineValue'] : [])], 'owner'), current: true },
        { key: 'oppWon', query: q('opportunities', ['wonCount', ...(oppMeasures.has('wonAmount') ? ['wonAmount'] : [])], 'owner', { dateField: 'closed' }), current: false },
      ],
      b2c: [{ key: 'orders', query: q('orders', ['count', 'revenue'], 'owner'), current: false }],
      calls: [{ key: 'calls', query: q('calls', ['count', 'answered', 'ahtSec'], 'agent'), current: false }],
    };
    const has = {
      tasks: parts.tasks.every((s) => fits(s.query)),
      b2b: parts.b2b.every((s) => fits(s.query)),
      b2c: parts.b2c.every((s) => fits(s.query)),
      calls: parts.calls.every((s) => fits(s.query)),
    };
    const wanted = (Object.keys(parts) as (keyof typeof parts)[]).flatMap((k) => (has[k] ? parts[k] : []));

    const result = await this.reports.runSections(t, wanted, boardPeriod(period, t.tenant.timezone), { live: opts.live === true });
    const sec = (key: string) => byPerson(result.sections.find((s) => s.key === key));
    const [tasksNow, tasksClosed, oppNow, oppWon, orders, calls] = ['tasksNow', 'tasksClosed', 'oppNow', 'oppWon', 'orders', 'calls'].map(sec) as [
      ReturnType<typeof byPerson>, ReturnType<typeof byPerson>, ReturnType<typeof byPerson>, ReturnType<typeof byPerson>, ReturnType<typeof byPerson>, ReturnType<typeof byPerson>];

    const ids = people.map((p) => p.id);
    const states = has.calls ? await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ user_id: string; state: AgentState; since: string }>(sql`
      SELECT user_id, state, since FROM agent_states WHERE user_id = ANY(${uuidArray(ids)})`)).rows) : [];
    const withTargets = t.authz.enabledModules.has('sales_tracking') && can(t.authz, 'sales_tracking.target.read', 'read').allow;
    const targets = withTargets ? (await this.targets.list(t, undefined)).data.filter((g) => g.subject.type === 'user') : [];

    const tasksOf = (r: Record<string, unknown> | undefined, c: Record<string, unknown> | undefined) => ({ open: int(r?.open), overdue: int(r?.overdue), closed: int(c?.closed) });
    const b2bOf = (r: Record<string, unknown> | undefined, w: Record<string, unknown> | undefined) => ({
      open: int(r?.open), stale: int(r?.stale), pipelineValue: oppMeasures.has('pipelineValue') ? money(r?.pipelineValue) : null,
      wonCount: int(w?.wonCount), wonAmount: oppMeasures.has('wonAmount') ? money(w?.wonAmount) : null,
    });
    const b2cOf = (r: Record<string, unknown> | undefined) => ({ orders: int(r?.count), revenue: money(r?.revenue) });
    const callsOf = (r: Record<string, unknown> | undefined) => ({ count: int(r?.count), answered: int(r?.answered), ahtSec: r?.ahtSec === null || r?.ahtSec === undefined ? null : Number(r.ahtSec) });

    const rows: Person[] = people.map((p) => {
      const tasks = has.tasks ? tasksOf(tasksNow.rows.get(p.id), tasksClosed.rows.get(p.id)) : null;
      const b2b = has.b2b ? b2bOf(oppNow.rows.get(p.id), oppWon.rows.get(p.id)) : null;
      const st = states.find((s) => s.user_id === p.id);
      const mine = targets.filter((g) => g.subject.id === p.id).map((g) => ({
        id: g.id, metric: g.metric, targetValue: g.targetValue, actual: g.actual, progress: g.progressPercent, elapsed: g.elapsedPercent, atRisk: g.atRisk,
      }));
      const alerts: Person['alerts'] = [];
      if (tasks && tasks.overdue > 0) alerts.push('overdue');
      if (b2b && b2b.stale > 0) alerts.push('stale');
      if (mine.some((g) => g.atRisk)) alerts.push('target_at_risk');
      return {
        user: p,
        tasks,
        b2b,
        b2c: has.b2c ? b2cOf(orders.rows.get(p.id)) : null,
        calls: has.calls ? { ...callsOf(calls.rows.get(p.id)), state: st?.state ?? 'offline', stateSince: st ? new Date(st.since).toISOString() : null } : null,
        targets: mine,
        alerts,
      };
    });

    let pendingApprovals: number | null = null;
    if (t.authz.enabledModules.has('sales_b2b')) pendingApprovals = (await this.approvals.list(t, { box: 'inbox' })).data.length;

    return {
      period: result.period,
      scope: kind,
      currency: result.currency,
      generatedAt: result.generatedAt,
      sections: { tasks: has.tasks, b2b: has.b2b, b2c: has.b2c, calls: has.calls, targets: withTargets },
      people: rows,
      totals: {
        tasks: has.tasks ? tasksOf(tasksNow.totals, tasksClosed.totals) : null,
        b2b: has.b2b ? b2bOf(oppNow.totals, oppWon.totals) : null,
        b2c: has.b2c ? b2cOf(orders.totals) : null,
        calls: has.calls ? callsOf(calls.totals) : null,
      },
      pendingApprovals,
    };
  }
}
