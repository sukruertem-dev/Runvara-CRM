import { can, permissionScope } from '@flexa/authz';
import type { ReportQuery, ReportSection, z } from '@flexa/contracts';
import { sql, type Db, type SQL } from '@flexa/db';
import { hiddenFields, recordPredicate, uuidArray } from '../../common/record-access';
import type { TenantRequestContext } from '../../common/request-context';
import { CRM } from '../crm/crm-objects';
import { DATASETS, WON, type Cx } from './datasets';
import { fxJoin, type Range, type Scope } from './engine';

// Ready reports (docs/p11-plan.md §9): fixed sections over the data sets, plus three computed ones (burndown,
// forecast against actual, RFM spread). A section whose data set the caller does not have is left out; a report with
// no section left is not there for them.

type Query = z.input<typeof ReportQuery>;
type Section = z.output<typeof ReportSection>;
export type Group = 'work' | 'b2b' | 'b2c' | 'calls' | 'common';

export interface QuerySection {
  key: string;
  chart: Section['chart'];
  query: Omit<Query, 'period'>;
  /** The report's period does not apply (a current state, e.g. open work). */
  current?: boolean;
}
export interface SpecialSection { key: string; special: 'burndown' | 'forecastActual' | 'rfm' }
export interface ReadyReport {
  key: string;
  group: Group;
  sections: readonly (QuerySection | SpecialSection)[];
  /** Extra condition beyond the data sets (sales mode, a permission). */
  when?: (t: TenantRequestContext) => boolean;
}

const q = (key: string, chart: Section['chart'], query: Omit<Query, 'period'>, current = false): QuerySection => ({ key, chart, query, ...(current ? { current } : {}) });
const bothSegments = (t: TenantRequestContext): boolean => t.tenant.salesMode === 'both' && t.segments.includes('b2b') && t.segments.includes('b2c');

