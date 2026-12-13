import { recordScope, type RecordResource } from '@flexa/authz';
import { configKey } from '@flexa/config';
import type { ReportColumnType, z } from '@flexa/contracts';
import { sql, type Db, type SQL } from '@flexa/db';
import type { FieldRegistry } from '@flexa/query-lang';
import { hiddenFields, maskRegistry, recordPredicate, uuidArray, type ShareType } from '../../common/record-access';
import type { TenantRequestContext } from '../../common/request-context';
import { CRM } from '../crm/crm-objects';
import { loadFieldDefs, taskRegistry } from '../tasks/task-fields';
import { taskReadPredicate } from '../tasks/tasks.service';

// The data sets of the report engine (docs/p11-plan.md §7, ADR-0028). A data set is a FROM clause with its read
// predicate, the column that decides the reports.view scope (own / team), its dates, dimensions and measures.
//
// Measures are built from additive parts (counts and sums): the value is a part, or the ratio of two parts. The same
// part expressions fill the daily summary table, so a query answered from the summary and one answered live agree.
// A measure whose parts are not stable over time (they depend on now(), or on rows of other tables that do not touch
// the source row) is never summarized.

export type ColumnType = z.output<typeof ReportColumnType>;

/** What the SQL of a measure depends on: the tenant's currency and time zone, its B2B activity rule and its call
 *  thresholds (call_center.service_level, B146). */
export interface Calc {
  currency: string;
  tz: string;
  /** An open opportunity untouched for this many days is stale (sales_b2b.activity_rules). */
  staleDays: number;
  /** An inbound call answered within this many seconds meets the service level. */
  serviceLevelSec: number;
  /** First contact resolution: no new inbound call from the same number within this many hours. */
  fcrHours: number;
  /** Call-to-sale attribution window (days). */
  attributionDays: number;
}
/** Values for reading a measure's part names only (the SQL is never run). */
export const CALC_PROBE: Calc = { currency: 'XXX', tz: 'UTC', staleDays: 0, serviceLevelSec: 0, fcrHours: 0, attributionDays: 0 };
/** Per-query context: who asks, plus the calculation settings. */
export interface Cx extends Calc {
  t: TenantRequestContext;
}

/** The workspace's name for an outcome code (call_center.dispositions); null for a code removed since. */
const dispositionLabel = (k: SQL): SQL => sql`(
  SELECT x->>'label' FROM jsonb_array_elements(COALESCE(
    (SELECT v.value->'codes' FROM tenant_settings_head h JOIN tenant_settings v USING (tenant_id, scope_type, scope_id, key, version)
     WHERE h.scope_type = 'tenant' AND h.key = 'call_center.dispositions'),
    ${JSON.stringify(configKey('call_center.dispositions')?.default.codes ?? [])}::jsonb)) x
  WHERE x->>'code' = ${k} LIMIT 1)`;

export interface Dimension {
  key: string;
  type: 'text' | 'user' | 'enum' | 'bool';
  sql: SQL;
  enumValues?: readonly string[];
  /** Label of a grouped key (alias `g.k`): a scalar subquery evaluated per result row. */
  label?: (key: SQL) => SQL;
  /** Aggregate giving the natural order of the groups (stage position). */
  order?: SQL;
  /** The summary column this dimension is (ADR-0028 §2). */
  summary?: 'segment' | 'owner';
  /** View field the dimension shows; absent when the field is hidden (field-level security). */
  field?: string;
}

export interface Measure {
  key: string;
  type: ColumnType;
  parts: (cx: Calc) => Record<string, SQL>;
  /** The value: one part (times `scale`), or `num / den` (times `scale`); null when the denominator is 0. */
  value: { part: string; scale?: number } | { num: string; den: string; scale?: number };
  /** Additive and stable: may come from the daily summary. */
  summary: boolean;
  /** Needs the converted amount (`fx.rate`). */
  money?: boolean;
  field?: string;
  /** Extra FROM fragment (lateral subquery) the parts use, by name. */
  join?: keyof typeof JOINS;
}

