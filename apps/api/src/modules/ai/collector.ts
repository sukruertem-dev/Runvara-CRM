import { Inject, Injectable } from '@nestjs/common';
import { can, permissionScope } from '@flexa/authz';
import { cleanText, maskPii, type Packet, type PacketItem, type PacketMetric } from '@flexa/ai-gateway';
import { ReportQuery, type ReportSection, type z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { hiddenFields } from '../../common/record-access';
import { DB } from '../../infra/tokens';
import { TargetsService } from '../approvals/targets.service';
import { ManagerBoardService } from '../manager/board.service';
import { DATASETS, datasetAvailable, visibleParts } from '../reports/datasets';
import { todayIn } from '../reports/engine';
import { ReportsService } from '../reports/reports.service';
import { taskReadPredicate } from '../tasks/tasks.service';
import { readableRecord } from './readable';

// The deterministic data collector (ADR-0022 §3, docs/p12-plan.md §4, §9): what the model may talk about, gathered with
// the caller's own rights. Figures come from the report engine (record predicate, reports.view scope, FLS); records
// from the caller's read predicate. Nothing here is written by a model, and nothing reaches it that the caller could
// not open.

type Query = z.output<typeof ReportQuery>;
type Section = z.output<typeof ReportSection>;
type Language = 'tr' | 'en';
export type SummaryTemplate = 'personal' | 'sales' | 'agent' | 'manager' | 'admin';

const LABELS: Record<Language, Record<string, string>> = {
  tr: {
    open_tasks: 'Açık görevler', overdue_tasks: 'Geciken görevler', closed_today: 'Bugün kapanan görevler', open_opps: 'Açık fırsatlar', pipeline: 'Açık fırsat tutarı',
    orders_today: 'Bugünkü siparişler', calls_today: 'Bugün cevaplanan çağrılar', stale_opps: 'Dokunulmamış fırsatlar', aht_today: 'Bugünkü ortalama görüşme süresi',
    callbacks_pending: 'Bekleyen geri aramalar', target: 'Hedef ilerlemesi', team_open_tasks: 'Ekipte açık görevler', team_overdue_tasks: 'Ekipte geciken görevler',
    team_closed_today: 'Ekipte bugün kapanan görevler', team_open_opps: 'Ekipte açık fırsatlar', team_pipeline: 'Ekibin açık fırsat tutarı', team_stale_opps: 'Ekipte dokunulmamış fırsatlar',
    team_won_today: 'Ekipte bugün kazanılan fırsatlar', team_orders_today: 'Ekibin bugünkü siparişleri', team_revenue_today: 'Ekibin bugünkü cirosu', team_calls_today: 'Ekipte bugünkü çağrılar',
    team_answered_today: 'Ekipte cevaplanan çağrılar', team_aht_today: 'Ekibin ortalama görüşme süresi', pending_approvals: 'Kararınızı bekleyen onaylar', people_alerts: 'Uyarısı olan kişiler',
  },
  en: {
    open_tasks: 'Open tasks', overdue_tasks: 'Overdue tasks', closed_today: 'Tasks closed today', open_opps: 'Open opportunities', pipeline: 'Open pipeline value',
    orders_today: 'Orders today', calls_today: 'Calls answered today', stale_opps: 'Untouched opportunities', aht_today: 'Average handling time today',
    callbacks_pending: 'Pending callbacks', target: 'Target progress', team_open_tasks: 'Open tasks in the team', team_overdue_tasks: 'Overdue tasks in the team',
    team_closed_today: 'Tasks the team closed today', team_open_opps: 'Open opportunities in the team', team_pipeline: 'Team pipeline value', team_stale_opps: 'Untouched opportunities in the team',
    team_won_today: 'Opportunities the team won today', team_orders_today: 'Team orders today', team_revenue_today: 'Team revenue today', team_calls_today: 'Team calls today',
    team_answered_today: 'Calls the team answered', team_aht_today: 'Team average handling time', pending_approvals: 'Approvals waiting for you', people_alerts: 'People with alerts',
  },
};
export const label = (language: Language, key: string): string => LABELS[language][key] ?? key;
/** Records listed for the model per list, at most (the rest is counted as truncated). */
const ITEMS = 12;

/** One person's values in a section grouped by person (their row), by measure key. */
export function rowOf(s: Section | undefined, userId: string): Record<string, unknown> {
  if (!s) return {};
  const measures = s.columns.filter((c) => c.kind === 'measure').map((c) => c.key);
  const row = s.rows.find((r) => r.keys[0] === userId);
  return row ? Object.fromEntries(measures.map((m, i) => [m, row.values[i]])) : {};
}
export const num = (v: unknown): number => (typeof v === 'number' ? v : v === null || v === undefined ? 0 : Number(v));
export const decimal = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? v.toFixed(2) : '0.00');

