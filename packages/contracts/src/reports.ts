import { z } from 'zod';
import { Uuid } from './schemas';

const IsoDate = z.iso.date();

// P11b (docs/p11-plan.md §7–13, ADR-0028): the report engine. Every result is the caller's own: the records they may
// read, narrowed to their reports.view scope (own, team, all); totals and charts included.

export const REPORT_DATASETS = ['tasks', 'cases', 'opportunities', 'orders', 'returns', 'calls'] as const;
export const ReportDataset = z.enum(REPORT_DATASETS);
export const REPORT_PRESETS = ['last7', 'last30', 'last90', 'thisMonth', 'lastMonth', 'thisQuarter', 'thisYear'] as const;
export const REPORT_GROUPS = ['work', 'b2b', 'b2c', 'calls', 'common'] as const;

const Key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]{0,63}$/);

/** A preset relative to today (tenant time zone), or a date range (`until` inclusive), at most 400 days. */
export const ReportPeriod = z.union([
  z.object({ preset: z.enum(REPORT_PRESETS) }).strict(),
  z.object({ from: IsoDate, until: IsoDate }).strict()
    .refine((p) => p.from <= p.until, 'from must not be after until')
    .refine((p) => (Date.parse(p.until) - Date.parse(p.from)) / 86_400_000 <= 400, 'at most 400 days'),
]).openapi('ReportPeriod');

export const ReportGroupBy = z.object({ field: Key, interval: z.enum(['day', 'week', 'month']).optional() }).strict();

export const ReportQuery = z
  .object({
    dataset: ReportDataset,
    measures: z.array(Key).min(1).max(6).refine((m) => new Set(m).size === m.length, 'measures must be distinct'),
    groupBy: z.array(ReportGroupBy).max(2).default([]),
    /** RQL over the data set's fields (same language as list filters). */
    filter: z.string().max(2000).optional(),
    /** The date the period applies to; the data set's main date when left out. */
    dateField: Key.optional(),
    period: ReportPeriod.default({ preset: 'last30' }),
    /** A measure key, or `key` for the first grouping; by the first measure, descending, when left out. */
    sort: z.object({ by: Key, dir: z.enum(['asc', 'desc']) }).strict().optional(),
    limit: z.number().int().min(1).max(500).default(100),
  })
  .strict()
  .openapi('ReportQuery');

export const ReportColumnType = z.enum(['text', 'user', 'enum', 'date', 'bool', 'number', 'money', 'percent', 'hours', 'days', 'seconds']);
export const ReportColumn = z.object({ key: z.string(), kind: z.enum(['dimension', 'measure']), type: ReportColumnType, labelKey: z.string() });
/** Counts and rates are numbers; money is a decimal string in the tenant currency; null = nothing to measure. */
export const ReportValue = z.union([z.number(), z.string(), z.null()]);

export const ReportSection = z
  .object({
    key: z.string(),
    titleKey: z.string(),
    dataset: ReportDataset,
    chart: z.enum(['bar', 'funnel', 'trend', 'table']),
    columns: z.array(ReportColumn),
    rows: z.array(z.object({ keys: z.array(z.string().nullable()), labels: z.array(z.string().nullable()), values: z.array(ReportValue) })),
    /** Over every matching row, not only the rows listed. */
    totals: z.array(ReportValue),
    truncated: z.boolean(),
    /** `summary`: from the daily summary table, as of `freshAt` (ADR-0028 §2). */
    source: z.enum(['live', 'summary']),
    freshAt: z.iso.datetime().nullable(),
    /** Rows with an amount in another currency and no rate for their day: not in the money totals. */
    unconverted: z.number().int(),
  })
  .openapi('ReportSection');

export const ReportResult = z
  .object({
    titleKey: z.string().nullable(),
    period: z.object({ from: IsoDate, until: IsoDate }),
    /** Whose data: the caller's own, their teams', or everyone's (within their segments). */
    scope: z.enum(['own', 'team', 'all']),
    currency: z.string(),
    generatedAt: z.iso.datetime(),
    cached: z.boolean(),
    sections: z.array(ReportSection),
  })
  .openapi('ReportResult');

