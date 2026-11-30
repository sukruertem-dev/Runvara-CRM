import { Inject, Injectable } from '@nestjs/common';
import type { Leaderboard, LeaderboardMetric, LeaderboardQuery, z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { loadCalc } from '../reports/calc';
import { DATASETS, datasetAvailable, type Dataset } from '../reports/datasets';
import { fxJoin, resolvePeriod } from '../reports/engine';
import { ReportReadModel } from '../reports/read-model';
import { settingValue } from '../telephony/settings';
import { boardPeriod } from './board.service';

// The leaderboard (TRK-06, docs/p11-plan.md §21): off unless the workspace turns it on. It ranks the caller's team (or
// every member) by one total each; no record is returned. It deliberately counts records the viewer may not open
// (B154): the Admin chose to publish these totals. Segment RLS still applies: a measure of a segment the viewer
// lacks is not offered.

type Metric = z.output<typeof LeaderboardMetric>;
/** Each metric is one measure of a report data set, over one of its dates (the same definitions as the reports). */
const METRIC: Readonly<Record<Metric, { dataset: Dataset['key']; measure: string; date: string }>> = {
  wonAmount: { dataset: 'opportunities', measure: 'wonAmount', date: 'closed' },
  wonCount: { dataset: 'opportunities', measure: 'wonCount', date: 'closed' },
  revenue: { dataset: 'orders', measure: 'revenue', date: 'created' },
  callsAnswered: { dataset: 'calls', measure: 'answered', date: 'started' },
  tasksClosed: { dataset: 'tasks', measure: 'closed', date: 'closed' },
};

@Injectable()
export class LeaderboardService {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly rm: ReportReadModel) {}

  async get(t: TenantRequestContext, q: z.output<typeof LeaderboardQuery>): Promise<z.output<typeof Leaderboard>> {
    const setting = await this.db.withTenant(dbCtx(t), (tx) => settingValue(tx, 'sales_tracking.leaderboard'));
    if (setting.enabled !== true) throw new ProblemError('LEADERBOARD_DISABLED', 'the leaderboard is off in this workspace');
    const audience = setting.audience === 'all' ? 'all' : 'team';
    const metrics = (setting.metrics as Metric[]).filter((m) => datasetAvailable(t, DATASETS[METRIC[m].dataset]));
    const metric = q.metric ?? metrics[0];
    if (!metric || !metrics.includes(metric)) throw new ProblemError('NOT_FOUND', 'that measure is not on the leaderboard');
    const def = METRIC[metric];
    const d = DATASETS[def.dataset];
    const m = d.measures.find((x) => x.key === def.measure);
    const date = d.dates[def.date];
    if (!m || !date) throw new ProblemError('NOT_FOUND');
    const range = resolvePeriod(boardPeriod(q.period, t.tenant.timezone), t.tenant.timezone);
    const tz = t.tenant.timezone;

    return this.rm.read(t, async (tx) => {
      const people = (await tx.execute<{ id: string; display_name: string }>(sql`
        SELECT u.id, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.status = 'active' ${audience === 'team' ? sql`AND m.user_id = ANY(${uuidArray([t.principal.userId, ...t.access.teamMemberIds])})` : sql``}`)).rows;
      const calc = await loadCalc(tx, t.tenant.id, { currency: t.tenant.currency, tz }, t.authz.enabledModules);
      const part = m.parts(calc).v;
      if (!part) throw new ProblemError('NOT_FOUND');
      const totals = (await tx.execute<{ k: string; v: string }>(sql`
        SELECT ${d.owner} AS k, (${m.money ? sql`round(${part}, 2)` : part})::text AS v FROM ${d.from}${m.money ? fxJoin(d, calc) : sql``}
        WHERE ${d.fixed} AND ${d.owner} = ANY(${uuidArray(people.map((p) => p.id))})
          AND ${date} >= (${range.from}::date)::timestamp AT TIME ZONE ${tz} AND ${date} < ((${range.until}::date + 1)::timestamp) AT TIME ZONE ${tz}
        GROUP BY 1`)).rows;
      const raw = (id: string): string => totals.find((x) => x.k === id)?.v ?? (m.money ? '0.00' : '0');
      const value = (id: string): number => Number(raw(id));
      const sorted = [...people].sort((a, b) => value(b.id) - value(a.id) || a.display_name.localeCompare(b.display_name, 'tr'));
      let rank = 0;
      let prev: number | null = null;
      const rows = sorted.map((p, i) => {
        const v = value(p.id);
        if (prev === null || v !== prev) rank = i + 1;
        prev = v;
        return { rank, user: { id: p.id, displayName: p.display_name }, value: m.money ? raw(p.id) : v, me: p.id === t.principal.userId };
      });
      return { metric, metrics, audience, period: range, currency: t.tenant.currency, rows };
    });
  }
}