export const READY: readonly ReadyReport[] = [
  // Work: tasks and cases
  { key: 'team_workload', group: 'work', sections: [
    q('by_person', 'bar', { dataset: 'tasks', measures: ['open', 'overdue'], groupBy: [{ field: 'person' }], limit: 50 }, true),
    q('by_queue', 'bar', { dataset: 'tasks', measures: ['open', 'overdue'], groupBy: [{ field: 'queue' }], limit: 50 }, true),
  ] },
  { key: 'burndown', group: 'work', sections: [{ key: 'open_by_day', special: 'burndown' }] },
  { key: 'velocity', group: 'work', sections: [
    q('closed_by_week', 'trend', { dataset: 'tasks', measures: ['count'], groupBy: [{ field: 'closed', interval: 'week' }], dateField: 'closed' }),
    q('created_by_week', 'trend', { dataset: 'tasks', measures: ['count'], groupBy: [{ field: 'created', interval: 'week' }] }),
  ] },
  { key: 'resolution_time', group: 'work', sections: [
    q('tasks_by_priority', 'bar', { dataset: 'tasks', measures: ['avgResolutionHours', 'closed'], groupBy: [{ field: 'priority' }], dateField: 'closed', sort: { by: 'key', dir: 'asc' } }),
    q('cases_by_priority', 'bar', { dataset: 'cases', measures: ['avgResolutionHours', 'closed'], groupBy: [{ field: 'priority' }], dateField: 'closed', sort: { by: 'key', dir: 'asc' } }),
  ] },
  { key: 'sla_compliance', group: 'work', sections: [
    q('tasks_by_month', 'trend', { dataset: 'tasks', measures: ['slaCompliance', 'count'], groupBy: [{ field: 'created', interval: 'month' }] }),
    q('cases_by_month', 'trend', { dataset: 'cases', measures: ['slaCompliance', 'count'], groupBy: [{ field: 'created', interval: 'month' }] }),
  ] },
  // B2B
  { key: 'pipeline_value', group: 'b2b', sections: [
    q('by_stage', 'funnel', { dataset: 'opportunities', measures: ['open', 'pipelineValue', 'weightedValue'], groupBy: [{ field: 'stage' }], filter: 'statusCategory != "closed"' }, true),
    q('by_owner', 'bar', { dataset: 'opportunities', measures: ['open', 'pipelineValue', 'weightedValue'], groupBy: [{ field: 'owner' }], filter: 'statusCategory != "closed"', sort: { by: 'pipelineValue', dir: 'desc' } }, true),
  ] },
  { key: 'sales_funnel', group: 'b2b', sections: [
    q('by_stage', 'funnel', { dataset: 'opportunities', measures: ['count'], groupBy: [{ field: 'stage' }] }),
  ] },
  { key: 'win_rate', group: 'b2b', sections: [
    q('by_owner', 'bar', { dataset: 'opportunities', measures: ['winRate', 'wonCount', 'lostCount', 'wonAmount'], groupBy: [{ field: 'owner' }], dateField: 'closed' }),
    q('by_month', 'trend', { dataset: 'opportunities', measures: ['winRate', 'wonCount', 'lostCount'], groupBy: [{ field: 'closed', interval: 'month' }], dateField: 'closed' }),
  ] },
  { key: 'cycle_time', group: 'b2b', sections: [
    q('by_month', 'trend', { dataset: 'opportunities', measures: ['avgCycleDays', 'wonCount'], groupBy: [{ field: 'closed', interval: 'month' }], dateField: 'closed' }),
    q('by_owner', 'bar', { dataset: 'opportunities', measures: ['avgCycleDays', 'wonCount', 'avgDealSize'], groupBy: [{ field: 'owner' }], dateField: 'closed' }),
  ] },
  { key: 'forecast_actual', group: 'b2b', sections: [{ key: 'by_month', special: 'forecastActual' }],
    when: (t) => can(t.authz, 'sales_b2b.forecast.read', 'read').allow && !hiddenFields(t, 'opportunity').has('amount') },
  // B2C
  { key: 'orders_overview', group: 'b2c', sections: [
    q('by_week', 'trend', { dataset: 'orders', measures: ['count', 'revenue', 'aov'], groupBy: [{ field: 'created', interval: 'week' }] }),
    q('by_status', 'bar', { dataset: 'orders', measures: ['count', 'revenue'], groupBy: [{ field: 'status' }] }),
  ] },
  { key: 'channels', group: 'b2c', sections: [
    q('by_channel', 'bar', { dataset: 'orders', measures: ['count', 'revenue', 'aov'], groupBy: [{ field: 'channel' }] }),
  ] },
  { key: 'returns', group: 'b2c', sections: [
    q('rate_by_month', 'trend', { dataset: 'orders', measures: ['returnRate', 'returnAmount', 'count'], groupBy: [{ field: 'created', interval: 'month' }] }),
    q('by_reason', 'bar', { dataset: 'returns', measures: ['count', 'amount'], groupBy: [{ field: 'reason' }] }),
  ] },
  { key: 'repeat_purchase', group: 'b2c', sections: [
    q('by_month', 'trend', { dataset: 'orders', measures: ['repeatRate', 'repeatOrders', 'customers'], groupBy: [{ field: 'created', interval: 'month' }] }),
  ] },
  { key: 'rfm', group: 'b2c', sections: [{ key: 'by_segment', special: 'rfm' }], when: (t) => can(t.authz, 'sales_b2c.rfm.read', 'read').allow },
  { key: 'campaign_effect', group: 'b2c', sections: [
    q('by_campaign', 'bar', { dataset: 'orders', measures: ['count', 'revenue', 'aov', 'discount'], groupBy: [{ field: 'campaign' }] }),
    q('by_coupon', 'bar', { dataset: 'orders', measures: ['count', 'revenue', 'aov'], groupBy: [{ field: 'coupon' }] }),
  ] },
  // Calls
  { key: 'call_kpis', group: 'calls', sections: [
    q('totals', 'table', { dataset: 'calls', measures: ['answered', 'abandonRate', 'serviceLevel', 'ahtSec', 'asaSec', 'fcrRate'] }),
    q('by_day', 'trend', { dataset: 'calls', measures: ['inbound', 'answered', 'abandoned'], groupBy: [{ field: 'started', interval: 'day' }] }),
    q('by_queue', 'bar', { dataset: 'calls', measures: ['inbound', 'abandonRate', 'serviceLevel', 'asaSec'], groupBy: [{ field: 'queue' }] }),
  ] },
  { key: 'agent_performance', group: 'calls', sections: [
    q('by_agent', 'bar', { dataset: 'calls', measures: ['answered', 'ahtSec', 'fcrRate', 'contactRate', 'talkHours'], groupBy: [{ field: 'agent' }] }),
  ] },
  { key: 'dispositions', group: 'calls', sections: [
    q('by_disposition', 'bar', { dataset: 'calls', measures: ['count'], groupBy: [{ field: 'disposition' }], filter: 'disposition IS NOT EMPTY' }),
  ] },
  { key: 'call_to_sale', group: 'calls', sections: [
    q('by_agent', 'bar', { dataset: 'calls', measures: ['answered', 'convertedCalls', 'conversionRate'], groupBy: [{ field: 'agent' }] }),
  ] },
  // Common
  { key: 'person_performance', group: 'common', sections: [
    q('tasks', 'bar', { dataset: 'tasks', measures: ['closed', 'avgResolutionHours'], groupBy: [{ field: 'person' }], dateField: 'closed' }),
    q('b2b', 'bar', { dataset: 'opportunities', measures: ['wonCount', 'wonAmount', 'winRate'], groupBy: [{ field: 'owner' }], dateField: 'closed' }),
    q('b2c', 'bar', { dataset: 'orders', measures: ['count', 'revenue', 'aov'], groupBy: [{ field: 'owner' }] }),
    q('calls', 'bar', { dataset: 'calls', measures: ['answered', 'ahtSec', 'fcrRate'], groupBy: [{ field: 'agent' }] }),
  ] },
  { key: 'activity_compliance', group: 'common', sections: [
    q('opportunities', 'bar', { dataset: 'opportunities', measures: ['open', 'withoutNextStep', 'stale'], groupBy: [{ field: 'owner' }] }, true),
    q('tasks', 'bar', { dataset: 'tasks', measures: ['open', 'overdue'], groupBy: [{ field: 'person' }] }, true),
  ] },
  { key: 'loss_reasons', group: 'common', sections: [
    q('lost_opportunities', 'bar', { dataset: 'opportunities', measures: ['lostCount'], groupBy: [{ field: 'wonLostReason' }], dateField: 'closed', filter: 'statusCategory = "closed"' }),
    q('returns', 'bar', { dataset: 'returns', measures: ['count', 'amount'], groupBy: [{ field: 'reason' }] }),
  ] },
  { key: 'segment_comparison', group: 'common', when: bothSegments, sections: [
    q('tasks', 'bar', { dataset: 'tasks', measures: ['count', 'closed', 'overdue'], groupBy: [{ field: 'segment' }] }),
    q('calls', 'bar', { dataset: 'calls', measures: ['count', 'answered', 'ahtSec'], groupBy: [{ field: 'segment' }] }),
    q('b2b_sales', 'table', { dataset: 'opportunities', measures: ['wonCount', 'wonAmount', 'avgDealSize'], dateField: 'closed' }),
    q('b2c_sales', 'table', { dataset: 'orders', measures: ['count', 'revenue', 'aov'] }),
  ] },
];