const FieldInfo = z.object({ key: z.string(), type: z.string(), labelKey: z.string(), enumValues: z.array(z.string()).optional() });
export const ReportCatalog = z
  .object({
    datasets: z.array(z.object({
      key: ReportDataset,
      labelKey: z.string(),
      defaultDateField: z.string(),
      dateFields: z.array(z.string()),
      dimensions: z.array(FieldInfo),
      measures: z.array(z.object({ key: z.string(), type: ReportColumnType, labelKey: z.string(), summary: z.boolean() })),
      /** RQL fields for the filter (their names are what the filter is written with). */
      filterFields: z.array(z.object({ key: z.string(), type: z.string(), enumValues: z.array(z.string()).optional() })),
    })),
    ready: z.array(z.object({ key: z.string(), group: z.enum(REPORT_GROUPS), titleKey: z.string(), descriptionKey: z.string() })),
    canBuild: z.boolean(),
    canSchedule: z.boolean(),
    canExport: z.boolean(),
    scope: z.enum(['own', 'team', 'all']),
  })
  .openapi('ReportCatalog');

export const ReadyReportQuery = z
  .object({ preset: z.enum(REPORT_PRESETS).optional(), from: IsoDate.optional(), until: IsoDate.optional() })
  .strict()
  .refine((q) => (q.from === undefined) === (q.until === undefined), 'from and until go together')
  .refine((q) => !(q.preset && q.from), 'a preset or a range, not both');

export const SavedReportDefinition = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('query'), query: ReportQuery }).strict(),
  z.object({ kind: z.literal('ready'), key: Key, period: ReportPeriod }).strict(),
]).openapi('SavedReportDefinition');

export const SavedReportCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(1000).default(''),
    definition: SavedReportDefinition,
    visibility: z.enum(['private', 'shared']).default('private'),
  })
  .strict()
  .openapi('SavedReportCreate');

export const SavedReportPatch = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(1000).optional(),
    definition: SavedReportDefinition.optional(),
    visibility: z.enum(['private', 'shared']).optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'nothing to change')
  .openapi('SavedReportPatch');

const Person = z.object({ id: Uuid, displayName: z.string() });

export const ReportScheduleInput = z
  .object({
    frequency: z.enum(['daily', 'weekly', 'monthly']),
    hour: z.number().int().min(0).max(23),
    /** ISO weekday, 1 = Monday (weekly only). */
    weekday: z.number().int().min(1).max(7).optional(),
    /** Up to 28 so that every month has it (monthly only). */
    dayOfMonth: z.number().int().min(1).max(28).optional(),
    /** The workspace time zone when left out. */
    timezone: z.string().min(1).max(64).optional(),
    recipients: z.array(Uuid).min(1).max(20).refine((r) => new Set(r).size === r.length, 'recipients must be distinct'),
    format: z.enum(['summary', 'csv']).default('summary'),
    active: z.boolean().default(true),
  })
  .strict()
  .refine((s) => (s.frequency === 'weekly') === (s.weekday !== undefined), 'weekday goes with a weekly schedule')
  .refine((s) => (s.frequency === 'monthly') === (s.dayOfMonth !== undefined), 'dayOfMonth goes with a monthly schedule')
  .openapi('ReportScheduleInput');

export const ReportScheduleView = z
  .object({
    id: Uuid,
    frequency: z.enum(['daily', 'weekly', 'monthly']),
    hour: z.number().int(),
    weekday: z.number().int().nullable(),
    dayOfMonth: z.number().int().nullable(),
    timezone: z.string(),
    recipients: z.array(Person),
    format: z.enum(['summary', 'csv']),
    active: z.boolean(),
    nextRunAt: z.iso.datetime(),
    lastRunAt: z.iso.datetime().nullable(),
  })
  .openapi('ReportScheduleView');

export const SavedReportView = z
  .object({
    id: Uuid,
    name: z.string(),
    description: z.string(),
    definition: SavedReportDefinition,
    visibility: z.enum(['private', 'shared']),
    owner: Person,
    canEdit: z.boolean(),
    schedule: ReportScheduleView.nullable(),
    version: z.number().int(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('SavedReportView');
export const SavedReportListResponse = z.object({ data: z.array(SavedReportView) }).openapi('SavedReportListResponse');

export const ReportDeliveryListResponse = z
  .object({
    data: z.array(z.object({
      id: Uuid, recipient: Person, runAt: z.iso.datetime(), status: z.enum(['sent', 'skipped', 'failed']),
      reason: z.string().nullable(), rows: z.number().int(), attached: z.boolean(),
    })),
  })
  .openapi('ReportDeliveryListResponse');

export const ReportExportRequest = z
  .object({
    source: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('query'), query: ReportQuery }).strict(),
      z.object({ kind: z.literal('ready'), key: Key, period: ReportPeriod }).strict(),
      z.object({ kind: z.literal('saved'), id: Uuid }).strict(),
    ]),
    format: z.enum(['csv', 'xlsx']).default('csv'),
  })
  .strict()
  .openapi('ReportExportRequest');