export interface Dataset {
  key: 'tasks' | 'cases' | 'opportunities' | 'orders' | 'returns' | 'calls';
  modules: readonly string[];
  segment?: 'b2b' | 'b2c';
  /** Resource whose read scope says whether the caller sees every row (summary eligibility). */
  resource: RecordResource;
  fieldType?: ShareType;
  from: SQL;
  /** Fixed conditions (soft delete, segment of the data set): also what the summary refresh uses. */
  fixed: SQL;
  /** The caller's read predicate (record scope). */
  visible: (tx: Db, t: TenantRequestContext) => Promise<SQL>;
  owner: SQL;
  segmentSql: SQL;
  /** Date fields by name: `timestamptz` expressions unless listed in `plainDates`. */
  dates: Readonly<Record<string, SQL>>;
  plainDates?: ReadonlySet<string>;
  /** The view field each date shows (field-level security): a hidden one can be neither grouped by nor a period date. */
  dateFields?: Readonly<Record<string, string>>;
  defaultDate: string;
  /** The date the daily summary is keyed by; none = never summarized. */
  summaryDate?: string;
  /** The currency conversion: the amount (unconverted rows are counted), its currency and the day of the rate. */
  fx?: { amount: SQL; currency: SQL; day: (cx: Calc) => SQL };
  /** A source row (or what it is grouped by) changed after the watermark `wm`: its days are summarized again. */
  changed?: (wm: SQL) => SQL;
  registry: (tx: Db, t: TenantRequestContext) => Promise<FieldRegistry>;
  dimensions: readonly Dimension[];
  measures: readonly Measure[];
}

// ---------------------------------------------------------------- shared pieces
const n = (cond?: SQL): SQL => (cond ? sql`count(*) FILTER (WHERE ${cond})` : sql`count(*)`);
const hours = (from: SQL, to: SQL): SQL => sql`extract(epoch FROM (${to} - ${from})) / 3600`;
/** A condition, or one that depends on the calculation settings. */
type Cond = SQL | ((cx: Calc) => SQL);
const at = (c: Cond, cx: Calc): SQL => (typeof c === 'function' ? c(cx) : c);
const countM = (key: string, cond?: Cond, summary = true): Measure => ({ key, type: 'number', parts: (cx) => ({ v: n(cond === undefined ? undefined : at(cond, cx)) }), value: { part: 'v' }, summary });
const rateM = (key: string, num: Cond, den: Cond, summary: boolean): Measure => ({
  key, type: 'percent', parts: (cx) => ({ n: n(at(num, cx)), d: n(at(den, cx)) }), value: { num: 'n', den: 'd', scale: 100 }, summary,
});
const userLabel = (k: SQL): SQL => sql`(SELECT u.display_name FROM users u WHERE u.id = ${k}::uuid)`;
const statusLabel = (k: SQL): SQL => sql`(SELECT COALESCE(st.label_i18n ->> 'tr', st.label_i18n ->> 'en', st.key) FROM statuses st WHERE st.key = ${k} ORDER BY st.created_at LIMIT 1)`;
const day = (ts: SQL, cx: Calc): SQL => sql`(${ts} AT TIME ZONE ${cx.tz})::date`;
const today = (cx: Calc): SQL => sql`(now() AT TIME ZONE ${cx.tz})::date`;
const userDim = (key: string, col: SQL, extra: Partial<Dimension> = {}): Dimension => ({ key, type: 'user', sql: col, label: userLabel, ...extra });

/** SLA clocks of the record (alias `sla`): met and finished (met or breached). */
const JOINS = {
  slaTask: sql`LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE st.state = 'met') AS met, count(*) FILTER (WHERE st.state IN ('met', 'breached')) AS done
    FROM sla_timers st WHERE st.record_type = 'task' AND st.record_id = t.id) sla ON true`,
  slaCase: sql`LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE st.state = 'met') AS met, count(*) FILTER (WHERE st.state IN ('met', 'breached')) AS done
    FROM sla_timers st WHERE st.record_type = 'case' AND st.record_id = t.id) sla ON true`,
} as const;
const slaM: Measure['parts'] = () => ({ n: sql`COALESCE(sum(sla.met), 0)`, d: sql`COALESCE(sum(sla.done), 0)` });

const STATUS_DIMS: Dimension[] = [
  { key: 'status', type: 'text', sql: sql`s.key`, label: statusLabel, order: sql`min(s.position)` },
  { key: 'statusCategory', type: 'enum', sql: sql`s.category`, enumValues: ['open', 'in_progress', 'closed'] },
];
const SEGMENTS = ['b2b', 'b2c'] as const;

async function crmRegistry(tx: Db, t: TenantRequestContext, type: 'case' | 'opportunity'): Promise<FieldRegistry> {
  const def = CRM[type];
  return maskRegistry(t, type, await def.shape.registry(tx), def.viewFieldOf);
}