/** A grouped report query. */
export const reportQuery = (dataset: Query['dataset'], measures: string[], group: string, extra: Partial<Query> = {}): Query =>
  ReportQuery.parse({ dataset, measures, groupBy: [{ field: group }], limit: 500, ...extra });

/** Can the caller run this query: the data set is theirs, and every date, grouping and measure is visible to them? */
export function fitsCaller(t: TenantRequestContext, query: Query): boolean {
  const d = DATASETS[query.dataset];
  if (!datasetAvailable(t, d)) return false;
  const v = visibleParts(t, d);
  return v.dates.includes(query.dateField ?? d.defaultDate)
    && query.groupBy.every((g) => v.dimensions.some((x) => x.key === g.field))
    && query.measures.every((m) => v.measures.some((x) => x.key === m));
}

/** The summary template of a person's role (AIS-01…05): who oversees others gets the team or workspace view. */
export function summaryTemplate(t: TenantRequestContext): SummaryTemplate {
  const team = can(t.authz, 'ai_assistant.summary.team');
  const cockpit = can(t.authz, 'manager.cockpit.view', 'read');
  if (team.allow && cockpit.allow) {
    const s = permissionScope(t.authz, 'manager.cockpit.view', 'read');
    if (s.kind === 'all') return 'admin';
    if (s.kind === 'scoped' && s.team) return 'manager';
  }
  if (t.authz.roleKeys.includes('call_agent')) return 'agent';
  if (t.authz.roleKeys.includes('sales_rep')) return 'sales';
  return 'personal';
}