export const readyByKey = (key: string): ReadyReport | undefined => READY.find((r) => r.key === key);

// ---------------------------------------------------------------- computed sections
const tsAt = (d: string, tz: string): SQL => sql`(${d}::date)::timestamp AT TIME ZONE ${tz}`;
const nextDay = (d: string): string => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const owners = (col: SQL, scope: Scope): SQL => (scope.owners ? sql`${col} = ANY(${uuidArray(scope.owners)})` : sql`TRUE`);

const special = (key: string, dataset: Section['dataset'], chart: Section['chart'], columns: Section['columns'], rows: Section['rows'], totals: Section['totals']): Section => ({
  key, titleKey: `report.section.${key}`, dataset, chart, columns, rows, totals, truncated: false, source: 'live', freshAt: null, unconverted: 0,
});

/** Open tasks at the end of each day: open at the start, plus created, minus closed, day by day. */
async function burndown(tx: Db, cx: Cx, range: Range, scope: Scope): Promise<Section> {
  const d = DATASETS.tasks;
  const from = tsAt(range.from, cx.tz);
  const end = tsAt(nextDay(range.until), cx.tz);
  const r = await tx.execute<{ k: string; v: number }>(sql`
    WITH base AS MATERIALIZED (
      SELECT ((t.created_at AT TIME ZONE ${cx.tz})::date) AS c, ((t.closed_at AT TIME ZONE ${cx.tz})::date) AS x
      FROM ${d.from} WHERE ${d.fixed} AND ${await d.visible(tx, cx.t)} AND ${owners(d.owner, scope)}
        AND t.created_at < ${end} AND (t.closed_at IS NULL OR t.closed_at >= ${from})),
    ev AS (SELECT c AS day, 1 AS dlt FROM base WHERE c >= ${range.from}::date
           UNION ALL SELECT x, -1 FROM base WHERE x IS NOT NULL AND x <= ${range.until}::date),
    days AS (SELECT generate_series(${range.from}::date, ${range.until}::date, interval '1 day')::date AS day)
    SELECT to_char(days.day, 'YYYY-MM-DD') AS k,
      ((SELECT count(*) FROM base WHERE c < ${range.from}::date) + sum(COALESCE(sum(ev.dlt), 0)) OVER (ORDER BY days.day))::int AS v
    FROM days LEFT JOIN ev ON ev.day = days.day GROUP BY days.day ORDER BY days.day`);
  const rows = r.rows.map((x) => ({ keys: [x.k], labels: [null], values: [x.v] }));
  return special('open_by_day', 'tasks', 'trend',
    [{ key: 'day', kind: 'dimension', type: 'date', labelKey: 'report.dim.day' }, { key: 'openAtEnd', kind: 'measure', type: 'number', labelKey: 'report.measure.openAtEnd' }],
    rows, [rows.at(-1)?.values[0] ?? null]);
}

