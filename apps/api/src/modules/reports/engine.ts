import type { ReportPeriod, ReportQuery, ReportSection, z } from '@flexa/contracts';
import { sql, type Db, type SQL } from '@flexa/db';
import { compileQuery } from '@flexa/query-lang';
import { createHash } from 'node:crypto';
import { rqlProblem } from '../../common/keyset-list';
import { ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { CALC_PROBE, DATASETS, JOINS, visibleParts, type Calc, type ColumnType, type Cx, type Dataset, type Dimension, type Measure } from './datasets';

// The report engine (ADR-0028 §1): a query over a data set becomes one SQL statement whose rows and totals come from
// the same GROUPING SETS, filtered by the caller's read predicate and reports.view scope. Wide-scope queries the daily
// summary can answer are read from it instead (§2).

type Query = z.output<typeof ReportQuery>;
type Period = z.output<typeof ReportPeriod>;
type Section = z.output<typeof ReportSection>;

export interface Range { from: string; until: string }

/** Whose rows: null = everyone the record predicate lets through; else the report owners in scope. */
export interface Scope { kind: 'own' | 'team' | 'all'; owners: readonly string[] | null }

// ---------------------------------------------------------------- periods
const iso = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number): string => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

/** Today in a time zone (YYYY-MM-DD). */
export function todayIn(tz: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** A preset relative to today in the tenant's time zone, or the range given (`until` inclusive). */
export function resolvePeriod(p: Period, tz: string, now = new Date()): Range {
  if ('from' in p) return { from: p.from, until: p.until };
  const today = todayIn(tz, now);
  const [y = 1970, m = 1] = today.split('-').map(Number);
  const first = (yy: number, mm: number): string => `${String(yy)}-${String(mm).padStart(2, '0')}-01`;
  switch (p.preset) {
    case 'last7': return { from: addDays(today, -6), until: today };
    case 'last30': return { from: addDays(today, -29), until: today };
    case 'last90': return { from: addDays(today, -89), until: today };
    case 'thisMonth': return { from: first(y, m), until: today };
    case 'lastMonth': {
      const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
      return { from: first(py, pm), until: addDays(first(y, m), -1) };
    }
    case 'thisQuarter': return { from: first(y, Math.floor((m - 1) / 3) * 3 + 1), until: today };
    case 'thisYear': return { from: first(y, 1), until: today };
  }
}

// ---------------------------------------------------------------- planning
interface PlanDim {
  key: string;
  type: ColumnType;
  /** Expression grouped by (live). */
  expr: SQL;
  label?: Dimension['label'];
  order?: SQL;
  /** What the summary groups this by, if it can. */
  summary?: 'segment' | 'owner' | 'date';
  interval?: 'day' | 'week' | 'month';
}

export interface Plan {
  dataset: Dataset;
  dims: PlanDim[];
  measures: Measure[];
  dateField: string;
  range: Range | null;
  filter: SQL | null;
  sort: { by: string; dir: 'asc' | 'desc' } | null;
  limit: number;
}

const INTERVALS = new Set(['day', 'week', 'month']);
const ZONE = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){0,2}$|^UTC$/;

/** A grouping expression is written twice (select list and GROUPING SETS): PostgreSQL matches the two only when they
 *  are the same expression, and two bind parameters are never the same. The interval (one of three words) and the
 *  tenant's IANA zone (checked here) are therefore inlined as literals. */
function literal(value: string, ok: (v: string) => boolean): SQL {
  if (!ok(value)) throw new Error(`refusing to inline ${JSON.stringify(value)}`);
  return sql.raw(`'${value}'`);
}
const intervalLit = (v: string): SQL => literal(v, (x) => INTERVALS.has(x));
const zoneLit = (v: string): SQL => literal(v, (x) => ZONE.test(x));