@Injectable()
export class AiCollector {
  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly reports: ReportsService,
    private readonly board: ManagerBoardService,
    private readonly targets: TargetsService,
  ) {}

  /** The caller's day (P12a; the daily summary builds on it): their tasks, pipeline, orders and calls. */
  async day(t: TenantRequestContext, language: Language): Promise<Packet> {
    const me = t.principal.userId;
    const today = todayIn(t.tenant.timezone);
    const wanted = [
      { key: 'tasksNow', query: reportQuery('tasks', ['open', 'overdue'], 'person'), current: true },
      { key: 'tasksClosed', query: reportQuery('tasks', ['closed'], 'person', { dateField: 'closed' }), current: false },
      { key: 'opps', query: reportQuery('opportunities', ['open', 'pipelineValue'], 'owner'), current: true },
      { key: 'orders', query: reportQuery('orders', ['count'], 'owner'), current: false },
      { key: 'calls', query: reportQuery('calls', ['answered'], 'agent'), current: false },
    ].filter((w) => fitsCaller(t, w.query));
    const result = wanted.length ? await this.reports.runSections(t, wanted, { from: today, until: today }, { live: true, only: me }) : null;
    const sec = (k: string) => rowOf(result?.sections.find((s) => s.key === k), me);
    const metrics: Record<string, PacketMetric> = {};
    const has = (k: string) => wanted.some((w) => w.key === k);
    const put = (key: string, value: PacketMetric['value'], unit: PacketMetric['unit']) => { metrics[key] = { label: label(language, key), value, ...(unit ? { unit } : {}) }; };
    if (has('tasksNow')) {
      put('open_tasks', num(sec('tasksNow').open), 'count');
      put('overdue_tasks', num(sec('tasksNow').overdue), 'count');
    }
    if (has('tasksClosed')) put('closed_today', num(sec('tasksClosed').closed), 'count');
    if (has('opps')) {
      put('open_opps', num(sec('opps').open), 'count');
      put('pipeline', decimal(sec('opps').pipelineValue), 'money');
    }
    if (has('orders')) put('orders_today', num(sec('orders').count), 'count');
    if (has('calls')) put('calls_today', num(sec('calls').answered), 'count');

    // The caller's open tasks, soonest first, attributed as the report engine does (the assignee, else the owner: the
    // `person` dimension), so the list and the counts above describe the same tasks; and only what they may read.
    const { rows, total, name } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const pred = await taskReadPredicate(tx, t);
      const mineSql = sql`COALESCE(t.assignee_user_id, t.owner_user_id) = ${me} AND t.closed_at IS NULL AND t.deleted_at IS NULL AND ${pred}`;
      const list = (await tx.execute<{ id: string; title: string; due_at: string | null; priority: number }>(sql`
        SELECT t.id, t.title, t.due_at, t.priority FROM tasks t JOIN statuses s ON s.tenant_id = t.tenant_id AND s.id = t.status_id
        WHERE ${mineSql} ORDER BY t.due_at NULLS LAST, t.priority DESC, t.id LIMIT ${ITEMS}`)).rows;
      const [n] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM tasks t JOIN statuses s ON s.tenant_id = t.tenant_id AND s.id = t.status_id WHERE ${mineSql}`)).rows;
      const [u] = (await tx.execute<{ display_name: string }>(sql`SELECT display_name FROM users WHERE id = ${me}`)).rows;
      return { rows: list, total: n?.n ?? 0, name: u?.display_name ?? '' };
    });
    const now = Date.now();
    return {
      subject: `${maskPii(name)} · ${today}`,
      metrics,
      items: rows.map((r) => ({
        id: `task:${r.id}`, type: 'task', recordId: r.id, title: cleanText(r.title, 140).text,
        fields: { due: r.due_at ? new Date(r.due_at).toISOString().slice(0, 10) : null, overdue: r.due_at !== null && new Date(r.due_at).getTime() < now, priority: r.priority },
      })),
      truncated: Math.max(0, total - rows.length),
    };
  }

  /** The daily summary's packet (AIS-01…05): the caller's day, and what their role adds to it. */
  async summary(t: TenantRequestContext, language: Language, template: SummaryTemplate): Promise<Packet> {
    const base = await this.day(t, language);
    const metrics: Record<string, PacketMetric> = { ...base.metrics };
    const items: PacketItem[] = [...base.items];
    let truncated = base.truncated;
    const put = (key: string, value: PacketMetric['value'], unit: PacketMetric['unit'], text?: string) => { metrics[key] = { label: text ?? label(language, key), value, ...(unit ? { unit } : {}) }; };
    const me = t.principal.userId;
    const today = todayIn(t.tenant.timezone);

    if (template === 'sales' || template === 'agent') {
      const wanted = [
        ...(template === 'sales' ? [{ key: 'stale', query: reportQuery('opportunities', ['stale'], 'owner'), current: true }] : []),
        ...(template === 'agent' ? [{ key: 'aht', query: reportQuery('calls', ['ahtSec'], 'agent'), current: false }] : []),
      ].filter((w) => fitsCaller(t, w.query));
      const r = wanted.length ? await this.reports.runSections(t, wanted, { from: today, until: today }, { live: true, only: me }) : null;
      const sec = (k: string) => rowOf(r?.sections.find((s) => s.key === k), me);
      if (wanted.some((w) => w.key === 'stale')) put('stale_opps', num(sec('stale').stale), 'count');
      if (wanted.some((w) => w.key === 'aht')) {
        const v = sec('aht').ahtSec;
        put('aht_today', v === null || v === undefined ? null : Math.round(Number(v)), 'seconds');
      }
    }
    if (template === 'sales') {
      // Open opportunities closing soonest, and the person's running targets (AIS-02).
      // Field-level security: no name, no listing (the count above stays); a hidden closing date is left out.
      const hidden = hiddenFields(t, 'opportunity');
      const opps = !t.authz.enabledModules.has('sales_b2b') || hidden.has('name') ? [] : await this.db.withTenant(dbCtx(t), async (tx) => {
        const readable = await readableRecord(tx, t, sql`'opportunity'`, sql`o.id`);
        return (await tx.execute<{ id: string; name: string; expected_close: string | null }>(sql`
          SELECT o.id, o.name, to_char(o.expected_close, 'YYYY-MM-DD') AS expected_close FROM opportunities o
          WHERE o.owner_user_id = ${me} AND o.deleted_at IS NULL AND o.closed_at IS NULL AND ${readable}
          ORDER BY o.expected_close NULLS LAST, o.id LIMIT 8`)).rows;
      });
      for (const o of opps) {
        items.push({ id: `opportunity:${o.id}`, type: 'opportunity', recordId: o.id, title: cleanText(o.name, 140).text, fields: { expectedClose: hidden.has('expectedClose') ? null : o.expected_close } });
      }
      if (t.authz.enabledModules.has('sales_tracking') && can(t.authz, 'sales_tracking.target.read', 'read').allow) {
        const mine = (await this.targets.list(t, undefined)).data.filter((g) => g.subject.type === 'user' && g.subject.id === me);
        mine.slice(0, 4).forEach((g, i) => {
          put(`target_${String(i + 1)}`, g.progressPercent, 'percent', `${label(language, 'target')} (${g.metric})`);
          items.push({ id: `target:${g.id}`, type: 'target', recordId: g.id, title: g.metric, fields: { progress: g.progressPercent, elapsed: g.elapsedPercent, atRisk: g.atRisk } });
        });
      }
    }
    if (template === 'agent' && t.authz.enabledModules.has('call_center')) {
      const [c] = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM callbacks WHERE owner_user_id = ${me} AND status = 'pending'`)).rows);
      put('callbacks_pending', c?.n ?? 0, 'count');
    }
    if (template === 'manager' || template === 'admin') {
      // The team (or workspace) board with the caller's own scope (AIS-04, AIS-05).
      const b = await this.board.board(t, 'today', { live: true });
      if (b.totals.tasks) {
        put('team_open_tasks', b.totals.tasks.open, 'count');
        put('team_overdue_tasks', b.totals.tasks.overdue, 'count');
        put('team_closed_today', b.totals.tasks.closed, 'count');
      }
      if (b.totals.b2b) {
        put('team_open_opps', b.totals.b2b.open, 'count');
        if (b.totals.b2b.pipelineValue !== null) put('team_pipeline', b.totals.b2b.pipelineValue, 'money');
        put('team_stale_opps', b.totals.b2b.stale, 'count');
        put('team_won_today', b.totals.b2b.wonCount, 'count');
      }
      if (b.totals.b2c) {
        put('team_orders_today', b.totals.b2c.orders, 'count');
        put('team_revenue_today', b.totals.b2c.revenue, 'money');
      }
      if (b.totals.calls) {
        put('team_calls_today', b.totals.calls.count, 'count');
        put('team_answered_today', b.totals.calls.answered, 'count');
        put('team_aht_today', b.totals.calls.ahtSec === null ? null : Math.round(b.totals.calls.ahtSec), 'seconds');
      }
      if (b.pendingApprovals !== null) put('pending_approvals', b.pendingApprovals, 'count');
      const flagged = b.people.filter((p) => p.alerts.length > 0 && p.user.id !== me);
      put('people_alerts', flagged.length, 'count');
      for (const p of flagged.slice(0, ITEMS)) {
        items.push({
          id: `person:${p.user.id}`, type: 'person', recordId: p.user.id, title: maskPii(p.user.displayName),
          fields: { overdue: p.tasks?.overdue ?? 0, stale: p.b2b?.stale ?? 0, targetAtRisk: p.alerts.includes('target_at_risk') },
        });
      }
      truncated += Math.max(0, flagged.length - ITEMS);
    }
    return { subject: base.subject, metrics, items, truncated };
  }
}
