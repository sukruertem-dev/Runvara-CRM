import { Inject, Injectable } from '@nestjs/common';
import { permissionScope } from '@flexa/authz';
import type { DialerListCreate, DialerListPatch, DsField, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { isUniqueViolation, ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { enabledChannels } from '../customers/customers.service';
import { settingValue } from '../telephony/settings';
import { DsAccessLog, requireScope, type DsClient } from './ds-auth';
import { DsLookupService, effectiveFields } from './lookup.service';

// P10c (docs/p10-plan.md §20, DS-06, B137): dialer lists and their export to the PBX. A list is a segment, B2C tags
// and RFM segments, and optionally a team (then only its members' customers). What a dialer gets: contacts with a
// phone, not on the do-not-call list, and for B2C only with phone consent (CC-06, AC-G7-5); with the calling hours.
// Admin manages every list, a Manager their teams' (A34 `dialer.list.manage`).

type ListRow = {
  id: string; name: string; segment: 'b2b' | 'b2c'; tags: string[]; rfm: ('champions' | 'loyal' | 'new' | 'at_risk' | 'hibernating' | 'regular')[];
  team_id: string | null; team_name: string | null; created_by: string; creator_name: string; created_at: string; updated_at: string; version: number;
};
type Candidate = { id: string; name: string; phone: string | null; dnc: boolean; consent: boolean; owner: string; rfm: string | null; max_priority: number | null; open_count: number; ext: string | null; queue: string | null };
const iso = (v: string): string => new Date(v).toISOString();
const textArray = (v: readonly string[]) => sql`${`{${v.join(',')}}`}::text[]`;
const EXPORT_LIMIT = 50_000;

@Injectable()
export class DialerListsService {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly accessLog: DsAccessLog, private readonly lookup: DsLookupService) {}

  private scope(t: TenantRequestContext) {
    authorize(t, 'dialer.list.manage');
    return permissionScope(t.authz, 'dialer.list.manage');
  }

  /** Lists the person may manage (alias `d`): all, or their teams'. */
  private visible(t: TenantRequestContext): SQL {
    const s = this.scope(t);
    if (s.kind === 'all') return sql`TRUE`;
    if (s.kind === 'none' || !s.team) return sql`FALSE`;
    return sql`d.team_id = ANY(${uuidArray([...t.access.managedTeamIds, ...t.access.teamIds])})`;
  }

  private teamAllowed(t: TenantRequestContext, teamId: string | null): void {
    const s = this.scope(t);
    if (s.kind === 'all') return;
    // A Manager's list is always one of their teams'.
    if (!teamId || ![...t.access.managedTeamIds, ...t.access.teamIds].includes(teamId)) throw new ProblemError('FORBIDDEN', 'a list of one of your teams');
  }

  private async rows(tx: Db, where: SQL): Promise<ListRow[]> {
    return (await tx.execute<ListRow>(sql`
      SELECT d.id, d.name, d.segment, d.tags, d.rfm, d.team_id, tm.name AS team_name, d.created_by, u.display_name AS creator_name, d.created_at, d.updated_at, d.version
      FROM dialer_lists d JOIN users u ON u.id = d.created_by LEFT JOIN teams tm ON tm.id = d.team_id
      WHERE ${where} ORDER BY d.name, d.id`)).rows;
  }

  private view(d: ListRow) {
    return {
      id: d.id, name: d.name, segment: d.segment, tags: d.tags, rfm: d.rfm, team: d.team_id ? { id: d.team_id, name: d.team_name ?? '' } : null,
      createdBy: { id: d.created_by, displayName: d.creator_name }, createdAt: iso(d.created_at), updatedAt: iso(d.updated_at), version: d.version,
    };
  }

  private async one(tx: Db, t: TenantRequestContext, id: string): Promise<ListRow> {
    const [d] = await this.rows(tx, sql`d.id = ${id} AND ${this.visible(t)}`);
    if (!d) throw new ProblemError('NOT_FOUND');
    return d;
  }

  async list(t: TenantRequestContext) {
    const where = this.visible(t);
    return this.db.withTenant(dbCtx(t), async (tx) => ({ data: (await this.rows(tx, where)).map((d) => this.view(d)) }));
  }

  async create(t: TenantRequestContext, body: z.infer<typeof DialerListCreate>) {
    this.teamAllowed(t, body.teamId);
    if (!t.segments.includes(body.segment)) throw new ProblemError('VALIDATION_FAILED', 'a list of a segment you work in');
    if (body.segment === 'b2b' && (body.tags.length || body.rfm.length)) throw new ProblemError('VALIDATION_FAILED', 'tags and RFM segments are B2C audiences');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      try {
        const [r] = (await tx.execute<{ id: string }>(sql`
          INSERT INTO dialer_lists (tenant_id, segment, name, tags, rfm, team_id, created_by)
          VALUES (${t.tenant.id}, ${body.segment}::segment, ${body.name}, ${textArray(body.tags)}, ${textArray(body.rfm)}, ${body.teamId}::uuid, ${t.principal.userId}) RETURNING id`)).rows;
        const id = r?.id ?? '';
        await audit(tx, t.tenant.id, { action: 'dialer.list_created', actorId: t.principal.userId, targetType: 'dialer_list', targetId: id, details: { name: body.name, segment: body.segment } });
        return this.view(await this.one(tx, t, id));
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a list named "${body.name}" exists`);
        throw e;
      }
    });
  }

  async patch(t: TenantRequestContext, id: string, version: number, body: z.infer<typeof DialerListPatch>) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const d = await this.one(tx, t, id);
      if (d.version !== version) throw new ProblemError('PRECONDITION_FAILED');
      const next = { name: body.name ?? d.name, tags: body.tags ?? d.tags, rfm: body.rfm ?? d.rfm, teamId: body.teamId === undefined ? d.team_id : body.teamId };
      this.teamAllowed(t, next.teamId);
      if (d.segment === 'b2b' && (next.tags.length || next.rfm.length)) throw new ProblemError('VALIDATION_FAILED', 'tags and RFM segments are B2C audiences');
      try {
        await tx.execute(sql`UPDATE dialer_lists SET name = ${next.name}, tags = ${textArray(next.tags)}, rfm = ${textArray(next.rfm)}, team_id = ${next.teamId}::uuid, version = version + 1 WHERE id = ${id}`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a list named "${next.name}" exists`);
        throw e;
      }
      await audit(tx, t.tenant.id, { action: 'dialer.list_updated', actorId: t.principal.userId, targetType: 'dialer_list', targetId: id, details: { fields: Object.keys(body) } });
      return this.view(await this.one(tx, t, id));
    });
  }

  async remove(t: TenantRequestContext, id: string) {
    await this.db.withTenant(dbCtx(t), async (tx) => {
      await this.one(tx, t, id);
      await tx.execute(sql`DELETE FROM dialer_lists WHERE id = ${id}`);
      await audit(tx, t.tenant.id, { action: 'dialer.list_deleted', actorId: t.principal.userId, targetType: 'dialer_list', targetId: id });
    });
  }

  /** Every contact of the list's audience with why it can or cannot be called (one pass, no per-contact queries). */
  private async candidates(tx: Db, tenantId: string, d: Pick<ListRow, 'segment' | 'tags' | 'rfm' | 'team_id'>, limit: number): Promise<Candidate[]> {
    const phoneConsent = d.segment === 'b2c' ? (await enabledChannels(tx, tenantId)).includes('phone') : true;
    const audience = d.segment === 'b2c' && (d.tags.length || d.rfm.length)
      ? sql`AND EXISTS (SELECT 1 FROM customer_profiles cp WHERE cp.contact_id = t.id
          ${d.tags.length ? sql`AND cp.tags && ${textArray(d.tags)}` : sql``} ${d.rfm.length ? sql`AND cp.rfm_segment = ANY(${textArray(d.rfm)})` : sql``})`
      : sql``;
    const team = d.team_id ? sql`AND t.owner_user_id IN (SELECT m.user_id FROM team_members m WHERE m.team_id = ${d.team_id})` : sql``;
    return (await tx.execute<Candidate>(sql`
      SELECT t.id, t.full_name AS name, p.e164 AS phone,
        (p.e164 IS NOT NULL AND EXISTS (SELECT 1 FROM dnc_numbers n WHERE n.e164 = p.e164)) AS dnc,
        ${d.segment === 'b2c'
          ? (phoneConsent ? sql`EXISTS (SELECT 1 FROM consents c WHERE c.contact_id = t.id AND c.channel = 'phone' AND c.status = 'granted')` : sql`FALSE`)
          : sql`TRUE`} AS consent,
        t.owner_user_id AS owner,
        (SELECT cp.rfm_segment FROM customer_profiles cp WHERE cp.contact_id = t.id) AS rfm,
        (SELECT max(k.priority)::int FROM tasks k JOIN statuses s ON s.id = k.status_id WHERE k.related_type = 'contact' AND k.related_id = t.id AND k.deleted_at IS NULL AND s.category <> 'closed') AS max_priority,
        (SELECT count(*)::int FROM tasks k JOIN statuses s ON s.id = k.status_id WHERE k.related_type = 'contact' AND k.related_id = t.id AND k.deleted_at IS NULL AND s.category <> 'closed') AS open_count,
        (SELECT x.extension FROM agent_extensions x WHERE x.user_id = t.owner_user_id ORDER BY x.extension LIMIT 1) AS ext,
        (SELECT q.queue_ref FROM telephony_queues q JOIN team_members m ON m.team_id = q.team_id AND m.user_id = t.owner_user_id ORDER BY q.name LIMIT 1) AS queue
      FROM contacts t
      LEFT JOIN LATERAL (SELECT cpt.e164 FROM contact_points cpt WHERE cpt.owner_type = 'contact' AND cpt.owner_id = t.id AND cpt.kind = 'phone' ORDER BY cpt.is_primary DESC, cpt.created_at LIMIT 1) p ON TRUE
      WHERE t.deleted_at IS NULL AND t.merged_into IS NULL AND t.anonymized_at IS NULL AND ${d.segment}::segment = ANY (t.segments) ${audience} ${team}
      ORDER BY t.id LIMIT ${limit}`)).rows;
  }

  async preview(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const d = await this.one(tx, t, id);
      const all = await this.candidates(tx, t.tenant.id, d, EXPORT_LIMIT);
      const callable = all.filter((c) => c.phone && !c.dnc && c.consent);
      return {
        callable: callable.length,
        excluded: { noPhone: all.filter((c) => !c.phone).length, dnc: all.filter((c) => c.phone && c.dnc).length, noConsent: all.filter((c) => c.phone && !c.dnc && !c.consent).length },
        // The sample shows the last digits only (the full numbers go to the PBX, not to the screen).
        sample: callable.slice(0, 5).map((c) => ({ contactId: c.id, name: c.name, phone: `•••${(c.phone ?? '').slice(-4)}` })),
      };
    });
  }

  /** DS-06: the list for the PBX, with the calling hours; each export is audited and logged. */
  async export(client: DsClient, startedAt: number, id: string) {
    requireScope(client, 'dialer_export');
    const meta = await this.lookup.tenantMeta(client.tenantId);
    const fields = effectiveFields(client, meta.allowed).filter((f): f is Extract<DsField, 'displayName' | 'segment' | 'priority' | 'ownerExtension' | 'openCaseCount' | 'recordType' | 'recordId' | 'preferredQueue'> =>
      ['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount', 'recordType', 'recordId', 'preferredQueue'].includes(f));
    const out = await this.db.withTenant({ tenantId: client.tenantId, userId: null, segments: client.segments }, async (tx) => {
      // The list is visible only within the client's segments (RLS on dialer_lists).
      const [d] = (await tx.execute<ListRow>(sql`SELECT id, name, segment, tags, rfm, team_id FROM dialer_lists WHERE id = ${id}`)).rows;
      if (!d) throw new ProblemError('NOT_FOUND');
      const hours = await settingValue(tx, 'call_center.calling_hours') as { days: number[]; from: string; to: string };
      const rows = (await this.candidates(tx, client.tenantId, d, EXPORT_LIMIT)).filter((c) => c.phone && !c.dnc && c.consent);
      await audit(tx, client.tenantId, { action: 'dataservice.dialer_exported', actorType: 'service', actorId: null, targetType: 'dialer_list', targetId: d.id, details: { clientId: client.id, rows: rows.length } });
      return { d, hours, rows };
    });
    const all = {
      displayName: (c: Candidate) => c.name, segment: () => out.d.segment, recordType: () => 'contact' as const, recordId: (c: Candidate) => c.id, ownerExtension: (c: Candidate) => c.ext,
      openCaseCount: (c: Candidate) => c.open_count, preferredQueue: (c: Candidate) => c.queue,
      priority: (c: Candidate) => ((c.max_priority ?? 0) >= 3 || c.rfm === 'champions' || c.rfm === 'loyal' ? 'high' : c.rfm === 'hibernating' ? 'low' : 'normal'),
    };
    const result = {
      list: { id: out.d.id, name: out.d.name, segment: out.d.segment },
      callingHours: { days: out.hours.days, from: out.hours.from, to: out.hours.to, timezone: meta.timezone },
      generatedAt: new Date().toISOString(),
      rows: out.rows.map((c) => ({ phone: c.phone ?? '', ...Object.fromEntries(fields.map((f) => [f, all[f](c)])) })),
    };
    this.accessLog.later(client, { endpoint: 'dialer_export', phone: null, outcome: 'exported', status: 200, latencyMs: performance.now() - startedAt, fieldsReturned: fields });
    return { result, fields };
  }
}