// ---------------------------------------------------------------- tasks
const TASKS: Dataset = {
  key: 'tasks',
  modules: ['core'],
  resource: 'core.task',
  fieldType: 'task',
  from: sql`tasks t JOIN statuses s ON s.tenant_id = t.tenant_id AND s.id = t.status_id`,
  fixed: sql`t.deleted_at IS NULL`,
  visible: (tx, t) => taskReadPredicate(tx, t),
  owner: sql`COALESCE(t.assignee_user_id, t.owner_user_id)`,
  segmentSql: sql`t.segment`,
  dates: { created: sql`t.created_at`, due: sql`t.due_at`, closed: sql`t.closed_at` },
  dateFields: { created: 'createdAt', due: 'dueAt', closed: 'closedAt' },
  defaultDate: 'created',
  summaryDate: 'created',
  changed: (wm) => sql`t.updated_at > ${wm}`,
  registry: async (tx) => taskRegistry(await loadFieldDefs(tx, 'task')),
  dimensions: [
    ...STATUS_DIMS,
    { key: 'priority', type: 'enum', sql: sql`t.priority::text`, enumValues: ['0', '1', '2', '3', '4'] },
    userDim('person', sql`COALESCE(t.assignee_user_id, t.owner_user_id)`, { summary: 'owner' }),
    userDim('assignee', sql`t.assignee_user_id`),
    { key: 'queue', type: 'text', sql: sql`t.queue_id::text`, label: (k) => sql`(SELECT q.name FROM queues q WHERE q.id = ${k}::uuid)` },
    { key: 'segment', type: 'enum', sql: sql`t.segment::text`, enumValues: SEGMENTS, summary: 'segment' },
    { key: 'overdue', type: 'bool', sql: sql`(t.closed_at IS NULL AND t.due_at < now())::text` },
    { key: 'relatedType', type: 'text', sql: sql`t.related_type` },
  ],
  measures: [
    countM('count'),
    countM('open', sql`t.closed_at IS NULL`),
    countM('closed', sql`t.closed_at IS NOT NULL`),
    countM('overdue', sql`t.closed_at IS NULL AND t.due_at < now()`, false),
    {
      key: 'avgResolutionHours', type: 'hours', summary: true, value: { num: 's', den: 'c' },
      parts: () => ({ s: sql`COALESCE(sum(${hours(sql`t.created_at`, sql`t.closed_at`)}) FILTER (WHERE t.closed_at IS NOT NULL), 0)`, c: n(sql`t.closed_at IS NOT NULL`) }),
    },
    { key: 'slaCompliance', type: 'percent', summary: false, parts: slaM, value: { num: 'n', den: 'd', scale: 100 }, join: 'slaTask' },
    { key: 'estimateHours', type: 'hours', summary: true, parts: () => ({ m: sql`COALESCE(sum(t.estimate_minutes), 0)` }), value: { part: 'm', scale: 1 / 60 }, field: 'estimateMinutes' },
  ],
};

// ---------------------------------------------------------------- cases
const CASES: Dataset = {
  key: 'cases',
  modules: ['crm'],
  resource: 'crm.case',
  fieldType: 'case',
  from: CRM.case.from,
  fixed: sql`t.deleted_at IS NULL`,
  visible: (tx, t) => recordPredicate(tx, t, CRM.case.shape, 'read'),
  owner: sql`t.owner_user_id`,
  segmentSql: sql`t.segment`,
  dates: { created: sql`t.created_at`, closed: sql`t.closed_at` },
  dateFields: { created: 'createdAt', closed: 'closedAt' },
  defaultDate: 'created',
  summaryDate: 'created',
  changed: (wm) => sql`t.updated_at > ${wm}`,
  registry: (tx, t) => crmRegistry(tx, t, 'case'),
  dimensions: [
    ...STATUS_DIMS,
    { key: 'priority', type: 'enum', sql: sql`t.priority::text`, enumValues: ['0', '1', '2', '3', '4'], field: 'priority' },
    { key: 'channel', type: 'enum', sql: sql`t.channel`, enumValues: ['email', 'phone', 'web', 'chat', 'social', 'other'], field: 'channel' },
    { key: 'category', type: 'text', sql: sql`t.category`, field: 'category' },
    userDim('owner', sql`t.owner_user_id`, { summary: 'owner' }),
    { key: 'queue', type: 'text', sql: sql`t.queue_id::text`, label: (k) => sql`(SELECT q.name FROM queues q WHERE q.id = ${k}::uuid)` },
    { key: 'segment', type: 'enum', sql: sql`t.segment::text`, enumValues: SEGMENTS, summary: 'segment' },
  ],
  measures: [
    countM('count'),
    countM('open', sql`t.closed_at IS NULL`),
    countM('closed', sql`t.closed_at IS NOT NULL`),
    {
      key: 'avgResolutionHours', type: 'hours', summary: true, value: { num: 's', den: 'c' },
      parts: () => ({ s: sql`COALESCE(sum(${hours(sql`t.created_at`, sql`t.closed_at`)}) FILTER (WHERE t.closed_at IS NOT NULL), 0)`, c: n(sql`t.closed_at IS NOT NULL`) }),
    },
    { key: 'slaCompliance', type: 'percent', summary: false, parts: slaM, value: { num: 'n', den: 'd', scale: 100 }, join: 'slaCase' },
  ],
};