/** Each month: the forecast of its first snapshot (owners in scope) against the amount won in it. */
async function forecastActual(tx: Db, cx: Cx, range: Range, scope: Scope): Promise<Section> {
  const d = DATASETS.opportunities;
  // Snapshot rows are per owner: the forecast scope narrows them like the forecast screen does.
  const fs = permissionScope(cx.t.authz, 'sales_b2b.forecast.read', 'read');
  const forecastOwners: string[] | null = fs.kind === 'all' ? null : [cx.t.principal.userId, ...(fs.kind === 'scoped' && fs.team ? [...cx.t.access.teamMemberIds, ...cx.t.access.managedMemberIds] : [])];
  const allowed = scope.owners && forecastOwners ? scope.owners.filter((o) => forecastOwners.includes(o)) : scope.owners ?? forecastOwners;
  const ownerOk = (col: SQL): SQL => (allowed ? sql`${col} = ANY(${uuidArray(allowed)})` : sql`TRUE`);
  const r = await tx.execute<{ k: string; f: string | null; a: string | null; p: number | null }>(sql`
    WITH m AS (SELECT to_char(gs, 'YYYY-MM') AS period FROM generate_series(date_trunc('month', ${range.from}::date), ${range.until}::date, interval '1 month') gs),
    snap AS (SELECT DISTINCT ON (f.period) f.period, f.rows FROM forecast_snapshots f WHERE f.period IN (SELECT period FROM m) ORDER BY f.period, f.taken_at),
    fc AS (SELECT snap.period, sum(CASE WHEN e ->> 'currency' = ${cx.currency} THEN (e ->> 'forecast')::numeric
             ELSE app.fx_to((e ->> 'forecast')::numeric, e ->> 'currency', ${cx.currency}, (snap.period || '-01')::date) END) AS v
           FROM snap CROSS JOIN LATERAL jsonb_array_elements(snap.rows) e WHERE ${ownerOk(sql`(e -> 'owner' ->> 'id')::uuid`)} GROUP BY snap.period),
    won AS (SELECT to_char(t.closed_at AT TIME ZONE ${cx.tz}, 'YYYY-MM') AS period, sum(t.amount * fx.rate) AS v
            FROM ${d.from}${fxJoin(d, cx)}
            WHERE ${d.fixed} AND ${await recordPredicate(tx, cx.t, CRM.opportunity.shape, 'read')} AND ${WON} AND ${ownerOk(sql`t.owner_user_id`)}
              AND t.closed_at >= (date_trunc('month', ${range.from}::date))::timestamp AT TIME ZONE ${cx.tz} AND t.closed_at < ${tsAt(nextDay(range.until), cx.tz)}
            GROUP BY 1)
    SELECT m.period || '-01' AS k, round(fc.v, 2)::text AS f, round(won.v, 2)::text AS a, round(won.v * 100 / NULLIF(fc.v, 0), 2)::float8 AS p
    FROM m LEFT JOIN fc USING (period) LEFT JOIN won USING (period) ORDER BY 1`);
  const rows = r.rows.map((x) => ({ keys: [x.k], labels: [null], values: [x.f, x.a, x.p] }));
  const sum = (i: number): string | null => {
    const vals = rows.map((x) => x.values[i]).filter((v): v is string => typeof v === 'string');
    return vals.length ? vals.reduce((a, b) => (Number(a) + Number(b)).toFixed(2)) : null;
  };
  const [tf, ta] = [sum(0), sum(1)];
  return special('by_month', 'opportunities', 'trend', [
    { key: 'month', kind: 'dimension', type: 'date', labelKey: 'report.dim.month' },
    { key: 'forecast', kind: 'measure', type: 'money', labelKey: 'report.measure.forecast' },
    { key: 'actual', kind: 'measure', type: 'money', labelKey: 'report.measure.actual' },
    { key: 'attainment', kind: 'measure', type: 'percent', labelKey: 'report.measure.attainment' },
  ], rows, [tf, ta, tf && ta && Number(tf) !== 0 ? Math.round((Number(ta) * 10000) / Number(tf)) / 100 : null]);
}

