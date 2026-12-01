import { z } from 'zod';
import { Uuid } from './schemas';

// P12a (docs/p12-plan.md §2–6, ADR-0022, ADR-0025): the AI assistant's foundation. Every narrative comes with the
// deterministic packet it was written from; without a model (off, quota, unavailable, rejected) the packet alone is the
// answer (AIP-08). Numbers are the engine's, never the model's.

const DateTime = z.iso.datetime();

export const AI_FEATURES = ['day', 'summary', 'report', 'query', 'notes'] as const;
export const AiFeature = z.enum(AI_FEATURES);
/** Why an answer has no narrative. */
export const AI_FALLBACK_REASONS = ['module_off', 'platform_off', 'disabled', 'feature_off', 'quota', 'rate_limited', 'unavailable', 'timeout', 'rejected', 'no_model', 'consent_required'] as const;
export const AiFallbackReason = z.enum(AI_FALLBACK_REASONS);

export const AiPacketMetric = z.object({ key: z.string(), label: z.string(), value: z.union([z.number(), z.string(), z.null()]), unit: z.enum(['count', 'money', 'percent', 'seconds', 'hours']).optional() });
/** `link`: where the item opens when it is not the record itself (a note opens on its record). */
export const AiPacketItem = z.object({ id: z.string(), type: z.string(), recordId: Uuid, title: z.string(), link: z.object({ type: z.string(), id: Uuid }).optional() });
export const AiNarrativeItem = z.object({ text: z.string(), sources: z.array(z.string()) });

export const AiResult = z
  .object({
    feature: AiFeature,
    generatedAt: DateTime,
    packet: z.object({ subject: z.string(), metrics: z.array(AiPacketMetric), items: z.array(AiPacketItem), truncated: z.number().int() }),
    /** The model's narrative with the engine's values in place; null in fallback. */
    narrative: z.object({ sections: z.array(z.object({ key: z.string(), items: z.array(AiNarrativeItem) })) }).nullable(),
    fallback: AiFallbackReason.nullable(),
    /** AIG-10: every narrative is labelled as written by AI. */
    aiGenerated: z.boolean(),
    model: z.object({ key: z.string(), version: z.string() }).nullable(),
    cached: z.boolean(),
  })
  .openapi('AiResult');

export const AiPreviewRequest = z.object({ feature: z.literal('day').default('day') }).strict().openapi('AiPreviewRequest');
export const AiJobCreate = z.object({ feature: z.literal('day').default('day') }).strict().openapi('AiJobCreate');
export const AiJobView = z
  .object({ id: z.string(), status: z.enum(['queued', 'running', 'done', 'failed']), result: AiResult.nullable(), createdAt: DateTime })
  .openapi('AiJobView');

export const AiStatus = z
  .object({
    platformEnabled: z.boolean(),
    tenantEnabled: z.boolean(),
    features: z.array(AiFeature),
    model: z.object({ key: z.string(), name: z.string(), version: z.string(), license: z.string(), kind: z.enum(['internal', 'external']) }).nullable(),
    /** The model server answered its health check just now. */
    healthy: z.boolean(),
    usage: z.object({ monthTokens: z.number().int(), limit: z.number().int().nullable() }),
  })
  .openapi('AiStatus');

export const AiGlossaryEntry = z.object({ term: z.string().trim().min(1).max(80), meaning: z.string().trim().min(1).max(300) }).strict();
export const AiGlossaryPut = z
  .object({ entries: z.array(AiGlossaryEntry).max(200) })
  .strict()
  .refine((g) => new Set(g.entries.map((e) => e.term.toLocaleLowerCase('tr'))).size === g.entries.length, 'terms must be distinct')
  .openapi('AiGlossaryPut');
export const AiGlossaryResponse = z.object({ entries: z.array(AiGlossaryEntry) }).openapi('AiGlossaryResponse');

export const AiKillSwitch = z.object({ enabled: z.boolean() }).strict().openapi('AiKillSwitch');

export const AiUsageQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).strict();
export const AiUsageResponse = z
  .object({
    totals: z.object({ requests: z.number().int(), ok: z.number().int(), fallback: z.number().int(), promptTokens: z.number().int(), completionTokens: z.number().int() }),
    data: z.array(z.object({
      id: Uuid, user: z.object({ id: Uuid, displayName: z.string() }).nullable(), feature: z.string(), status: z.string(), reason: z.string().nullable(),
      model: z.string().nullable(), promptTokens: z.number().int(), completionTokens: z.number().int(), latencyMs: z.number().int().nullable(), sources: z.number().int(), at: DateTime,
    })),
  })
  .openapi('AiUsageResponse');