// ---------------------------------------------------------------- B2B opportunities
/** Won: closed in a stage the pipeline counts as won (probability above zero), as forecast and targets (B86). */
export const WON = sql`(s.category = 'closed' AND EXISTS (SELECT 1 FROM pipeline_stages ps WHERE ps.pipeline_id = t.pipeline_id AND ps.status_id = t.status_id AND ps.probability > 0))`;
const LOST = sql`(s.category = 'closed' AND NOT ${WON})`;
const OPEN_OPP = sql`s.category <> 'closed'`;
const AMOUNT = sql`(t.amount * fx.rate)`;

const OPPORTUNITIES: Dataset = {
  key: 'opportunities',
  modules: ['sales_b2b'],
  segment: 'b2b',
  resource: 'crm.opportunity',
  fieldType: 'opportunity',
  from: CRM.opportunity.from,
  fixed: sql`t.deleted_at IS NULL AND t.segment = 'b2b'`,
  visible: (tx, t) => recordPredicate(tx, t, CRM.opportunity.shape, 'read'),
  owner: sql`t.owner_user_id`,
  segmentSql: sql`t.segment`,
  dates: { created: sql`t.created_at`, closed: sql`t.closed_at`, expectedClose: sql`t.expected_close` },
  plainDates: new Set(['expectedClose']),
  dateFields: { created: 'createdAt', closed: 'closedAt', expectedClose: 'expectedClose' },
  defaultDate: 'created',
  summaryDate: 'created',
  // Won and lost amounts at the rate of the day they closed; open ones at today's rate.
  fx: { amount: sql`t.amount`, currency: sql`t.currency`, day: (cx) => sql`COALESCE(${day(sql`t.closed_at`, cx)}, ${today(cx)})` },
  changed: (wm) => sql`t.updated_at > ${wm}`,
  registry: (tx, t) => crmRegistry(tx, t, 'opportunity'),
  dimensions: [
    { key: 'stage', type: 'text', sql: sql`s.key`, label: statusLabel, order: sql`min(s.position)` },
    STATUS_DIMS[1] as Dimension,
    { key: 'outcome', type: 'enum', sql: sql`CASE WHEN ${WON} THEN 'won' WHEN s.category = 'closed' THEN 'lost' ELSE 'open' END`, enumValues: ['open', 'won', 'lost'] },
    userDim('owner', sql`t.owner_user_id`, { summary: 'owner' }),
    { key: 'pipeline', type: 'text', sql: sql`t.pipeline_id::text`, label: (k) => sql`(SELECT p.name FROM pipelines p WHERE p.id = ${k}::uuid)` },
    { key: 'wonLostReason', type: 'text', sql: sql`t.won_lost_reason`, field: 'wonLostReason' },
  ],
  measures: [
    countM('count'),
    countM('open', OPEN_OPP),
    { key: 'pipelineValue', type: 'money', money: true, field: 'amount', summary: false, parts: () => ({ v: sql`COALESCE(sum(${AMOUNT}) FILTER (WHERE ${OPEN_OPP}), 0)` }), value: { part: 'v' } },
    {
      key: 'weightedValue', type: 'money', money: true, field: 'amount', summary: false, value: { part: 'v' },
      parts: () => ({ v: sql`COALESCE(sum(round(${AMOUNT} * t.probability / 100, 4)) FILTER (WHERE ${OPEN_OPP}), 0)` }),
    },
    countM('wonCount', WON),
    countM('lostCount', LOST),
    { key: 'wonAmount', type: 'money', money: true, field: 'amount', summary: true, parts: () => ({ v: sql`COALESCE(sum(${AMOUNT}) FILTER (WHERE ${WON}), 0)` }), value: { part: 'v' } },
    rateM('winRate', WON, sql`s.category = 'closed'`, true),
    {
      key: 'avgCycleDays', type: 'days', summary: true, value: { num: 's', den: 'c' },
      parts: () => ({ s: sql`COALESCE(sum(extract(epoch FROM (t.closed_at - t.created_at)) / 86400) FILTER (WHERE ${WON}), 0)`, c: n(WON) }),
    },
    {
      key: 'avgDealSize', type: 'money', money: true, field: 'amount', summary: true, value: { num: 's', den: 'c' },
      parts: () => ({ s: sql`COALESCE(sum(${AMOUNT}) FILTER (WHERE ${WON}), 0)`, c: n(sql`${WON} AND fx.rate IS NOT NULL`) }),
    },
    countM('withoutNextStep', sql`${OPEN_OPP} AND NOT EXISTS (SELECT 1 FROM tasks nt WHERE nt.related_type = 'opportunity' AND nt.related_id = t.id AND nt.closed_at IS NULL AND nt.deleted_at IS NULL)`, false),
    { key: 'stale', type: 'number', summary: false, parts: (cx) => ({ v: n(sql`${OPEN_OPP} AND t.updated_at < now() - make_interval(days => ${cx.staleDays})`) }), value: { part: 'v' } },
  ],
};