/** Checks a query against the data set (unknown or hidden names answer UNKNOWN_FIELD) and compiles its filter. */
export async function plan(tx: Db, cx: Cx, q: Query, range: Range | null): Promise<Plan> {
  const d = DATASETS[q.dataset];
  const { dates, dimensions, measures } = visibleParts(cx.t, d);
  const dateField = q.dateField ?? d.defaultDate;
  // A hidden date is unknown, as a period date too (its values would show through the period bounds).
  if (!dates.includes(dateField)) throw new ProblemError('UNKNOWN_FIELD', `"${dateField}" is not a date of ${d.key}`);
  const dims: PlanDim[] = q.groupBy.map((g) => {
    const date = dates.includes(g.field) ? d.dates[g.field] : undefined;
    if (!date && g.field in d.dates) throw new ProblemError('UNKNOWN_FIELD', `unknown dimension "${g.field}"`);
    if (date) {
      const interval = g.interval ?? 'day';
      if (!INTERVALS.has(interval)) throw new ProblemError('VALIDATION_FAILED', 'interval must be day, week or month');
      const local = d.plainDates?.has(g.field) ? sql`(${date})::timestamp` : sql`(${date}) AT TIME ZONE ${zoneLit(cx.tz)}`;
      return {
        key: g.field, type: 'date', interval,
        expr: sql`to_char(date_trunc(${intervalLit(interval)}, ${local}), 'YYYY-MM-DD')`,
        ...(g.field === d.summaryDate ? { summary: 'date' as const } : {}),
      };
    }
    if (g.interval) throw new ProblemError('VALIDATION_FAILED', `"${g.field}" is not a date`);
    const dim = dimensions.find((x) => x.key === g.field);
    if (!dim) throw new ProblemError('UNKNOWN_FIELD', `unknown dimension "${g.field}"`);
    return {
      key: dim.key, type: dim.type, expr: dim.sql,
      ...(dim.label ? { label: dim.label } : {}), ...(dim.order ? { order: dim.order } : {}), ...(dim.summary ? { summary: dim.summary } : {}),
    };
  });
  if (new Set(dims.map((x) => x.key)).size !== dims.length) throw new ProblemError('VALIDATION_FAILED', 'group by a field once');
  const chosen = q.measures.map((key) => {
    const m = measures.find((x) => x.key === key);
    if (!m) throw new ProblemError('UNKNOWN_FIELD', `unknown measure "${key}"`);
    return m;
  });
  let filter: SQL | null = null;
  if (q.filter?.trim()) {
    try {
      filter = compileQuery(q.filter, await d.registry(tx, cx.t), { userId: cx.t.principal.userId, timezone: cx.tz, now: new Date() }).where;
    } catch (e) {
      return rqlProblem(e);
    }
  }
  if (q.sort && q.sort.by !== 'key' && !q.measures.includes(q.sort.by)) throw new ProblemError('UNKNOWN_FIELD', `sort by a measure of the query or "key"`);
  if (q.sort?.by === 'key' && dims.length === 0) throw new ProblemError('VALIDATION_FAILED', 'nothing grouped to sort by');
  return { dataset: d, dims, measures: chosen, dateField, range, filter, sort: q.sort ?? null, limit: q.limit };
}

// ---------------------------------------------------------------- SQL pieces
/** The period as a condition on the plan's date (whole days in the tenant's time zone). */
function periodWhere(p: Plan, tz: string): SQL {
  if (!p.range) return sql`TRUE`;
  const date = p.dataset.dates[p.dateField] as SQL;
  if (p.dataset.plainDates?.has(p.dateField)) return sql`(${date}) BETWEEN ${p.range.from}::date AND ${p.range.until}::date`;
  return sql`(${date}) >= (${p.range.from}::date)::timestamp AT TIME ZONE ${tz} AND (${date}) < (${addDays(p.range.until, 1)}::date)::timestamp AT TIME ZONE ${tz}`;
}

export function fxJoin(d: Dataset, cx: Calc): SQL {
  if (!d.fx) return sql``;
  return sql` CROSS JOIN LATERAL (SELECT CASE WHEN ${d.fx.currency}::text = ${cx.currency} THEN 1::numeric
    ELSE app.fx_to(1::numeric, ${d.fx.currency}::text, ${cx.currency}, ${d.fx.day(cx)}) END AS rate) fx`;
}

