import { Inject, Injectable } from '@nestjs/common';
import type { ApiEnv } from '@flexa/config';
import { DS_FIELDS, type DsField } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { ProblemError } from '../../common/problem';
import { DB, ENV, REDIS, type Redis } from '../../infra/tokens';
import { phoneCountry } from '../crm/crm.service';
import { settingValue } from '../telephony/settings';
import { DsAccessLog, requireScope, type AccessEntry, type DsClient } from './ds-auth';

// P10c (docs/p10-plan.md §18, DS-01/02/04/07, ADR-0016): who is calling, for the PBX. Records are matched under the
// client's segments (RLS), never more; the fields are the client's within the workspace policy. Answers are cached
// 60 s (unknown numbers 15 s) under the tenant's generation, which CRM changes bump (`bumpGeneration`). The server
// gives up after 120 ms (504, `Retry-After: 0`): the PBX then takes its default route.

export type DsRecord = Partial<{
  displayName: string; segment: 'b2b' | 'b2c' | 'both'; priority: 'high' | 'normal' | 'low'; ownerExtension: string | null; openCaseCount: number;
  recordType: 'contact' | 'account' | 'lead'; recordId: string; ownerName: string | null; accountName: string | null; openCaseSummary: string[];
  preferredQueue: string | null; lastCallAt: string | null;
}>;
type Full = Required<DsRecord>;
interface Found { known: boolean; ambiguous: boolean; record: Full | null }
interface TenantMeta { at: number; country: ReturnType<typeof phoneCountry>; timezone: string; allowed: DsField[] }

const HIT_TTL_SEC = 60;
const MISS_TTL_SEC = 15;
const META_MS = 30_000;

/** Redis key of the tenant's cache generation. */
const genKey = (tenantId: string): string => `ds:gen:${tenantId}`;

/** The fields a client receives now: its own, within the workspace policy. */
export function effectiveFields(client: Pick<DsClient, 'fields'>, allowed: readonly DsField[]): DsField[] {
  return DS_FIELDS.filter((f) => client.fields.includes(f) && allowed.includes(f));
}

