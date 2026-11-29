import { createParamDecorator, Inject, Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { DsField } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { sha256 } from '@flexa/security';
import { ipAllowed } from '@flexa/telephony';
import type { FastifyRequest } from 'fastify';
import type { TLSSocket } from 'node:tls';
import { ProblemError } from '../../common/problem';
import { textArray } from '../../common/text-array';
import { DB, ENV, REDIS, type ApiEnv, type Redis } from '../../infra/tokens';

// P10c (docs/p10-plan.md §17, DS-03/DS-08, ADR-0016): a PBX or IVR calls the Data Service with its client key
// (`Authorization: Bearer fxds_<prefix>_<secret>`). The key is resolved by hash before any tenant context exists;
// resolutions are kept 30 s in memory so a lookup stays inside its latency budget (a revoked key stops within 30 s).
// Then: the client's address list, its pinned certificate (mTLS), the tenant's state, the module gate, the client's
// own rate. Every request is logged without waiting for the write.

export const DS_KEY_PREFIX = 'fxds_';

/** The access-log endpoint of a request path. */
export function endpointOf(req: FastifyRequest): AccessEntry['endpoint'] {
  const p = req.routeOptions.url ?? req.url;
  if (p.includes('/lookup')) return 'lookup';
  if (p.includes('/routing')) return 'routing';
  if (p.includes('/events')) return 'events';
  if (p.includes('/cdr-imports')) return 'cdr_import';
  if (p.includes('/imports/')) return 'import_status';
  return 'dialer_export';
}
export type DsScope = 'lookup' | 'routing' | 'ingest' | 'dialer_export';
export interface DsClient {
  id: string;
  tenantId: string;
  scopes: DsScope[];
  segments: ('b2b' | 'b2c')[];
  fields: DsField[];
  ipAllowlist: string[];
  certSha256: string | null;
  rateLimitPerMinute: number;
  providerId: string | null;
  version: number;
  tenantStatus: string;
  moduleEnabled: boolean;
}
type Row = {
  client_id: string; tenant_id: string; scopes: DsScope[]; segments: ('b2b' | 'b2c')[]; fields: DsField[]; ip_allowlist: string[]; cert_sha256: string | null;
  rate_limit_per_minute: number; provider_id: string | null; version: number; tenant_status: string; module_enabled: boolean;
};

const CACHE_MS = 30_000;
const CACHE_MAX = 5000;

/** Request-scoped Data Service state. */
export interface DsRequest {
  client: DsClient;
  startedAt: number;
}
declare module 'fastify' {
  interface FastifyRequest {
    ds?: DsRequest;
  }
}

export const CurrentDsClient = createParamDecorator((_: unknown, ctx: ExecutionContext): DsClient => {
  const req = ctx.switchToHttp().getRequest<FastifyRequest>();
  if (!req.ds) throw new ProblemError('UNAUTHENTICATED');
  return req.ds.client;
});

/** The client certificate's SHA-256: from a direct TLS socket, or from the trusted proxy header (B133). */
function presentedCert(req: FastifyRequest, header: string): string | null {
  const socket = req.raw.socket as Partial<TLSSocket>;
  if (typeof socket.getPeerCertificate === 'function') {
    const raw = socket.getPeerCertificate().raw as Buffer | undefined;
    if (raw && raw.length > 0) return sha256(raw).toString('hex');
  }
  if (!header) return null;
  const v = req.headers[header];
  const s = Array.isArray(v) ? v[0] : v;
  return s ? s.trim().toLowerCase().replace(/:/g, '') : null;
}

@Injectable()
export class DsClientResolver {
  private readonly cache = new Map<string, { at: number; client: DsClient | null }>();

  constructor(@Inject(DB) private readonly db: DbHandle) {}

  /** The client of a key, or null (unknown, revoked). Cached 30 s, negative answers too. */
  async resolve(key: string): Promise<DsClient | null> {
    const hash = sha256(key).toString('hex');
    const hit = this.cache.get(hash);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.client;
    const row = await this.db.withAnonymous(async (tx) => (await tx.execute<Row>(sql`SELECT * FROM app.resolve_ds_client(${sha256(key)})`)).rows[0]);
    const client: DsClient | null = row ? {
      id: row.client_id, tenantId: row.tenant_id, scopes: row.scopes, segments: row.segments, fields: row.fields, ipAllowlist: row.ip_allowlist,
      certSha256: row.cert_sha256, rateLimitPerMinute: row.rate_limit_per_minute, providerId: row.provider_id, version: row.version,
      tenantStatus: row.tenant_status, moduleEnabled: row.module_enabled,
    } : null;
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value ?? '');
    this.cache.set(hash, { at: Date.now(), client });
    return client;
  }

  /** A client changed here (revoked, edited): forget every cached resolution at once in this process. */
  forget(): void {
    this.cache.clear();
  }
}