// ---------------------------------------------------------------- B2C orders and returns
/** Orders of customers the caller may read (alias `o` for the order, `t` for the customer, ADR-0004). */
const ORDER_FROM = sql`orders o JOIN contacts t ON t.id = o.customer_id`;
const LIVE = sql`o.status <> 'cancelled'`;
const TOTAL = sql`((o.totals ->> 'total')::numeric * fx.rate)`;
const ORDER_STATUSES = ['new', 'confirmed', 'preparing', 'shipped', 'delivered', 'cancelled', 'returned'] as const;
const CHANNELS = ['web', 'store', 'phone', 'social'] as const;
const customerVisible = (tx: Db, t: TenantRequestContext): Promise<SQL> => recordPredicate(tx, t, CRM.contact.shape, 'read');
const ownerDimB2c = userDim('owner', sql`t.owner_user_id`, { summary: 'owner' });

const ORDERS: Dataset = {
  key: 'orders',
  modules: ['sales_b2c'],
  segment: 'b2c',
  resource: 'crm.contact',
  from: ORDER_FROM,
  fixed: sql`o.segment = 'b2c' AND t.deleted_at IS NULL`,
  visible: customerVisible,
  owner: sql`t.owner_user_id`,
  segmentSql: sql`o.segment`,
  dates: { created: sql`o.created_at` },
  defaultDate: 'created',
  summaryDate: 'created',
  fx: { amount: sql`(o.totals ->> 'total')::numeric`, currency: sql`o.currency`, day: (cx) => day(sql`o.created_at`, cx) },
  // The customer's owner decides the report owner: a change of owner moves the customer's orders.
  changed: (wm) => sql`(o.updated_at > ${wm} OR t.updated_at > ${wm})`,
  registry: () => Promise.resolve({
    status: { sql: sql`o.status`, type: 'enum', enumValues: ORDER_STATUSES, sortable: true, nullable: false },
    channel: { sql: sql`o.channel`, type: 'enum', enumValues: CHANNELS, sortable: true, nullable: false },
    paymentStatus: { sql: sql`o.payment_status`, type: 'enum', enumValues: ['pending', 'paid', 'failed', 'refunded', 'partially_refunded'], sortable: true, nullable: false },
    campaign: { sql: sql`o.campaign_id`, type: 'uuid', sortable: false },
    customer: { sql: sql`o.customer_id`, type: 'uuid', sortable: false },
    owner: { sql: sql`t.owner_user_id`, type: 'user', sortable: false },
    created: { sql: sql`o.created_at`, type: 'datetime', sortable: true, nullable: false },
    total: { sql: sql`(o.totals ->> 'total')::numeric`, type: 'number', sortable: true },
    currency: { sql: sql`o.currency::text`, type: 'text', sortable: true, nullable: false },
  } satisfies FieldRegistry),
  dimensions: [
    { key: 'status', type: 'enum', sql: sql`o.status`, enumValues: ORDER_STATUSES },
    { key: 'channel', type: 'enum', sql: sql`o.channel`, enumValues: CHANNELS },
    { key: 'paymentStatus', type: 'enum', sql: sql`o.payment_status`, enumValues: ['pending', 'paid', 'failed', 'refunded', 'partially_refunded'] },
    { key: 'campaign', type: 'text', sql: sql`o.campaign_id::text`, label: (k) => sql`(SELECT cm.name FROM campaigns cm WHERE cm.id = ${k}::uuid)` },
    { key: 'coupon', type: 'bool', sql: sql`(o.coupon_id IS NOT NULL)::text` },
    ownerDimB2c,
  ],
  measures: [
    countM('count'),
    countM('cancelled', sql`o.status = 'cancelled'`),
    { key: 'revenue', type: 'money', money: true, summary: true, parts: () => ({ v: sql`COALESCE(sum(${TOTAL}) FILTER (WHERE ${LIVE}), 0)` }), value: { part: 'v' } },
    {
      key: 'aov', type: 'money', money: true, summary: true, value: { num: 's', den: 'c' },
      parts: () => ({ s: sql`COALESCE(sum(${TOTAL}) FILTER (WHERE ${LIVE}), 0)`, c: n(sql`${LIVE} AND fx.rate IS NOT NULL`) }),
    },
    { key: 'discount', type: 'money', money: true, summary: true, parts: () => ({ v: sql`COALESCE(sum((o.totals ->> 'discount')::numeric * fx.rate) FILTER (WHERE ${LIVE}), 0)` }), value: { part: 'v' } },
    // A repeat order: not the customer's first (an order's place in its customer's history never changes).
    // It depends on the customer's other orders (a cancelled first order makes the next one a first), which the
    // summary's change tracking does not see: always live.
    countM('repeatOrders', sql`${LIVE} AND EXISTS (SELECT 1 FROM orders o2 WHERE o2.customer_id = o.customer_id AND o2.segment = 'b2c' AND o2.status <> 'cancelled' AND o2.created_at < o.created_at)`, false),
    rateM('repeatRate', sql`${LIVE} AND EXISTS (SELECT 1 FROM orders o2 WHERE o2.customer_id = o.customer_id AND o2.segment = 'b2c' AND o2.status <> 'cancelled' AND o2.created_at < o.created_at)`, LIVE, false),
    rateM('returnRate', sql`${LIVE} AND EXISTS (SELECT 1 FROM returns r WHERE r.order_id = o.id AND r.status = 'approved')`, LIVE, false),
    {
      key: 'returnAmount', type: 'money', money: true, summary: false, value: { part: 'v' },
      parts: () => ({ v: sql`COALESCE(sum((SELECT sum(r.amount) FROM returns r WHERE r.order_id = o.id AND r.status = 'approved') * fx.rate), 0)` }),
    },
    { key: 'customers', type: 'number', summary: false, parts: () => ({ v: sql`count(DISTINCT o.customer_id)` }), value: { part: 'v' } },
  ],
};

