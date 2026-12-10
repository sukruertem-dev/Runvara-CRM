import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const base64Key32 = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64 encoded');

/** Optional setting that Compose passes as an empty string when unset. */
const blank = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

export const commonEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  FLEXA_MASTER_KEY: base64Key32,
  /** Only during a master key rotation (docs/security/key-rotation.md): the key being replaced, still read. */
  FLEXA_MASTER_KEY_PREVIOUS: blank(base64Key32),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_SERVICE_NAME: z.string().min(1).optional(),
  /** Shards of the domain-event queue (ADR-0014 §4). The relay and the consumers must agree; change it only
   *  after draining the queues (runbook). */
  EVENT_SHARDS: z.coerce.number().int().min(1).max(64).default(4),
});

export const apiEnvSchema = commonEnvSchema.extend({
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PUBLIC_URL: z.url(),
  WEB_BASE_URL: z.url(),
  CORS_ORIGINS: z
    .string()
    .min(1)
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  /** Ed25519 private key, PKCS#8 PEM, base64 encoded (single line for .env files). */
  JWT_PRIVATE_KEY_B64: z.string().min(40),
  JWT_ISSUER: z.string().min(1).default('flexa'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  CSRF_SECRET: z.string().min(32),
  COOKIE_SECURE: bool.default(true),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).default(600),
  /** Per-IP limit for unauthenticated auth endpoints (sign-up, login, MFA, reset). */
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),
  TRUST_PROXY: bool.default(false),
  /** Development/test only: lets OIDC discovery reach http://localhost identity providers. */
  OIDC_ALLOW_INSECURE_LOCALHOST: bool.default(false),
  /** S3-compatible object storage for attachments (ADR-0013 §2). Without a bucket, attachment endpoints answer 503. */
  S3_ENDPOINT: z.url().optional(),
  /** Endpoint the browser uses for signed URLs when it differs from the internal one (e.g. Docker network). */
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  S3_FORCE_PATH_STYLE: bool.default(true),
  /** clamd for the attachment scanning hook; without it files are marked `unscanned`, never `clean`. */
  CLAMAV_HOST: z.string().min(1).optional(),
  CLAMAV_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  /** Run the domain-event consumers (automation rules, schedules) in this process (ADR-0006). */
  EVENT_CONSUMERS: bool.default(false),
  /** Events of one tenant processed at the same time in a shard (TEN-10 queue fairness). */
  EVENT_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  /** Reports (ADR-0028): a read replica for report queries; without it they use the primary, in a pool of their own. */
  REPORT_DATABASE_URL: blank(z.url({ protocol: /^postgres(ql)?$/ })),
  REPORT_POOL_MAX: z.coerce.number().int().min(1).max(100).default(6),
  /** Longest a report query may run (read-only transaction). */
  REPORT_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  /** Reports of one tenant computed at the same time; more wait up to two seconds, then 429 REPORT_BUSY. */
  REPORT_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(3),
  /** How long a computed report is served from the cache (per person, rights version and query). 0 = no cache. */
  REPORT_CACHE_SECONDS: z.coerce.number().int().min(0).max(3600).default(120),
  /** AI assistant (P12a, ADR-0022): the internal model server (OpenAI-compatible: Ollama, vLLM). Without it every AI
   *  feature answers with its deterministic fallback. */
  AI_BASE_URL: blank(z.url({ protocol: /^https?$/ })),
  /** Bearer key of an external provider (a model of kind `external`, used only with the tenant's consent). */
  AI_EXTERNAL_API_KEY: blank(z.string().min(8).max(500)),
  /** Longest one model call may take (retries included). */
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
  /** AI jobs of one tenant handled at the same time (fairness). */
  AI_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** AI requests one person may start in a minute. */
  AI_USER_RPM: z.coerce.number().int().min(1).max(600).default(20),
  /** Scales every plan's API rate (operations knob; 1 = the plan as sold). */
  // P13c §21: GET /metrics answers only with this bearer token (unset: the endpoint does not exist).
  METRICS_TOKEN: blank(z.string().min(32)),
  // P13c: a request-path Redis command fails after this instead of waiting for ever during an outage.
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(1000),
  TENANT_RATE_LIMIT_MULTIPLIER: z.coerce.number().positive().max(1000).default(1),
  /** Development/test only: webhook deliveries may target http://localhost receivers. */
  EGRESS_ALLOW_INSECURE_LOCALHOST: bool.default(false),
  /** Web push identity (VAPID, base64url P-256 pair). Without both, push is off and the other channels work. */
  VAPID_PUBLIC_KEY: blank(z.string().regex(/^[A-Za-z0-9_-]{87}$/)),
  VAPID_PRIVATE_KEY: blank(z.string().regex(/^[A-Za-z0-9_-]{43}$/)),
  VAPID_SUBJECT: z.string().regex(/^(mailto:|https:)/).default('mailto:no-reply@flexa.local'),
  /** Data Service mTLS (B133): the header in which the TLS-terminating proxy passes the client certificate's SHA-256
   *  (hex). The proxy must strip it from incoming requests. Empty = only certificates on a direct TLS socket count. */
  DATASERVICE_CLIENT_CERT_HEADER: z.string().regex(/^[a-z0-9-]{0,64}$/).default(''),
  /** Data Service lookup budget: past it the PBX gets 504 + Retry-After: 0 and takes its default route. */
  /** Provider callbacks of one tenant processed at once by an API process; the rest wait (P13b noisy neighbour). */
  TELEPHONY_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(4),
  DATASERVICE_LOOKUP_TIMEOUT_MS: z.coerce.number().int().min(50).max(5000).default(120),
  /** Hold the Asterisk ARI event connections in this process (with the event consumers; one per provider by lease). */
  TELEPHONY_GATEWAY: bool.default(true),
}).refine((e) => !(e.NODE_ENV === 'production' && e.OIDC_ALLOW_INSECURE_LOCALHOST), {
  message: 'OIDC_ALLOW_INSECURE_LOCALHOST must be false in production',
  path: ['OIDC_ALLOW_INSECURE_LOCALHOST'],
}).refine((e) => !(e.NODE_ENV === 'production' && e.EGRESS_ALLOW_INSECURE_LOCALHOST), {
  message: 'EGRESS_ALLOW_INSECURE_LOCALHOST must be false in production',
  path: ['EGRESS_ALLOW_INSECURE_LOCALHOST'],
});

