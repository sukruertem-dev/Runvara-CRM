import { Inject, Injectable } from '@nestjs/common';
import type { DsAccessLogQuery, DsClientCreate, DsClientPatch, DsField, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { randomToken, sha256 } from '@flexa/security';
import { randomBytes } from 'node:crypto';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { isUniqueViolation, ProblemError } from '../../common/problem';
import { dbCtx, segmentsForSalesMode, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { settingValue } from '../telephony/settings';
import { DS_KEY_PREFIX, DsClientResolver } from './ds-auth';
import { effectiveFields } from './lookup.service';

// P10c (docs/p10-plan.md §17, A36): Data Service clients, managed by the Admin. The key (`fxds_<prefix>_<secret>`) is
// shown once and stored as a SHA-256 hash. A client never sees more than the workspace sells (its segments within the
// sales mode) nor fields outside the workspace policy.

type Row = {
  id: string; name: string; prefix: string; scopes: ('lookup' | 'routing' | 'ingest' | 'dialer_export')[]; segments: ('b2b' | 'b2c')[]; fields: DsField[];
  ip_allowlist: string[]; cert_sha256: string | null; rate_limit_per_minute: number; provider_id: string | null; created_by: string; creator_name: string;
  created_at: string; revoked_at: string | null; last_used_at: string | null; version: number;
};
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
const textArray = (v: readonly string[]) => sql`${`{${v.join(',')}}`}::text[]`;

@Injectable()
export class DsClientsService {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly resolver: DsClientResolver) {}

  private admin(t: TenantRequestContext): void {
    authorize(t, 'data_service.client.manage');
  }

  private async rows(tx: Db, id?: string): Promise<Row[]> {
    return (await tx.execute<Row>(sql`
      SELECT c.id, c.name, c.prefix, c.scopes, c.segments::text[] AS segments, c.fields, c.ip_allowlist, c.cert_sha256, c.rate_limit_per_minute, c.provider_id,
        c.created_by, u.display_name AS creator_name, c.created_at, c.revoked_at, c.last_used_at, c.version
      FROM data_service_clients c JOIN users u ON u.id = c.created_by
      ${id ? sql`WHERE c.id = ${id}` : sql``} ORDER BY c.revoked_at NULLS FIRST, c.created_at DESC`)).rows;
  }

  private view(c: Row, allowed: readonly DsField[]) {
    return {
      id: c.id, name: c.name, prefix: c.prefix, scopes: c.scopes, segments: c.segments, fields: c.fields, effectiveFields: effectiveFields(c, allowed),
      ipAllowlist: c.ip_allowlist, certSha256: c.cert_sha256, rateLimitPerMinute: c.rate_limit_per_minute, providerId: c.provider_id,
      createdBy: { id: c.created_by, displayName: c.creator_name }, createdAt: iso(c.created_at) ?? '', revokedAt: iso(c.revoked_at), lastUsedAt: iso(c.last_used_at), version: c.version,
    };
  }

  private async allowed(tx: Db): Promise<DsField[]> {
    return (await settingValue(tx, 'data_service.field_policy') as { allowed: DsField[] }).allowed;
  }

  private async one(tx: Db, id: string) {
    const [row] = await this.rows(tx, id);
    if (!row) throw new ProblemError('NOT_FOUND');
    return this.view(row, await this.allowed(tx));
  }

  /** Segments the workspace sells; fields within the policy; the ingest scope needs one of our providers. */
  private async check(tx: Db, t: TenantRequestContext, c: { segments: readonly ('b2b' | 'b2c')[]; fields: readonly DsField[]; scopes: readonly string[]; providerId: string | null }): Promise<void> {
    const sold = segmentsForSalesMode(t.tenant.salesMode);
    if (c.segments.some((s) => !sold.includes(s))) throw new ProblemError('VALIDATION_FAILED', 'a client cannot see a segment the workspace does not use');
    const allowed = await this.allowed(tx);
    const outside = c.fields.filter((f) => !allowed.includes(f));
    if (outside.length) throw new ProblemError('VALIDATION_FAILED', `fields outside the workspace policy: ${outside.join(', ')}`);
    if (c.scopes.includes('ingest') && !c.providerId) throw new ProblemError('VALIDATION_FAILED', 'the ingest scope needs a provider');
    if (c.providerId && ((await tx.execute(sql`SELECT 1 FROM telephony_providers WHERE id = ${c.providerId}`)).rowCount ?? 0) === 0) throw new ProblemError('VALIDATION_FAILED', 'unknown provider');
  }

  private newKey(): { prefix: string; key: string } {
    const prefix = Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join('');
    return { prefix, key: `${DS_KEY_PREFIX}${prefix}_${randomToken()}` };
  }

  async list(t: TenantRequestContext) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const allowed = await this.allowed(tx);
      return { data: (await this.rows(tx)).map((c) => this.view(c, allowed)), policy: { allowed } };
    });
  }

  async create(t: TenantRequestContext, body: z.infer<typeof DsClientCreate>, ip: string) {
    this.admin(t);
    const { prefix, key } = this.newKey();
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.check(tx, t, body);
      try {
        const [row] = (await tx.execute<{ id: string }>(sql`
          INSERT INTO data_service_clients (tenant_id, name, prefix, key_hash, scopes, segments, fields, ip_allowlist, cert_sha256, rate_limit_per_minute, provider_id, created_by)
          VALUES (${t.tenant.id}, ${body.name}, ${prefix}, ${sha256(key)}, ${textArray(body.scopes)}, ${textArray(body.segments)}::segment[], ${textArray(body.fields)},
            ${textArray(body.ipAllowlist)}, ${body.certSha256}, ${body.rateLimitPerMinute}, ${body.providerId}::uuid, ${t.principal.userId})
          RETURNING id`)).rows;
        const id = row?.id ?? '';
        await audit(tx, t.tenant.id, { action: 'dataservice.client_created', actorId: t.principal.userId, targetType: 'data_service_client', targetId: id, ip, details: { name: body.name, scopes: body.scopes, segments: body.segments, fields: body.fields, prefix } });
        return { client: await this.one(tx, id), key };
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a client named "${body.name}" exists`);
        throw e;
      }
    });
  }

  async patch(t: TenantRequestContext, id: string, body: z.infer<typeof DsClientPatch>, ip: string) {
    this.admin(t);
    const out = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [c] = (await tx.execute<Row>(sql`
        SELECT id, name, scopes, segments::text[] AS segments, fields, ip_allowlist, cert_sha256, rate_limit_per_minute, provider_id, revoked_at
        FROM data_service_clients WHERE id = ${id} FOR UPDATE`)).rows;
      if (!c) throw new ProblemError('NOT_FOUND');
      if (c.revoked_at) throw new ProblemError('CONFLICT', 'the client is revoked');
      const next = {
        name: body.name ?? c.name, scopes: body.scopes ?? c.scopes, segments: body.segments ?? c.segments, fields: body.fields ?? c.fields, ipAllowlist: body.ipAllowlist ?? c.ip_allowlist,
        certSha256: body.certSha256 === undefined ? c.cert_sha256 : body.certSha256, rate: body.rateLimitPerMinute ?? c.rate_limit_per_minute,
        providerId: body.providerId === undefined ? c.provider_id : body.providerId,
      };
      await this.check(tx, t, next);
      try {
        await tx.execute(sql`UPDATE data_service_clients SET name = ${next.name}, scopes = ${textArray(next.scopes)}, segments = ${textArray(next.segments)}::segment[],
          fields = ${textArray(next.fields)}, ip_allowlist = ${textArray(next.ipAllowlist)}, cert_sha256 = ${next.certSha256}, rate_limit_per_minute = ${next.rate},
          provider_id = ${next.providerId}::uuid, version = version + 1 WHERE id = ${id}`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a client named "${next.name}" exists`);
        throw e;
      }
      await audit(tx, t.tenant.id, { action: 'dataservice.client_updated', actorId: t.principal.userId, targetType: 'data_service_client', targetId: id, ip, details: { fields: Object.keys(body) } });
      return this.one(tx, id);
    });
    this.resolver.forget();
    return out;
  }

  async rotate(t: TenantRequestContext, id: string, ip: string) {
    this.admin(t);
    const { prefix, key } = this.newKey();
    const out = await this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await tx.execute(sql`UPDATE data_service_clients SET prefix = ${prefix}, key_hash = ${sha256(key)}, version = version + 1 WHERE id = ${id} AND revoked_at IS NULL`);
      if ((r.rowCount ?? 0) === 0) {
        if (((await tx.execute(sql`SELECT 1 FROM data_service_clients WHERE id = ${id}`)).rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
        throw new ProblemError('CONFLICT', 'the client is revoked');
      }
      await audit(tx, t.tenant.id, { action: 'dataservice.key_rotated', actorId: t.principal.userId, targetType: 'data_service_client', targetId: id, ip, details: { prefix } });
      return { client: await this.one(tx, id), key };
    });
    this.resolver.forget();
    return out;
  }

  async revoke(t: TenantRequestContext, id: string, ip: string) {
    this.admin(t);
    const out = await this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await tx.execute(sql`UPDATE data_service_clients SET revoked_at = coalesce(revoked_at, now()), version = version + 1 WHERE id = ${id}`);
      if ((r.rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
      await audit(tx, t.tenant.id, { action: 'dataservice.client_revoked', actorId: t.principal.userId, targetType: 'data_service_client', targetId: id, ip });
      return this.one(tx, id);
    });
    this.resolver.forget();
    return out;
  }

  async accessLog(t: TenantRequestContext, q: z.infer<typeof DsAccessLogQuery>) {
    authorize(t, 'data_service.access_log.read');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<{
        id: string; client_id: string; client_name: string; endpoint: 'lookup'; outcome: 'hit'; status: number; latency_ms: number; cached: boolean;
        fields_returned: string[]; fields_denied: string[]; at: string;
      }>(sql`
        SELECT l.id, l.client_id, c.name AS client_name, l.endpoint, l.outcome, l.status, l.latency_ms, l.cached, l.fields_returned, l.fields_denied, l.at
        FROM data_service_access_log l JOIN data_service_clients c ON c.id = l.client_id
        WHERE TRUE ${q.clientId ? sql`AND l.client_id = ${q.clientId}` : sql``} ${q.outcome ? sql`AND l.outcome = ${q.outcome}` : sql``}
          ${q.cursor ? sql`AND l.id < ${q.cursor}` : sql``}
        ORDER BY l.id DESC LIMIT ${q.limit + 1}`)).rows;
      const page = rows.slice(0, q.limit);
      return {
        data: page.map((r) => ({
          id: r.id, clientId: r.client_id, clientName: r.client_name, endpoint: r.endpoint, outcome: r.outcome, status: r.status, latencyMs: r.latency_ms, cached: r.cached,
          fieldsReturned: r.fields_returned, fieldsDenied: r.fields_denied, at: new Date(r.at).toISOString(),
        })),
        nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      };
    });
  }

  async usage(t: TenantRequestContext) {
    authorize(t, 'data_service.access_log.read');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<{ id: string; name: string; r24: number; hits: number; misses: number; denied: number; errors: number; p95: number | null; r7: number }>(sql`
        SELECT c.id, c.name,
          count(l.id) FILTER (WHERE l.at > now() - interval '1 day')::int AS r24,
          count(l.id) FILTER (WHERE l.at > now() - interval '1 day' AND l.outcome = 'hit')::int AS hits,
          count(l.id) FILTER (WHERE l.at > now() - interval '1 day' AND l.outcome = 'miss')::int AS misses,
          count(l.id) FILTER (WHERE l.at > now() - interval '1 day' AND l.outcome IN ('field_denied', 'rejected'))::int AS denied,
          count(l.id) FILTER (WHERE l.at > now() - interval '1 day' AND l.outcome IN ('error', 'timeout'))::int AS errors,
          (percentile_disc(0.95) WITHIN GROUP (ORDER BY l.latency_ms) FILTER (WHERE l.at > now() - interval '1 day' AND l.endpoint IN ('lookup', 'routing')))::int AS p95,
          count(l.id)::int AS r7
        FROM data_service_clients c
        LEFT JOIN data_service_access_log l ON l.client_id = c.id AND l.at > now() - interval '7 days'
        GROUP BY c.id, c.name ORDER BY c.name`)).rows;
      return {
        data: rows.map((r) => ({ clientId: r.id, name: r.name, requests24h: r.r24, hits24h: r.hits, misses24h: r.misses, denied24h: r.denied, errors24h: r.errors, p95LatencyMs24h: r.p95, requests7d: r.r7 })),
      };
    });
  }

  /** B136: requests older than 90 days are deleted (daily). */
  async prune(): Promise<number> {
    return this.db.withAnonymous(async (tx) => (await tx.execute<{ n: number }>(sql`SELECT app.ds_access_log_prune(now() - interval '90 days') AS n`)).rows[0]?.n ?? 0);
  }
}