/** Part columns `p<i>` of the measures (plus the unconverted count), each named by `measure.part`. */
function partColumns(measures: readonly Measure[], cx: Calc): { name: string; expr: SQL }[] {
  const out: { name: string; expr: SQL }[] = [];
  for (const m of measures) for (const [part, expr] of Object.entries(m.parts(cx))) out.push({ name: `${m.key}.${part}`, expr });
  return out;
}

const UNCONVERTED = '__unconverted';

/** A measure's value from its part columns (alias g): money as exact text for the output, a number to sort by. */
function valueExpr(m: Measure, col: (part: string) => SQL, forSort = false): SQL {
  const v = m.value;
  const scale = v.scale ?? 1;
  const raw = 'part' in v
    ? sql`(${col(v.part)})::numeric * ${scale}`
    : sql`(${col(v.num)})::numeric * ${scale} / NULLIF((${col(v.den)})::numeric, 0)`;
  if (forSort) return raw;
  return m.type === 'money' ? sql`round(${raw}, 2)::text` : m.type === 'number' && 'part' in v && scale === 1 ? sql`(${raw})::float8` : sql`round(${raw}, 2)::float8`;
}

/** Outer query: values from parts, labels, the total row first, then the sort and limit. */
function outer(p: Plan, inner: SQL, cols: { name: string }[]): SQL {
  const colOf = (m: Measure) => (part: string): SQL => sql.raw(`g.p${String(cols.findIndex((c) => c.name === `${m.key}.${part}`))}`);
  const values = p.measures.map((m, i) => sql`${valueExpr(m, colOf(m))} AS ${sql.raw(`v${String(i)}`)}`);
  const labels = p.dims.map((dm, i) => (dm.label ? sql`${dm.label(sql.raw(`g.k${String(i)}`))} AS ${sql.raw(`l${String(i)}`)}` : sql`NULL::text AS ${sql.raw(`l${String(i)}`)}`));
  const unconv = cols.findIndex((c) => c.name === UNCONVERTED);
  const select = [sql`g.total`, ...p.dims.map((_, i) => sql.raw(`g.k${String(i)}`)), ...labels, ...values,
    unconv >= 0 ? sql`(${sql.raw(`g.p${String(unconv)}`)})::int AS unconverted` : sql`0 AS unconverted`];
  let order: SQL;
  const first = p.dims[0];
  if (p.sort?.by === 'key' || (!p.sort && first && (first.type === 'date' || first.order))) {
    const dir = sql.raw(p.sort?.dir === 'desc' ? 'DESC' : 'ASC');
    order = first?.order && p.sort?.by !== 'key' ? sql`g.o0 ${dir} NULLS LAST, g.k0 ${dir}` : sql`g.k0 ${dir} NULLS LAST`;
  } else {
    const idx = p.sort ? p.measures.findIndex((m) => m.key === p.sort?.by) : 0;
    const m = p.measures[Math.max(idx, 0)] as Measure;
    const dir = sql.raw(p.sort?.dir === 'asc' ? 'ASC' : 'DESC');
    order = sql`(${valueExpr(m, colOf(m), true)}) ${dir} NULLS LAST${p.dims.length ? sql`, g.k0` : sql``}`;
  }
  return sql`SELECT ${sql.join(select, sql`, `)} FROM (${inner}) g ORDER BY g.total DESC, ${order} LIMIT ${p.limit + 2}`;
}

function groupClause(exprs: SQL[]): { group: SQL; total: SQL } {
  if (exprs.length === 0) return { group: sql``, total: sql`true` };
  const list = sql.join(exprs, sql`, `);
  return { group: sql` GROUP BY GROUPING SETS ((${list}), ())`, total: sql`(GROUPING(${list}) <> 0)` };
}