export const workerEnvSchema = commonEnvSchema.extend({
  SMTP_URL: z.url({ protocol: /^smtps?$/ }),
  MAIL_FROM: z.string().min(3).default('Flexa <no-reply@flexa.local>'),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  /** flexa_relay connection for the outbox relay (BYPASSRLS, outbox only). Without it the relay is off. */
  RELAY_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
});

export const migrateEnvSchema = z.object({
  DATABASE_OWNER_URL: z.url({ protocol: /^postgres(ql)?$/ }),
});

/** `node dist/cli.js rotate-tenant-key`: the master key that wraps the tenant keys (and the previous one, if a
 *  master key rotation is in progress). */
export const tenantKeyEnvSchema = migrateEnvSchema.extend({
  FLEXA_MASTER_KEY: base64Key32,
  FLEXA_MASTER_KEY_PREVIOUS: z.union([base64Key32, z.literal('')]).optional(),
});

/** `node dist/cli.js rotate-master-key`: the new key and the one it replaces. */
export const rotateKeyEnvSchema = migrateEnvSchema.extend({
  FLEXA_MASTER_KEY: base64Key32,
  FLEXA_MASTER_KEY_PREVIOUS: base64Key32,
});

export type CommonEnv = z.infer<typeof commonEnvSchema>;
export type ApiEnv = z.infer<typeof apiEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvValidationError';
  }
}

/** Parses process.env (or a given record) with the schema; throws with every problem listed, never echoing values. */
export function loadEnv<S extends z.ZodType>(schema: S, source: Record<string, string | undefined> = process.env): z.infer<S> {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  return result.data;
}

export * from './settings/registry';
export * from './settings/merge';
export * from './settings/quiet';
export * from './settings/brand';
export { contrast, hexToOklch, isHexColor, oklchToHex } from './settings/color';
export { BLUEPRINTS } from './blueprints';
