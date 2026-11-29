import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { Uuid } from './schemas';

// P10c (docs/p10-plan.md §17–21, ADR-0016): the Data Service. Service clients and their access log are managed under
// /v1 (A36, Admin); the PBX/IVR side is its own versioned API under /dataservice/v1 with its own OpenAPI document.
// The public contract only ever grows (DS-09): scripts/check-dataservice-contract.mjs compares it with
// docs/api/dataservice-v1.openapi.json.

export const DS_FIELDS = ['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount', 'recordType', 'recordId', 'ownerName', 'accountName', 'openCaseSummary', 'preferredQueue', 'lastCallAt'] as const;
export const DS_DEFAULT_FIELDS = ['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount'] as const;
export const DsField = z.enum(DS_FIELDS);
export type DsField = z.infer<typeof DsField>;
export const DsScope = z.enum(['lookup', 'routing', 'ingest', 'dialer_export']);
export const DS_OUTCOMES = ['hit', 'miss', 'field_denied', 'accepted', 'rejected', 'timeout', 'error', 'exported'] as const;
export const DS_ENDPOINTS = ['lookup', 'routing', 'events', 'cdr_import', 'import_status', 'dialer_export'] as const;
const Segment = z.enum(['b2b', 'b2c']);
const Cidr = z.string().regex(/^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]{2,39})$/);
const CertSha256 = z.string().trim().toLowerCase().regex(/^[0-9a-f]{64}$/, 'SHA-256 fingerprint as 64 hex characters');
const Person = z.object({ id: Uuid, displayName: z.string() });

// ------------------------------------------------------------------ management (A36)
export const DsClientCreate = z
  .object({
    name: z.string().trim().min(1).max(120),
    scopes: z.array(DsScope).min(1).max(4),
    segments: z.array(Segment).min(1).max(2),
    fields: z.array(DsField).min(1).max(12).default([...DS_DEFAULT_FIELDS]),
    ipAllowlist: z.array(Cidr).max(50).default([]),
    certSha256: CertSha256.nullable().default(null),
    rateLimitPerMinute: z.number().int().min(1).max(100_000).default(1200),
    /** Required for the `ingest` scope: events and CDR are this provider's. */
    providerId: Uuid.nullable().default(null),
  })
  .strict()
  .openapi('DsClientCreate');
export const DsClientPatch = z
  .object({
    name: z.string().trim().min(1).max(120),
    scopes: z.array(DsScope).min(1).max(4),
    segments: z.array(Segment).min(1).max(2),
    fields: z.array(DsField).min(1).max(12),
    ipAllowlist: z.array(Cidr).max(50),
    certSha256: CertSha256.nullable(),
    rateLimitPerMinute: z.number().int().min(1).max(100_000),
    providerId: Uuid.nullable(),
  })
  .partial()
  .strict()
  .openapi('DsClientPatch');
export const DsClientView = z
  .object({
    id: Uuid, name: z.string(), prefix: z.string(), scopes: z.array(DsScope), segments: z.array(Segment), fields: z.array(DsField),
    /** The fields the client receives now: its own, narrowed by the workspace policy. */
    effectiveFields: z.array(DsField),
    ipAllowlist: z.array(z.string()), certSha256: z.string().nullable(), rateLimitPerMinute: z.number().int(), providerId: Uuid.nullable(),
    createdBy: Person, createdAt: z.string(), revokedAt: z.string().nullable(), lastUsedAt: z.string().nullable(), version: z.number().int(),
  })
  .openapi('DsClientView');