const RETURN_REASONS = ['damaged', 'wrong_item', 'not_as_described', 'changed_mind', 'other'] as const;
const RETURNS: Dataset = {
  key: 'returns',
  modules: ['sales_b2c'],
  segment: 'b2c',
  resource: 'crm.contact',
  from: sql`returns r JOIN orders o ON o.id = r.order_id JOIN contacts t ON t.id = o.customer_id`,
  fixed: sql`o.segment = 'b2c' AND t.deleted_at IS NULL`,
  visible: customerVisible,
  owner: sql`t.owner_user_id`,
  segmentSql: sql`r.segment`,
  dates: { created: sql`r.created_at`, decided: sql`r.decided_at` },
  defaultDate: 'created',
  fx: { amount: sql`r.amount`, currency: sql`r.currency`, day: (cx) => day(sql`r.created_at`, cx) },
  registry: () => Promise.resolve({
    reason: { sql: sql`r.reason_code`, type: 'enum', enumValues: RETURN_REASONS, sortable: true, nullable: false },
    status: { sql: sql`r.status`, type: 'enum', enumValues: ['requested', 'approved', 'rejected', 'cancelled'], sortable: true, nullable: false },
    channel: { sql: sql`o.channel`, type: 'enum', enumValues: CHANNELS, sortable: true, nullable: false },
    owner: { sql: sql`t.owner_user_id`, type: 'user', sortable: false },
    created: { sql: sql`r.created_at`, type: 'datetime', sortable: true, nullable: false },
    amount: { sql: sql`r.amount`, type: 'number', sortable: true, nullable: false },
  } satisfies FieldRegistry),
  dimensions: [
    { key: 'reason', type: 'enum', sql: sql`r.reason_code`, enumValues: RETURN_REASONS },
    { key: 'status', type: 'enum', sql: sql`r.status`, enumValues: ['requested', 'approved', 'rejected', 'cancelled'] },
    { key: 'channel', type: 'enum', sql: sql`o.channel`, enumValues: CHANNELS },
    ownerDimB2c,
  ],
  measures: [
    countM('count', undefined, false),
    countM('approved', sql`r.status = 'approved'`, false),
    { key: 'amount', type: 'money', money: true, summary: false, parts: () => ({ v: sql`COALESCE(sum(r.amount * fx.rate) FILTER (WHERE r.status <> 'rejected' AND r.status <> 'cancelled'), 0)` }), value: { part: 'v' } },
  ],
};

