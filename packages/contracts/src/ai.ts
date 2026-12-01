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
export const AiPacketItem = z.object({ id: z.string(), type: z.string(), recordId: Uuid, title: z.string() });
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