// ---------------------------------------------------------------- live
export async function runLive(tx: Db, cx: Cx, p: Plan, scope: Scope): Promise<Section> {
  const d = p.dataset;
  const cols = partColumns(p.measures, cx);
  if (d.fx && p.measures.some((m) => m.money)) cols.push({ name: UNCONVERTED, expr: sql`count(*) FILTER (WHERE ${d.fx.amount} IS NOT NULL AND fx.rate IS NULL)` });
  const joins = [...new Set(p.measures.flatMap((m) => (m.join ? [m.join] : [])))].map((j) => JOINS[j]);
  const fx = d.fx && p.measures.some((m) => m.money) ? fxJoin(d, cx) : sql``;
  const where = [d.fixed, await d.visible(tx, cx.t), periodWhere(p, cx.tz),
    ...(scope.owners ? [sql`${d.owner} = ANY(${uuidArray(scope.owners)})`] : []), ...(p.filter ? [sql`(${p.filter})`] : [])];
  const g = groupClause(p.dims.map((x) => x.expr));
  const inner = sql`SELECT ${g.total} AS total, ${sql.join([
    ...p.dims.map((x, i) => sql`${x.expr} AS ${sql.raw(`k${String(i)}`)}`),
    ...p.dims.map((x, i) => (x.order ? sql`${x.order} AS ${sql.raw(`o${String(i)}`)}` : sql`NULL::text AS ${sql.raw(`o${String(i)}`)}`)),
    ...cols.map((c, i) => sql`(${c.expr}) AS ${sql.raw(`p${String(i)}`)}`),
  ], sql`, `)}
    FROM ${d.from}${fx}${joins.length ? sql` ${sql.join(joins, sql` `)}` : sql``}
    WHERE ${sql.join(where, sql` AND `)}${g.group}`;
  return shape(p, (await tx.execute<Row>(outer(p, inner, cols))).rows, 'live', null);
}

// ---------------------------------------------------------------- summary (ADR-0028 §2)
/** Version of the summary rows of a data set: changes when its summarized parts change, and when the tenant's
 *  currency (amounts are converted into it), time zone (day boundaries) or call thresholds (the service level is
 *  summarized) do. Any change rebuilds it. */
export function summaryDefinition(d: Dataset, calc: Calc): string {
  const parts = d.measures.filter((m) => m.summary).map((m) => `${m.key}:${Object.keys(m.parts(CALC_PROBE)).join(',')}`);
  const thresholds = d.key === 'calls' ? `|${calc.serviceLevelSec}|${calc.fcrHours}|${calc.attributionDays}` : '';
  return createHash('sha256').update(`v3|${calc.currency}|${calc.tz}${thresholds}|${d.summaryDate ?? ''}|${parts.join(';')}`).digest('hex').slice(0, 16);
}

/** Can the summary answer this? Everyone in scope, no filter, groupings it keeps, additive measures only. */
export function summaryEligible(p: Plan, scope: Scope, fullRead: boolean): boolean {
  const d = p.dataset;
  return Boolean(d.summaryDate) && scope.owners === null && fullRead && p.filter === null && p.dateField === d.summaryDate
    && p.dims.every((x) => x.summary !== undefined) && p.measures.every((m) => m.summary);
}

export async function runSummary(tx: Db, cx: Cx, p: Plan, freshAt: string): Promise<Section> {
  const cols = partColumns(p.measures, cx).map((c) => ({ name: c.name, expr: sql`COALESCE(sum((rd.parts ->> ${c.name})::numeric), 0)` }));
  if (p.dataset.fx && p.measures.some((m) => m.money)) cols.push({ name: UNCONVERTED, expr: sql`COALESCE(sum((rd.parts ->> ${UNCONVERTED})::numeric), 0)` });
  const exprOf = (x: PlanDim): SQL => (x.summary === 'date'
    ? sql`to_char(date_trunc(${intervalLit(x.interval ?? 'day')}, rd.day::timestamp), 'YYYY-MM-DD')`
    : x.summary === 'segment' ? sql`rd.segment::text` : sql`rd.owner_user_id::text`);
  const exprs = p.dims.map(exprOf);
  const g = groupClause(exprs);
  const range = p.range ? sql` AND rd.day BETWEEN ${p.range.from}::date AND ${p.range.until}::date` : sql``;
  const inner = sql`SELECT ${g.total} AS total, ${sql.join([
    ...exprs.map((e, i) => sql`${e} AS ${sql.raw(`k${String(i)}`)}`),
    ...p.dims.map((_, i) => sql`NULL::text AS ${sql.raw(`o${String(i)}`)}`),
    ...cols.map((c, i) => sql`${c.expr} AS ${sql.raw(`p${String(i)}`)}`),
  ], sql`, `)}
    FROM report_daily rd WHERE rd.dataset = ${p.dataset.key}${range}${g.group}`;
  return shape(p, (await tx.execute<Row>(outer(p, inner, cols))).rows, 'summary', freshAt);
}