// ---------------------------------------------------------------- calls
const INBOUND = sql`c.direction = 'in'`;
const ANSWERED = sql`c.answered_at IS NOT NULL`;
const ENDED = sql`c.status = 'ended'`;
/** Abandoned: an inbound call that ended unanswered (the wallboard counts the same way, CC-14). */
export const ABANDONED = sql`${INBOUND} AND ${ENDED} AND c.answered_at IS NULL`;
/** Within the service level: answered within the tenant's threshold (call_center.service_level, B146). */
export const IN_SERVICE_LEVEL = (cx: Pick<Calc, 'serviceLevelSec'>): SQL =>
  sql`${INBOUND} AND ${ANSWERED} AND c.ringing_at IS NOT NULL AND c.answered_at - c.ringing_at <= make_interval(secs => ${cx.serviceLevelSec})`;
const FCR_OK = (cx: Calc): SQL => sql`${INBOUND} AND ${ANSWERED} AND NOT EXISTS (SELECT 1 FROM calls c2 WHERE c2.direction = 'in' AND c2.from_e164 = c.from_e164 AND c2.id <> c.id
  AND COALESCE(c2.ringing_at, c2.created_at) > COALESCE(c.ringing_at, c.created_at) AND COALESCE(c2.ringing_at, c2.created_at) < COALESCE(c.ringing_at, c.created_at) + make_interval(hours => ${cx.fcrHours}))`;
const CONVERTED = (cx: Calc): SQL => sql`${ANSWERED} AND c.related_id IS NOT NULL AND (
  EXISTS (SELECT 1 FROM orders so WHERE so.segment = 'b2c' AND so.customer_id = c.related_id AND so.status <> 'cancelled'
    AND so.created_at >= COALESCE(c.answered_at, c.created_at) AND so.created_at < COALESCE(c.answered_at, c.created_at) + make_interval(days => ${cx.attributionDays}))
  OR EXISTS (SELECT 1 FROM opportunities op JOIN statuses os ON os.id = op.status_id WHERE (op.account_id = c.related_id OR op.primary_contact_id = c.related_id)
    AND op.deleted_at IS NULL AND os.category = 'closed' AND EXISTS (SELECT 1 FROM pipeline_stages ps WHERE ps.pipeline_id = op.pipeline_id AND ps.status_id = op.status_id AND ps.probability > 0)
    AND op.closed_at >= COALESCE(c.answered_at, c.created_at) AND op.closed_at < COALESCE(c.answered_at, c.created_at) + make_interval(days => ${cx.attributionDays})))`;
const STARTED = sql`COALESCE(c.ringing_at, c.created_at)`;

/** Calls the caller sees (alias `c`): own as agent, the team's, or all; never a customer of a segment they lack. */
function callsVisible(_tx: Db, t: TenantRequestContext): Promise<SQL> {
  const segment = sql`(c.customer_segment IS NULL OR c.customer_segment::text = ANY(${`{${t.segments.join(',')}}`}::text[]))`;
  const scope = recordScope(t.authz, 'read', 'call_center.call');
  if (scope.kind === 'none') return Promise.resolve(sql`FALSE`);
  if (scope.kind === 'all') return Promise.resolve(segment);
  const ids = new Set([t.principal.userId]);
  if (scope.team) for (const u of t.access.teamMemberIds) ids.add(u);
  return Promise.resolve(sql`${segment} AND c.agent_user_id = ANY(${uuidArray([...ids])})`);
}