/** Customers in scope by RFM segment (the nightly score, B2C-07): a current state. */
async function rfm(tx: Db, cx: Cx, scope: Scope): Promise<Section> {
  const r = await tx.execute<{ k: string; v: number }>(sql`
    SELECT cp.rfm_segment AS k, count(*)::int AS v FROM customer_profiles cp JOIN contacts t ON t.id = cp.contact_id
    WHERE t.deleted_at IS NULL AND cp.rfm_segment IS NOT NULL AND ${await recordPredicate(tx, cx.t, CRM.contact.shape, 'read')} AND ${owners(sql`t.owner_user_id`, scope)}
    GROUP BY 1 ORDER BY 2 DESC`);
  const rows = r.rows.map((x) => ({ keys: [x.k], labels: [null], values: [x.v] }));
  return special('by_segment', 'orders', 'bar', [
    { key: 'rfmSegment', kind: 'dimension', type: 'enum', labelKey: 'report.dim.rfmSegment' },
    { key: 'customers', kind: 'measure', type: 'number', labelKey: 'report.measure.customers' },
  ], rows, [rows.reduce((a, x) => a + (x.values[0] ?? 0), 0)]);
}

export function runSpecial(tx: Db, cx: Cx, s: SpecialSection, range: Range, scope: Scope): Promise<Section> {
  if (s.special === 'burndown') return burndown(tx, cx, range, scope);
  if (s.special === 'forecastActual') return forecastActual(tx, cx, range, scope);
  return rfm(tx, cx, scope);
}

/** The data set a special section needs. */
export const SPECIAL_DATASET: Readonly<Record<SpecialSection['special'], keyof typeof DATASETS>> = { burndown: 'tasks', forecastActual: 'opportunities', rfm: 'orders' };