/** Recomputes a data set's summary for some days (all when `days` is null), in the refresh job's transaction. */
export async function refreshDays(tx: Db, tenantId: string, d: Dataset, calc: Calc, days: readonly string[] | null): Promise<number> {
  const summaryDate = d.summaryDate;
  if (!summaryDate) return 0;
  const date = d.dates[summaryDate] as SQL;
  const local = sql`((${date}) AT TIME ZONE ${calc.tz})::date`;
  const measures = d.measures.filter((m) => m.summary);
  const cols = partColumns(measures, calc);
  if (d.fx && measures.some((m) => m.money)) cols.push({ name: UNCONVERTED, expr: sql`count(*) FILTER (WHERE ${d.fx.amount} IS NOT NULL AND fx.rate IS NULL)` });
  const only = days ? sql` AND ${local} = ANY(${`{${days.join(',')}}`}::date[])` : sql``;
  await tx.execute(sql`DELETE FROM report_daily WHERE dataset = ${d.key}${days ? sql` AND day = ANY(${`{${days.join(',')}}`}::date[])` : sql``}`);
  const fx = d.fx && measures.some((m) => m.money) ? fxJoin(d, calc) : sql``;
  const parts = sql`jsonb_build_object(${sql.join(cols.map((c) => sql`${c.name}::text, (${c.expr})`), sql`, `)})`;
  const r = await tx.execute(sql`
    INSERT INTO report_daily (tenant_id, dataset, day, segment, owner_user_id, parts)
    SELECT ${tenantId}::uuid, ${d.key}, ${local}, ${d.segmentSql}, ${d.owner}, ${parts}
    FROM ${d.from}${fx} WHERE ${d.fixed} AND (${date}) IS NOT NULL${only}
    GROUP BY 3, 4, 5`);
  return r.rowCount ?? 0;
}

// ---------------------------------------------------------------- result
type Row = Record<string, unknown> & { total: boolean; unconverted: number };

const DIM_LABEL = (key: string): string => `report.dim.${key}`;
const MEASURE_LABEL = (key: string): string => `report.measure.${key}`;

function shape(p: Plan, rows: Row[], source: 'live' | 'summary', freshAt: string | null): Section {
  const total = rows.find((r) => r.total);
  const body = rows.filter((r) => !r.total);
  const vals = (r: Row | undefined): (number | string | null)[] => p.measures.map((_, i) => {
    const v = r?.[`v${String(i)}`];
    return v === null || v === undefined ? null : typeof v === 'number' || typeof v === 'string' ? v : null;
  });
  const keyOf = (r: Row, i: number): string | null => { const v = r[`k${String(i)}`]; return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null; };
  const labelOf = (r: Row, i: number): string | null => { const v = r[`l${String(i)}`]; return typeof v === 'string' ? v : null; };
  const list = p.dims.length === 0 ? (total ? [total] : []) : body.slice(0, p.limit);
  return {
    key: p.dataset.key,
    titleKey: `report.dataset.${p.dataset.key}`,
    dataset: p.dataset.key,
    chart: p.dims[0]?.type === 'date' ? 'trend' : p.dims.length ? 'bar' : 'table',
    columns: [
      ...p.dims.map((x) => ({ key: x.key, kind: 'dimension' as const, type: x.type, labelKey: DIM_LABEL(x.key) })),
      ...p.measures.map((m) => ({ key: m.key, kind: 'measure' as const, type: m.type, labelKey: MEASURE_LABEL(m.key) })),
    ],
    rows: list.map((r) => ({ keys: p.dims.map((_, i) => keyOf(r, i)), labels: p.dims.map((_, i) => labelOf(r, i)), values: vals(r) })),
    totals: vals(total),
    truncated: body.length > p.limit,
    source,
    freshAt,
    unconverted: total?.unconverted ?? 0,
  };
}