const CALL_DIRECTIONS = ['in', 'out'] as const;
const CALLS: Dataset = {
  key: 'calls',
  modules: ['call_center'],
  resource: 'call_center.call',
  from: sql`calls c`,
  fixed: sql`TRUE`,
  visible: callsVisible,
  owner: sql`c.agent_user_id`,
  segmentSql: sql`c.customer_segment`,
  dates: { started: STARTED, ended: sql`c.ended_at` },
  defaultDate: 'started',
  summaryDate: 'started',
  changed: (wm) => sql`c.updated_at > ${wm}`,
  registry: () => Promise.resolve({
    direction: { sql: sql`c.direction`, type: 'enum', enumValues: CALL_DIRECTIONS, sortable: true, nullable: false },
    status: { sql: sql`c.status`, type: 'enum', enumValues: ['ringing', 'answered', 'held', 'ended'], sortable: true, nullable: false },
    cause: { sql: sql`c.cause`, type: 'enum', enumValues: ['completed', 'busy', 'no_answer', 'failed', 'canceled'], sortable: true },
    agent: { sql: sql`c.agent_user_id`, type: 'user', sortable: false },
    queue: { sql: sql`c.queue_id`, type: 'uuid', sortable: false },
    disposition: { sql: sql`c.disposition_code`, type: 'text', sortable: true },
    segment: { sql: sql`c.customer_segment::text`, type: 'enum', enumValues: SEGMENTS, sortable: true },
    started: { sql: STARTED, type: 'datetime', sortable: true, nullable: false },
    talkSec: { sql: sql`c.talk_sec`, type: 'number', sortable: true },
  } satisfies FieldRegistry),
  dimensions: [
    { key: 'direction', type: 'enum', sql: sql`c.direction`, enumValues: CALL_DIRECTIONS },
    { key: 'outcome', type: 'enum', sql: sql`CASE WHEN ${ANSWERED} THEN 'answered' WHEN ${INBOUND} THEN 'abandoned' ELSE 'unanswered' END`, enumValues: ['answered', 'abandoned', 'unanswered'] },
    { key: 'cause', type: 'enum', sql: sql`c.cause`, enumValues: ['completed', 'busy', 'no_answer', 'failed', 'canceled'] },
    userDim('agent', sql`c.agent_user_id`, { summary: 'owner' }),
    { key: 'queue', type: 'text', sql: sql`c.queue_id::text`, label: (k) => sql`(SELECT q.name FROM telephony_queues q WHERE q.id = ${k}::uuid)` },
    { key: 'disposition', type: 'text', sql: sql`c.disposition_code`, label: dispositionLabel },
    { key: 'segment', type: 'enum', sql: sql`c.customer_segment::text`, enumValues: SEGMENTS, summary: 'segment' },
  ],
  measures: [
    countM('count'),
    countM('inbound', INBOUND),
    countM('outbound', sql`c.direction = 'out'`),
    countM('answered', ANSWERED),
    countM('abandoned', ABANDONED),
    rateM('abandonRate', ABANDONED, sql`${INBOUND} AND ${ENDED}`, true),
    {
      // Handle time: talk + hold + wrap-up (the time from the end of the call to the disposition).
      key: 'ahtSec', type: 'seconds', summary: true, value: { num: 's', den: 'c' },
      parts: () => ({
        s: sql`COALESCE(sum(COALESCE(c.talk_sec, 0) + c.held_sec + COALESCE(GREATEST(extract(epoch FROM (c.wrapped_at - c.ended_at)), 0), 0)) FILTER (WHERE ${ANSWERED} AND ${ENDED}), 0)`,
        c: n(sql`${ANSWERED} AND ${ENDED}`),
      }),
    },
    {
      key: 'asaSec', type: 'seconds', summary: true, value: { num: 's', den: 'c' },
      parts: () => ({
        s: sql`COALESCE(sum(GREATEST(extract(epoch FROM (c.answered_at - c.ringing_at)), 0)) FILTER (WHERE ${INBOUND} AND ${ANSWERED} AND c.ringing_at IS NOT NULL), 0)`,
        c: n(sql`${INBOUND} AND ${ANSWERED} AND c.ringing_at IS NOT NULL`),
      }),
    },
    rateM('serviceLevel', IN_SERVICE_LEVEL, sql`${INBOUND} AND ${ENDED}`, true),
    rateM('fcrRate', FCR_OK, sql`${INBOUND} AND ${ANSWERED}`, false),
    rateM('contactRate', sql`c.direction = 'out' AND ${ANSWERED}`, sql`c.direction = 'out' AND ${ENDED}`, true),
    { key: 'talkHours', type: 'hours', summary: true, parts: () => ({ v: sql`COALESCE(sum(c.talk_sec), 0)` }), value: { part: 'v', scale: 1 / 3600 } },
    countM('convertedCalls', CONVERTED, false),
    rateM('conversionRate', CONVERTED, ANSWERED, false),
  ],
};

export const DATASETS: Readonly<Record<Dataset['key'], Dataset>> = { tasks: TASKS, cases: CASES, opportunities: OPPORTUNITIES, orders: ORDERS, returns: RETURNS, calls: CALLS };
export { JOINS };

/** Is the data set there for the caller (modules on, segment held, rows readable)? Otherwise it does not exist (404). */
export function datasetAvailable(t: TenantRequestContext, d: Dataset): boolean {
  if (!d.modules.every((m) => t.authz.enabledModules.has(m))) return false;
  if (d.segment && !t.segments.includes(d.segment)) return false;
  return recordScope(t.authz, 'read', d.resource).kind !== 'none';
}

/** Dates, dimensions and measures the caller may use: those on hidden fields are left out (FLS). */
export function visibleParts(t: TenantRequestContext, d: Dataset): { dates: string[]; dimensions: Dimension[]; measures: Measure[] } {
  const hidden = d.fieldType ? hiddenFields(t, d.fieldType) : new Set<string>();
  const shown = (field: string | undefined): boolean => !field || !hidden.has(field);
  return {
    dates: Object.keys(d.dates).filter((k) => shown(d.dateFields?.[k])),
    dimensions: d.dimensions.filter((x) => shown(x.field)),
    measures: d.measures.filter((x) => shown(x.field)),
  };
}