/** Requested fields split into what is returned and what is denied (unknown names count as denied). */
export function splitFields(requested: string | undefined, effective: readonly DsField[]): { give: DsField[]; denied: string[] } {
  if (requested === undefined || requested.trim() === '') return { give: [...effective], denied: [] };
  const asked = [...new Set(requested.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 30);
  return {
    give: effective.filter((f) => asked.includes(f)),
    denied: asked.filter((f) => !(effective as readonly string[]).includes(f)).map((f) => f.slice(0, 40)),
  };
}

export function pick(record: Full, fields: readonly DsField[]): DsRecord {
  return Object.fromEntries(fields.map((f) => [f, record[f]]));
}

@Injectable()
export class DsLookupService {
  private readonly meta = new Map<string, TenantMeta>();

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly accessLog: DsAccessLog,
    @Inject(ENV) private readonly env: ApiEnv,
  ) {}

  /** The tenant's country (number parsing), time zone and field policy; kept 30 s. */
  async tenantMeta(tenantId: string): Promise<TenantMeta> {
    const hit = this.meta.get(tenantId);
    if (hit && Date.now() - hit.at < META_MS) return hit;
    const m = await this.db.withTenant({ tenantId, userId: null }, async (tx) => {
      const [t] = (await tx.execute<{ locale: string; timezone: string }>(sql`SELECT locale, timezone FROM tenants WHERE id = ${tenantId}`)).rows;
      const policy = await settingValue(tx, 'data_service.field_policy') as { allowed: DsField[] };
      return { at: Date.now(), country: phoneCountry(t?.locale ?? 'tr'), timezone: t?.timezone ?? 'Europe/Istanbul', allowed: policy.allowed };
    });
    this.meta.set(tenantId, m);
    return m;
  }

  /** A policy changed here: read it again on the next request. */
  forgetTenant(tenantId: string): void {
    this.meta.delete(tenantId);
  }

  async bumpGeneration(tenantId: string): Promise<void> {
    await this.redis.incr(genKey(tenantId));
  }

  e164(raw: string, country: TenantMeta['country']): string {
    const p = parsePhoneNumberFromString(raw.trim(), country);
    if (!p?.isValid()) throw new ProblemError('PHONE_INVALID', `"${raw.slice(0, 40)}" is not a valid phone number`);
    return p.number;
  }

  /** The number's best match under the client's segments, all fields (filtered by the caller). Cached. */
  private async find(client: DsClient, e164: string): Promise<{ found: Found; cached: boolean }> {
    const gen = (await this.redis.get(genKey(client.tenantId))) ?? '0';
    const key = `ds:l:${client.tenantId}:${gen}:${[...client.segments].sort().join('+')}:${e164}`;
    const cached = await this.redis.get(key);
    if (cached) return { found: JSON.parse(cached) as Found, cached: true };
    const found = await this.db.withTenant({ tenantId: client.tenantId, userId: null, segments: client.segments }, (tx) => this.compute(tx, client, e164));
    await this.redis.set(key, JSON.stringify(found), 'EX', found.known ? HIT_TTL_SEC : MISS_TTL_SEC);
    return { found, cached: false };
  }

  private async compute(tx: Db, client: DsClient, e164: string): Promise<Found> {
    // Records holding the number that the client's segments let it see (RLS on contacts, accounts and leads).
    const hits = (await tx.execute<{ type: 'contact' | 'account' | 'lead'; id: string; name: string; segs: ('b2b' | 'b2c')[]; owner: string | null; company: string | null }>(sql`
      SELECT p.owner_type AS type, p.owner_id AS id,
        coalesce(c.full_name, a.name, btrim(l.first_name || ' ' || l.last_name)) AS name,
        coalesce(c.segments::text[], a.segments::text[], ARRAY[l.segment::text]) AS segs,
        coalesce(c.owner_user_id, a.owner_user_id, l.owner_user_id) AS owner,
        CASE WHEN a.id IS NOT NULL THEN a.name ELSE l.company END AS company
      FROM contact_points p
      LEFT JOIN contacts c ON p.owner_type = 'contact' AND c.id = p.owner_id AND c.deleted_at IS NULL AND c.merged_into IS NULL
      LEFT JOIN accounts a ON p.owner_type = 'account' AND a.id = p.owner_id AND a.deleted_at IS NULL AND a.merged_into IS NULL
      LEFT JOIN leads l ON p.owner_type = 'lead' AND l.id = p.owner_id AND l.deleted_at IS NULL AND l.converted_at IS NULL
      WHERE p.e164 = ${e164} AND p.kind = 'phone' AND (c.id IS NOT NULL OR a.id IS NOT NULL OR l.id IS NOT NULL)
      ORDER BY CASE p.owner_type WHEN 'contact' THEN 1 WHEN 'account' THEN 2 ELSE 3 END, p.owner_id
      LIMIT 2`)).rows;
    const top = hits[0];
    if (!top) return { known: false, ambiguous: false, record: null };
    const [d] = (await tx.execute<{
      owner_name: string | null; ext: string | null; queue: string | null; open_count: number; max_priority: number | null; titles: string[] | null;
      rfm: string | null; account_name: string | null; last_call: string | null;
    }>(sql`
      SELECT
        (SELECT u.display_name FROM users u WHERE u.id = ${top.owner}::uuid) AS owner_name,
        (SELECT x.extension FROM agent_extensions x WHERE x.user_id = ${top.owner}::uuid ORDER BY x.extension LIMIT 1) AS ext,
        (SELECT q.queue_ref FROM telephony_queues q JOIN team_members m ON m.team_id = q.team_id AND m.user_id = ${top.owner}::uuid ORDER BY q.name LIMIT 1) AS queue,
        o.open_count, o.max_priority, o.titles,
        ${top.type === 'contact' ? sql`(SELECT cp.rfm_segment FROM customer_profiles cp WHERE cp.contact_id = ${top.id})` : sql`NULL::text`} AS rfm,
        ${top.type === 'contact'
          ? sql`(SELECT a.name FROM account_contact_roles r JOIN accounts a ON a.id = r.account_id AND a.deleted_at IS NULL WHERE r.contact_id = ${top.id} ORDER BY r.is_primary DESC, r.created_at LIMIT 1)`
          : sql`${top.company}::text`} AS account_name,
        (SELECT max(c.ringing_at) FROM calls c WHERE (c.direction = 'in' AND c.from_e164 = ${e164}) OR (c.direction = 'out' AND c.to_e164 = ${e164})) AS last_call
      FROM (
        SELECT count(*)::int AS open_count, max(t.priority)::int AS max_priority,
          (array_agg(t.title ORDER BY t.priority DESC, t.due_at NULLS LAST, t.id))[1:3] AS titles
        FROM tasks t JOIN statuses s ON s.id = t.status_id
        WHERE t.related_type = ${top.type} AND t.related_id = ${top.id} AND t.deleted_at IS NULL AND s.category <> 'closed'
      ) o`)).rows;
    const segs = top.segs.filter((s) => client.segments.includes(s));
    const priority: Full['priority'] = (d?.max_priority ?? 0) >= 3 || d?.rfm === 'champions' || d?.rfm === 'loyal' ? 'high' : d?.rfm === 'hibernating' ? 'low' : 'normal';
    return {
      known: true,
      ambiguous: hits.length > 1,
      record: {
        displayName: top.name, segment: segs.length === 2 ? 'both' : (segs[0] ?? 'b2b'), priority, ownerExtension: d?.ext ?? null, openCaseCount: d?.open_count ?? 0,
        recordType: top.type, recordId: top.id, ownerName: d?.owner_name ?? null, accountName: d?.account_name ?? null, openCaseSummary: d?.titles ?? [],
        preferredQueue: d?.queue ?? null, lastCallAt: d?.last_call ? new Date(d.last_call).toISOString() : null,
      },
    };
  }

  /** `find` within the latency budget: past 120 ms the PBX is told to go on without us. */
  /** The whole answer within the budget, counted from when the request came in (key resolution, tenant metadata, the
   *  match): past 120 ms the PBX is told to go on without us. */
  private async guarded<T>(client: DsClient, endpoint: 'lookup' | 'routing', startedAt: number, phone: string,
    run: (e164: string, meta: TenantMeta) => Promise<{ result: T; entry: AccessEntry }>): Promise<T> {
    let e164: string | null = null;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      const left = Math.max(1, this.env.DATASERVICE_LOOKUP_TIMEOUT_MS - (performance.now() - startedAt));
      timer = setTimeout(() => { reject(new ProblemError('LOOKUP_TIMEOUT', 'the lookup took too long; use the default route', {}, { 'retry-after': '0' })); }, left);
    });
    const work = (async () => {
      const meta = await this.tenantMeta(client.tenantId);
      e164 = this.e164(phone, meta.country);
      return run(e164, meta);
    })();
    try {
      // Logged only when answered in time: an answer that comes after the 504 is not one the PBX got.
      const { result, entry } = await Promise.race([work, timeout]);
      this.accessLog.later(client, { ...entry, latencyMs: performance.now() - startedAt });
      return result;
    } catch (e) {
      const status = e instanceof ProblemError ? e.status : 500;
      this.accessLog.later(client, { endpoint, phone: e164, outcome: status === 504 ? 'timeout' : status < 500 ? 'rejected' : 'error', status, latencyMs: performance.now() - startedAt });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** DS-01/DS-04: the caller, with the fields the client may receive; others asked for are left out and logged. */
  async lookup(client: DsClient, startedAt: number, phone: string, requested: string | undefined) {
    requireScope(client, 'lookup');
    return this.guarded(client, 'lookup', startedAt, phone, async (e164, meta) => {
      const { found, cached } = await this.find(client, e164);
      const { give, denied } = splitFields(requested, effectiveFields(client, meta.allowed));
      const match = found.record ? pick(found.record, give) : null;
      return {
        result: { phone: e164, known: found.known, ambiguous: found.ambiguous, match, deniedFields: denied },
        entry: {
          endpoint: 'lookup', phone: e164, outcome: denied.length ? 'field_denied' : found.known ? 'hit' : 'miss', status: 200, latencyMs: 0,
          cached, fieldsReturned: match ? give : [], fieldsDenied: denied,
        },
      };
    });
  }

  /** DS-07: what the PBX routes by. The field policy applies here too. */
  async routing(client: DsClient, startedAt: number, phone: string) {
    requireScope(client, 'routing');
    return this.guarded(client, 'routing', startedAt, phone, async (e164, meta) => {
      const { found, cached } = await this.find(client, e164);
      const give = effectiveFields(client, meta.allowed).filter((f) => f === 'ownerExtension' || f === 'segment' || f === 'priority' || f === 'preferredQueue');
      return {
        result: { phone: e164, known: found.known, ...(found.record ? pick(found.record, give) : {}) },
        entry: { endpoint: 'routing', phone: e164, outcome: found.known ? 'hit' : 'miss', status: 200, latencyMs: 0, cached, fieldsReturned: found.known ? give : [] },
      };
    });
  }
}