/** The key is shown once, when the client is created or its key is renewed. */
export const DsClientSecret = z.object({ client: DsClientView, key: z.string() }).openapi('DsClientSecret');
export const DsClientListResponse = z.object({ data: z.array(DsClientView), policy: z.object({ allowed: z.array(DsField) }) }).openapi('DsClientListResponse');
export const DsAccessLogQuery = z
  .object({
    clientId: Uuid.optional(),
    outcome: z.enum(DS_OUTCOMES).optional(),
    cursor: Uuid.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export const DsAccessLogResponse = z
  .object({
    data: z.array(z.object({
      id: Uuid, clientId: Uuid, clientName: z.string(), endpoint: z.enum(DS_ENDPOINTS), outcome: z.enum(DS_OUTCOMES), status: z.number().int(),
      latencyMs: z.number().int(), cached: z.boolean(), fieldsReturned: z.array(z.string()), fieldsDenied: z.array(z.string()), at: z.string(),
    })),
    nextCursor: Uuid.nullable(),
  })
  .openapi('DsAccessLogResponse');
export const DsUsageResponse = z
  .object({
    data: z.array(z.object({
      clientId: Uuid, name: z.string(), requests24h: z.number().int(), hits24h: z.number().int(), misses24h: z.number().int(), denied24h: z.number().int(),
      errors24h: z.number().int(), p95LatencyMs24h: z.number().int().nullable(), requests7d: z.number().int(),
    })),
  })
  .openapi('DsUsageResponse');

// ------------------------------------------------------------------ dialer lists (A34, B137)
const RfmSegment = z.enum(['champions', 'loyal', 'new', 'at_risk', 'hibernating', 'regular']);
const Tag = z.string().trim().min(1).max(40);
export const DialerListCreate = z
  .object({
    name: z.string().trim().min(1).max(200),
    segment: Segment,
    tags: z.array(Tag).max(20).default([]),
    rfm: z.array(RfmSegment).max(6).default([]),
    teamId: Uuid.nullable().default(null),
  })
  .strict()
  .openapi('DialerListCreate');
export const DialerListPatch = z
  .object({ name: z.string().trim().min(1).max(200), tags: z.array(Tag).max(20), rfm: z.array(RfmSegment).max(6), teamId: Uuid.nullable() })
  .partial()
  .strict()
  .openapi('DialerListPatch');
export const DialerListView = z
  .object({
    id: Uuid, name: z.string(), segment: Segment, tags: z.array(z.string()), rfm: z.array(RfmSegment), team: z.object({ id: Uuid, name: z.string() }).nullable(),
    createdBy: Person, createdAt: z.string(), updatedAt: z.string(), version: z.number().int(),
  })
  .openapi('DialerListView');
export const DialerListListResponse = z.object({ data: z.array(DialerListView) }).openapi('DialerListListResponse');
/** Who the list would hand to a dialer now, and why the others are left out. */
export const DialerListPreview = z
  .object({
    callable: z.number().int(),
    excluded: z.object({ noPhone: z.number().int(), dnc: z.number().int(), noConsent: z.number().int() }),
    sample: z.array(z.object({ contactId: Uuid, name: z.string(), phone: z.string() })),
  })
  .openapi('DialerListPreview');

// ------------------------------------------------------------------ /dataservice/v1 (PBX, IVR)
/** One matched record; only the fields the client may receive are present. */
export const DsRecord = z
  .object({
    displayName: z.string(),
    segment: z.enum(['b2b', 'b2c', 'both']),
    priority: z.enum(['high', 'normal', 'low']),
    ownerExtension: z.string().nullable(),
    openCaseCount: z.number().int(),
    recordType: z.enum(['contact', 'account', 'lead']),
    recordId: Uuid,
    ownerName: z.string().nullable(),
    accountName: z.string().nullable(),
    openCaseSummary: z.array(z.string()),
    preferredQueue: z.string().nullable(),
    lastCallAt: z.string().nullable(),
  })
  .partial()
  .openapi('DsRecord');
export const DsLookupQuery = z
  .object({ phone: z.string().trim().min(3).max(40), fields: z.string().max(400).optional() })
  .strict();
export const DsLookupResponse = z
  .object({
    phone: z.string(),
    known: z.boolean(),
    /** Several records hold the number; `match` is the first (contact, then account, then lead). */
    ambiguous: z.boolean(),
    match: DsRecord.nullable(),
    /** Requested fields the client may not receive: left out, and the request is logged as `field_denied`. */
    deniedFields: z.array(z.string()),
  })
  .openapi('DsLookupResponse');
export const DsRoutingResponse = z
  .object({
    phone: z.string(),
    known: z.boolean(),
    ownerExtension: z.string().nullable().optional(),
    segment: z.enum(['b2b', 'b2c', 'both']).optional(),
    priority: z.enum(['high', 'normal', 'low']).optional(),
    preferredQueue: z.string().nullable().optional(),
  })
  .openapi('DsRoutingResponse');
export const DsEventsResponse = z
  .object({ accepted: z.number().int(), duplicates: z.number().int(), unrouted: z.number().int() })
  .openapi('DsEventsResponse');
export const DsImportView = z
  .object({
    id: Uuid, status: z.enum(['queued', 'running', 'done', 'failed']), format: z.enum(['ndjson', 'csv']), total: z.number().int(), applied: z.number().int(),
    skipped: z.number().int(), errors: z.array(z.object({ line: z.number().int(), message: z.string() })), createdAt: z.string(), finishedAt: z.string().nullable(),
  })
  .openapi('DsImportView');
export const DsDialerExportQuery = z.object({ format: z.enum(['csv', 'json']).default('json') }).strict();
export const DsDialerExport = z
  .object({
    list: z.object({ id: Uuid, name: z.string(), segment: Segment }),
    callingHours: z.object({ days: z.array(z.number().int().min(1).max(7)), from: z.string(), to: z.string(), timezone: z.string() }),
    generatedAt: z.string(),
    rows: z.array(DsRecord.extend({ phone: z.string() })),
  })
  .openapi('DsDialerExport');
/** One CDR line of an import (NDJSON; CSV has the same column names). */
export const DsCdrLine = z
  .object({
    callId: z.string().min(1).max(200),
    direction: z.enum(['in', 'out']),
    from: z.string().min(3).max(40),
    to: z.string().min(3).max(40),
    startedAt: z.iso.datetime({ offset: true }),
    answeredAt: z.iso.datetime({ offset: true }).nullish(),
    endedAt: z.iso.datetime({ offset: true }).nullish(),
    durationSec: z.coerce.number().int().min(0).nullish(),
    cause: z.enum(['completed', 'busy', 'no_answer', 'failed', 'canceled']).nullish(),
    agentExtension: z.string().min(1).max(40).nullish(),
    queueRef: z.string().min(1).max(80).nullish(),
  })
  .openapi('DsCdrLine');

const Problem = z
  .object({ type: z.string(), title: z.string(), status: z.number().int(), code: z.string(), detail: z.string().optional(), requestId: z.string().optional() })
  .openapi('DsProblem');

export interface DsEndpointSpec {
  method: 'get' | 'post';
  path: string;
  summary: string;
  scope: z.infer<typeof DsScope>;
  query?: z.ZodObject;
  body?: { contentType: string; schema: z.ZodType };
  responses: Partial<Record<200 | 202, { contentType: string; schema: z.ZodType }>>;
  errors: number[];
}

const json = (schema: z.ZodType) => ({ contentType: 'application/json', schema });
/** Every /dataservice/v1 route (a test checks the served routes against it). */
export const DATASERVICE_ENDPOINTS: readonly DsEndpointSpec[] = [
  { method: 'get', path: '/dataservice/v1/lookup', summary: 'The caller of a number: minimum fields within the field policy; 504 after 120 ms', scope: 'lookup', query: DsLookupQuery, responses: { 200: json(DsLookupResponse) }, errors: [400, 401, 403, 404, 429, 504] },
  { method: 'get', path: '/dataservice/v1/routing', summary: 'Routing data of a number: owner extension, segment, priority, preferred queue', scope: 'routing', query: z.object({ phone: z.string() }), responses: { 200: json(DsRoutingResponse) }, errors: [400, 401, 403, 404, 429, 504] },
  { method: 'post', path: '/dataservice/v1/events', summary: 'Normalized call events (flexa.telephony.v1), signed with the provider secret; idempotent', scope: 'ingest', body: json(z.object({ events: z.array(z.record(z.string(), z.unknown())).min(1).max(100) })), responses: { 202: json(DsEventsResponse) }, errors: [400, 401, 403, 404, 429] },
  { method: 'post', path: '/dataservice/v1/cdr-imports', summary: 'A CDR file (NDJSON or CSV, up to 5 MB); reconciled by a job, idempotent', scope: 'ingest', body: { contentType: 'application/x-ndjson', schema: DsCdrLine }, responses: { 202: json(DsImportView) }, errors: [400, 401, 403, 404, 413, 429] },
  { method: 'get', path: '/dataservice/v1/imports/{id}', summary: 'State of a CDR import', scope: 'ingest', responses: { 200: json(DsImportView) }, errors: [401, 403, 404, 429] },
  { method: 'get', path: '/dataservice/v1/dialer-lists/{id}/export', summary: 'A dialer list for the PBX (consent and do-not-call applied), CSV or JSON', scope: 'dialer_export', query: DsDialerExportQuery, responses: { 200: json(DsDialerExport) }, errors: [400, 401, 403, 404, 429] },
];

export const DATASERVICE_API_VERSION = '1.0.0';

/** The Data Service's own OpenAPI document (ADR-0012: versioned apart from /v1). */
export function buildDataServiceOpenApi(serverUrl: string): ReturnType<OpenApiGeneratorV31['generateDocument']> {
  const registry = new OpenAPIRegistry();
  registry.registerComponent('securitySchemes', 'clientKey', { type: 'http', scheme: 'bearer', bearerFormat: 'fxds_<prefix>_<secret>' });
  for (const e of DATASERVICE_ENDPOINTS) {
    const params = [...e.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '');
    const responses: Record<string, { description: string; content: Record<string, { schema: z.ZodType }> }> = {};
    for (const [code, r] of Object.entries(e.responses)) responses[code] = { description: code === '202' ? 'Accepted' : 'OK', content: { [r.contentType]: { schema: r.schema } } };
    for (const code of e.errors) responses[String(code)] = { description: String(code), content: { 'application/problem+json': { schema: Problem } } };
    registry.registerPath({
      method: e.method,
      path: e.path,
      summary: e.summary,
      description: `Scope: ${e.scope}`,
      tags: [e.scope],
      security: [{ clientKey: [] }],
      request: {
        ...(params.length ? { params: z.object(Object.fromEntries(params.map((p) => [p, z.string()]))) } : {}),
        ...(e.query ? { query: e.query } : {}),
        ...(e.body ? { body: { content: { [e.body.contentType]: { schema: e.body.schema } } } } : {}),
      },
      responses,
    });
  }
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: { title: 'Flexa Data Service', version: DATASERVICE_API_VERSION, description: 'PBX/IVR access to customer data (ADR-0016). Errors use RFC 9457 problem+json.' },
    servers: [{ url: serverUrl }],
  });
}