// ------------------------------------------------------------------ operator: model registry and platform switch
export const AiModelInput = z
  .object({
    key: z.string().regex(/^[a-z0-9][a-z0-9._:-]{1,79}$/),
    name: z.string().trim().min(1).max(120),
    serverModel: z.string().min(1).max(200),
    version: z.string().min(1).max(200),
    license: z.string().trim().min(1).max(120),
    licenseUrl: z.url({ protocol: /^https$/ }),
    /** AIG-11: a model is added only once commercial use under its licence is confirmed. */
    commercialOk: z.literal(true),
    languages: z.array(z.string().regex(/^[a-z]{2}$/)).min(1).max(20),
    contextTokens: z.number().int().min(1024).max(2_000_000),
    kind: z.enum(['internal', 'external']).default('internal'),
    baseUrl: z.url({ protocol: /^https?$/ }).nullable().default(null),
    status: z.enum(['active', 'deprecated', 'disabled']).default('active'),
    isDefault: z.boolean().default(false),
  })
  .strict()
  .refine((m) => m.kind === 'internal' || m.baseUrl !== null, { message: 'an external model needs its URL', path: ['baseUrl'] })
  .openapi('AiModelInput');
export const AiModelView = z
  .object({
    id: Uuid, key: z.string(), name: z.string(), serverModel: z.string(), version: z.string(), license: z.string(), licenseUrl: z.string(), languages: z.array(z.string()),
    contextTokens: z.number().int(), kind: z.enum(['internal', 'external']), baseUrl: z.string().nullable(), status: z.enum(['active', 'deprecated', 'disabled']), isDefault: z.boolean(),
  })
  .openapi('AiModelView');
export const AiModelListResponse = z.object({ data: z.array(AiModelView), platformEnabled: z.boolean() }).openapi('AiModelListResponse');

// ------------------------------------------------------------------ P12b: daily summary (AIS-01…10)
const IsoDate = z.iso.date();
const Person = z.object({ id: Uuid, displayName: z.string() });
export const AI_SUMMARY_TEMPLATES = ['personal', 'sales', 'agent', 'manager', 'admin'] as const;
export const AI_SUMMARY_SECTIONS = ['priorities', 'risks', 'wins', 'next'] as const;
export const AiSummaryRequest = z.object({ refresh: z.boolean().default(false) }).strict().openapi('AiSummaryRequest');
export const AiSummaryView = z
  .object({ id: Uuid, day: IsoDate, template: z.enum(AI_SUMMARY_TEMPLATES), result: AiResult, createdAt: DateTime, updatedAt: DateTime })
  .openapi('AiSummaryView');

// ------------------------------------------------------------------ P12b: person report (AIR-01…06, 09–11)
export const AI_REPORT_SCOPES = ['tasks', 'notes', 'sales', 'calls'] as const;
export const AiReportScope = z.enum(AI_REPORT_SCOPES);
export const AI_REPORT_DETAILS = ['brief', 'standard', 'detailed'] as const;
export const AI_REPORT_SECTIONS = ['summary', 'completed', 'pending', 'notes', 'sales', 'calls', 'risks', 'suggestions'] as const;
export const AiReportRequest = z
  .object({
    subjectUserId: Uuid,
    from: IsoDate,
    until: IsoDate,
    scope: z.array(AiReportScope).min(1).max(4).refine((s) => new Set(s).size === s.length, 'scopes must be distinct'),
    detail: z.enum(AI_REPORT_DETAILS).default('standard'),
  })
  .strict()
  .refine((r) => r.from <= r.until, { message: 'from must not be after until', path: ['until'] })
  .openapi('AiReportRequest');
export const AiReportVersion = z.object({ id: Uuid, version: z.number().int(), createdAt: DateTime });
export const AiReportRunView = z
  .object({
    id: Uuid, reportId: Uuid, version: z.number().int(), subject: Person, period: z.object({ from: IsoDate, until: IsoDate }),
    scope: z.array(AiReportScope), detail: z.enum(AI_REPORT_DETAILS), createdAt: DateTime,
    /** As generated, less what the caller can no longer open: those sources and the narrative items resting only on them. */
    result: AiResult,
    /** Sources removed on this view because the caller can no longer read them. */
    hidden: z.number().int(),
    versions: z.array(AiReportVersion),
  })
  .openapi('AiReportRunView');
export const AiReportListResponse = z
  .object({ data: z.array(z.object({ id: Uuid, reportId: Uuid, version: z.number().int(), subject: Person, period: z.object({ from: IsoDate, until: IsoDate }), scope: z.array(AiReportScope), createdAt: DateTime })) })
  .openapi('AiReportListResponse');
/** The people the caller may produce a report about, and the policy limits (AIR-03, AIR-10). */
export const AiReportSubjects = z
  .object({ data: z.array(Person), maxDays: z.number().int(), scopes: z.array(AiReportScope), others: z.boolean() })
  .openapi('AiReportSubjects');
/** AIR-09: reports produced about the caller by someone else: who, when, which period and scope; never the content. */
export const AiAboutMeResponse = z
  .object({ data: z.array(z.object({ id: Uuid, requestedBy: Person, period: z.object({ from: IsoDate, until: IsoDate }), scope: z.array(AiReportScope), createdAt: DateTime })) })
  .openapi('AiAboutMeResponse');