export interface AccessEntry {
  endpoint: 'lookup' | 'routing' | 'events' | 'cdr_import' | 'import_status' | 'dialer_export';
  phone: string | null;
  outcome: 'hit' | 'miss' | 'field_denied' | 'accepted' | 'rejected' | 'timeout' | 'error' | 'exported';
  status: number;
  latencyMs: number;
  cached?: boolean;
  fieldsReturned?: readonly string[];
  fieldsDenied?: readonly string[];
}

/** DS-08: one row per request, written after the answer (never on the lookup's critical path). */
@Injectable()
export class DsAccessLog {
  private readonly log = new Logger('dataservice');

  constructor(@Inject(DB) private readonly db: DbHandle) {}

  write(client: DsClient, e: AccessEntry): Promise<void> {
    return this.db.withTenant({ tenantId: client.tenantId, userId: null }, async (tx) => {
      await tx.execute(sql`
        INSERT INTO data_service_access_log (tenant_id, client_id, endpoint, phone_hash, outcome, status, latency_ms, cached, fields_returned, fields_denied)
        VALUES (${client.tenantId}, ${client.id}, ${e.endpoint}, ${e.phone ? sha256(e.phone) : null}, ${e.outcome}, ${e.status}, ${Math.max(0, Math.round(e.latencyMs))},
          ${e.cached ?? false}, ${textArray(e.fieldsReturned ?? [])}, ${textArray(e.fieldsDenied ?? [])})`);
      // SCN-20: a request for fields outside the policy is an event too (security monitoring, webhooks).
      if (e.outcome === 'field_denied') {
        await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
          VALUES (${client.tenantId}, 'dataservice.lookup.field_denied', 'data_service_client', ${client.id}, ${JSON.stringify({ type: 'system', id: null })}::jsonb,
            ${JSON.stringify({ fields: e.fieldsDenied ?? [] })}::jsonb, gen_random_uuid())`);
      }
      await tx.execute(sql`UPDATE data_service_clients SET last_used_at = now() WHERE id = ${client.id} AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`);
    }).catch((err: unknown) => { this.log.warn(`access log for client ${client.id}: ${(err as Error).message}`); });
  }

  private readonly pending = new Set<Promise<void>>();

  /** Fire and forget: the request does not wait (errors are logged). */
  later(client: DsClient, e: AccessEntry): void {
    const p = this.write(client, e).finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /** Waits for the writes still running (tests, shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.pending]);
  }
}

@Injectable()
export class DataServiceGuard implements CanActivate {
  constructor(private readonly resolver: DsClientResolver, private readonly accessLog: DsAccessLog, @Inject(REDIS) private readonly redis: Redis, @Inject(ENV) private readonly env: ApiEnv) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    const startedAt = performance.now();
    const header = req.headers.authorization;
    const key = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!key.startsWith(DS_KEY_PREFIX)) throw new ProblemError('UNAUTHENTICATED', 'a Data Service client key is required');
    const client = await this.resolver.resolve(key);
    if (!client) throw new ProblemError('UNAUTHENTICATED', 'invalid client key');
    // Refusals of a known client are on its access log too (an attacker holding a key shows up there).
    const refuse = (e: ProblemError): never => {
      this.accessLog.later(client, { endpoint: endpointOf(req), phone: null, outcome: 'rejected', status: e.status, latencyMs: performance.now() - startedAt });
      throw e;
    };
    if (!ipAllowed(req.ip, client.ipAllowlist)) refuse(new ProblemError('FORBIDDEN', 'address not allowed'));
    if (client.certSha256 && presentedCert(req, this.env.DATASERVICE_CLIENT_CERT_HEADER) !== client.certSha256) {
      refuse(new ProblemError('CLIENT_CERT_REQUIRED', 'this client must present its pinned certificate'));
    }
    // A suspended workspace serves nothing to its PBX (ADR-0014); a disabled module does not exist.
    if (client.tenantStatus !== 'active' && client.tenantStatus !== 'trial') throw new ProblemError('FORBIDDEN', 'workspace is not active');
    if (!client.moduleEnabled) throw new ProblemError('MODULE_DISABLED');
    const window = Math.floor(Date.now() / 60_000);
    const k = `rl:ds:${client.id}:${String(window)}`;
    const n = await this.redis.incr(k);
    if (n === 1) await this.redis.expire(k, 120);
    if (n > client.rateLimitPerMinute) {
      refuse(new ProblemError('RATE_LIMITED', 'client rate limit exceeded', {}, { 'retry-after': String(60 - Math.floor((Date.now() / 1000) % 60)) }));
    }
    req.ds = { client, startedAt };
    return true;
  }
}

/** The scope an endpoint needs (403 DS_SCOPE without it). */
export function requireScope(client: DsClient, scope: DsScope): void {
  if (!client.scopes.includes(scope)) throw new ProblemError('DS_SCOPE', `the client has no "${scope}" scope`);
}