// ------------------------------------------------------------------ P12c: smart query (AIQ-01…05)
export const AI_QUERY_STATUSES = ['answered', 'not_found', 'unsupported', 'rejected', 'fallback'] as const;
export const AiQueryRequest = z.object({ question: z.string().trim().min(3).max(500) }).strict().openapi('AiQueryRequest');
/** The read tool the model chose, as it was run (names already checked against the caller's catalogue). */
export const AiQueryPlan = z.union([
  z.object({ tool: z.literal('report'), dataset: z.string(), measures: z.array(z.string()), groupBy: z.array(z.string()), filter: z.string(), period: z.string() }),
  z.object({ tool: z.literal('records'), type: z.string(), filter: z.string(), sort: z.string(), limit: z.number().int() }),
]);
export const AiQueryAnswer = z
  .object({
    id: Uuid.nullable(),
    question: z.string(),
    status: z.enum(AI_QUERY_STATUSES),
    plan: AiQueryPlan.nullable(),
    /** A report answer's rows as the engine computed them (labels and values), for the table under the answer. */
    table: z.object({ columns: z.array(z.object({ key: z.string(), label: z.string(), type: z.string() })), rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))) }).nullable(),
    result: AiResult,
  })
  .openapi('AiQueryAnswer');
export const AiQueryHistoryResponse = z
  .object({ data: z.array(z.object({ id: Uuid, question: z.string(), status: z.enum(AI_QUERY_STATUSES), rowCount: z.number().int(), createdAt: DateTime })), retentionDays: z.number().int() })
  .openapi('AiQueryHistoryResponse');

// ------------------------------------------------------------------ P12c: note summary and suggestions (AIN-01, AIN-02)
export const AI_NOTE_SECTIONS = ['what_happened', 'open_points', 'suggested_actions'] as const;
export const AiSuggestionTask = z
  .object({
    related: z.object({ type: z.enum(['task', 'account', 'contact', 'lead', 'opportunity', 'case']), id: Uuid }).strict(),
    title: z.string().trim().min(1).max(300),
    dueAt: z.iso.datetime().nullable().default(null),
  })
  .strict()
  .openapi('AiSuggestionTask');

// ------------------------------------------------------------------ P12c: feedback (AI15)
export const AiFeedbackCreate = z
  .object({
    feature: AiFeature,
    targetId: Uuid.nullable().default(null),
    rating: z.enum(['up', 'down']),
    reason: z.enum(['wrong', 'incomplete', 'irrelevant', 'unclear', 'other']).nullable().default(null),
    note: z.string().trim().max(500).nullable().default(null),
  })
  .strict()
  .openapi('AiFeedbackCreate');
export const AiFeedbackSummary = z.object({ data: z.array(z.object({ feature: z.string(), up: z.number().int(), down: z.number().int() })) }).openapi('AiFeedbackSummary');

// ------------------------------------------------------------------ P12c: saved and scheduled AI reports (AIR-07)
export const AI_DEFINITION_PERIODS = ['last7', 'last30', 'thisMonth', 'lastMonth'] as const;
export const AiReportDefinitionInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    subjectUserId: Uuid,
    period: z.enum(AI_DEFINITION_PERIODS),
    scope: z.array(AiReportScope).min(1).max(4).refine((s) => new Set(s).size === s.length, 'scopes must be distinct'),
    detail: z.enum(AI_REPORT_DETAILS).default('standard'),
    frequency: z.enum(['weekly', 'monthly']),
    hour: z.number().int().min(0).max(23),
    weekday: z.number().int().min(1).max(7).nullable().default(null),
    dayOfMonth: z.number().int().min(1).max(28).nullable().default(null),
    active: z.boolean().default(true),
  })
  .strict()
  .refine((d) => (d.frequency === 'weekly') === (d.weekday !== null) && (d.frequency === 'monthly') === (d.dayOfMonth !== null), { message: 'weekly needs a weekday, monthly a day of month', path: ['frequency'] })
  .openapi('AiReportDefinitionInput');
export const AiReportDefinitionView = z
  .object({
    id: Uuid, name: z.string(), subject: Person, period: z.enum(AI_DEFINITION_PERIODS), scope: z.array(AiReportScope), detail: z.enum(AI_REPORT_DETAILS),
    frequency: z.enum(['weekly', 'monthly']), hour: z.number().int(), weekday: z.number().int().nullable(), dayOfMonth: z.number().int().nullable(), timezone: z.string(), active: z.boolean(),
    nextRunAt: DateTime, lastRunAt: DateTime.nullable(), lastStatus: z.enum(['generated', 'skipped']).nullable(), lastReason: z.string().nullable(), lastRunId: Uuid.nullable(),
  })
  .openapi('AiReportDefinitionView');
export const AiReportDefinitionList = z.object({ data: z.array(AiReportDefinitionView) }).openapi('AiReportDefinitionList');
export const AiReportExportQuery = z.object({ format: z.enum(['md', 'pdf']) }).strict();
export const AiFeedbackCreated = z.object({ id: Uuid }).openapi('AiFeedbackCreated');
