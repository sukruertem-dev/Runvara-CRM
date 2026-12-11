import { Inject, Injectable, Logger } from '@nestjs/common';
import { permissionScope } from '@flexa/authz';
import { DIALER_SKIP_REASONS, type DialerCampaignCreate, type DialerCampaignPatch, type DialerCampaignView, type DialerEntryView, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { isUniqueViolation, ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { reachability } from '../customers/customers.service';
import { listCandidates, type ListRow } from '../dataservice/dialer.service';
import { SYSTEM_SEGMENTS, withinCallingHours } from '../telephony/calls.service';
import { dispositionLabels, settingValue } from '../telephony/settings';
import { TelephonyService, type ProviderRow } from '../telephony/telephony.service';

// Dialer campaigns (CC-15, docs/p11-plan.md §24–25). A campaign queues the callable contacts of a dialer list and
// hands them to its agents: in preview mode one by one on request, in progressive mode automatically to every
// ready agent (one call each, nothing predicted). Do-not-call, consent and calling hours are checked again right
// before every call; a call that fails a check never reaches the PBX (AC-G8-3).

type Campaign = {
  id: string; tenant_id: string; list_id: string; list_name: string; segment: 'b2b' | 'b2c'; team_id: string | null; team_name: string | null; name: string;
  mode: 'preview' | 'progressive'; agent_ids: string[]; max_attempts: number; retry: Retry; status: 'draft' | 'running' | 'paused' | 'finished';
  started_at: string | null; finished_at: string | null; created_by: string; creator_name: string; version: number;
};
type Retry = { busy: number; noAnswer: number; failed: number };
type Entry = {
  id: string; campaign_id: string; contact_id: string; phone: string; segment: 'b2b' | 'b2c'; status: z.output<typeof DialerEntryView>['status']; attempts: number;
  reserved_by: string | null; reserved_until: string | null; call_id: string | null; last_outcome: z.output<typeof DialerEntryView>['lastOutcome'];
};
type Outcome = 'answered' | 'busy' | 'no_answer' | 'failed' | 'canceled';
/** How long a preview reservation holds a contact for one agent. */
const RESERVATION = '10 minutes';
/** A call that never appeared, or that kept ringing without any further event from the PBX, counts as failed after
 *  this long; an answered call whose end never came counts as answered after `STALE_TALK` (B158). */
const LOST_CALL = '15 minutes';
const STALE_TALK = '4 hours';
const MAX_ENTRIES = 50_000;
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);

@Injectable()
export class DialerCampaignsService {
  private readonly log = new Logger('dialer');

  constructor(@Inject(DB) private readonly db: DbHandle, private readonly telephony: TelephonyService) {}

  // ------------------------------------------------------------------ scope
  private manageScope(t: TenantRequestContext) {
    authorize(t, 'dialer.campaign.manage');
    return permissionScope(t.authz, 'dialer.campaign.manage');
  }

  /** Campaigns (alias `c`) the caller manages: all, or their teams'. */
  private managed(t: TenantRequestContext): SQL {
    const s = this.manageScope(t);
    if (s.kind === 'all') return sql`TRUE`;
    if (s.kind === 'none' || !s.team) return sql`FALSE`;
    return sql`c.team_id = ANY(${uuidArray([...t.access.managedTeamIds, ...t.access.teamIds])})`;
  }

  private async rows(tx: Db, where: SQL): Promise<Campaign[]> {
    return (await tx.execute<Campaign>(sql`
      SELECT c.id, c.tenant_id, c.list_id, l.name AS list_name, c.segment, c.team_id, tm.name AS team_name, c.name, c.mode, c.agent_ids::text[] AS agent_ids, c.max_attempts, c.retry,
        c.status, c.started_at, c.finished_at, c.created_by, u.display_name AS creator_name, c.version
      FROM dialer_campaigns c JOIN dialer_lists l ON l.id = c.list_id JOIN users u ON u.id = c.created_by LEFT JOIN teams tm ON tm.id = c.team_id
      WHERE ${where} ORDER BY c.created_at DESC, c.id`)).rows;
  }

  private async one(tx: Db, t: TenantRequestContext, id: string): Promise<Campaign> {
    const [c] = await this.rows(tx, sql`c.id = ${id} AND ${this.managed(t)}`);
    if (!c) throw new ProblemError('NOT_FOUND');
    return c;
  }

  private async stats(tx: Db, c: Campaign): Promise<z.output<typeof DialerCampaignView>['stats']> {
    const [s] = (await tx.execute<{ total: number; pending: number; progress: number; done: number; failed: number; attempts: number; skipped: Record<string, number> | null }>(sql`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status IN ('reserved', 'calling'))::int AS progress,
        count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'failed')::int AS failed, COALESCE(sum(attempts), 0)::int AS attempts,
        (SELECT jsonb_object_agg(r, n) FROM (SELECT skip_reason AS r, count(*)::int AS n FROM dialer_entries WHERE campaign_id = ${c.id} AND status = 'skipped' GROUP BY 1) x) AS skipped
      FROM dialer_entries WHERE campaign_id = ${c.id}`)).rows;
    const calls = (await tx.execute<{ agent: string; name: string; calls: number; answered: number; ended: number }>(sql`
      SELECT k.agent_user_id AS agent, u.display_name AS name, count(*)::int AS calls, count(*) FILTER (WHERE k.answered_at IS NOT NULL)::int AS answered,
        count(*) FILTER (WHERE k.status = 'ended')::int AS ended
      FROM calls k JOIN users u ON u.id = k.agent_user_id
      JOIN dialer_entries e ON e.id = k.dialer_entry_id WHERE e.campaign_id = ${c.id} GROUP BY 1, 2 ORDER BY 2`)).rows;
    const answered = calls.reduce((a, x) => a + x.answered, 0);
    const ended = calls.reduce((a, x) => a + x.ended, 0);
    return {
      total: s?.total ?? 0, pending: s?.pending ?? 0, inProgress: s?.progress ?? 0, done: s?.done ?? 0, failed: s?.failed ?? 0,
      skipped: Object.fromEntries(DIALER_SKIP_REASONS.map((r) => [r, s?.skipped?.[r] ?? 0])) as Record<(typeof DIALER_SKIP_REASONS)[number], number>,
      attempts: s?.attempts ?? 0, answered, contactRate: ended === 0 ? null : Math.round((answered * 10000) / ended) / 100,
      perAgent: calls.map((x) => ({ user: { id: x.agent, displayName: x.name }, calls: x.calls, answered: x.answered })),
    };
  }

  private async view(tx: Db, c: Campaign): Promise<z.output<typeof DialerCampaignView>> {
    const agents = (await tx.execute<{ id: string; display_name: string }>(sql`SELECT id, display_name FROM users WHERE id = ANY(${uuidArray(c.agent_ids)}) ORDER BY display_name`)).rows;
    return {
      id: c.id, name: c.name, list: { id: c.list_id, name: c.list_name }, segment: c.segment, team: c.team_id ? { id: c.team_id, name: c.team_name ?? '' } : null, mode: c.mode,
      agents: agents.map((a) => ({ id: a.id, displayName: a.display_name })), maxAttempts: c.max_attempts, retry: c.retry, status: c.status,
      startedAt: iso(c.started_at), finishedAt: iso(c.finished_at), createdBy: { id: c.created_by, displayName: c.creator_name }, version: c.version, stats: await this.stats(tx, c),
    };
  }

  // ------------------------------------------------------------------ managing
  async list(t: TenantRequestContext) {
    const where = this.managed(t);
    return this.db.withTenant(dbCtx(t), async (tx) => ({ data: await Promise.all((await this.rows(tx, where)).map((c) => this.view(tx, c))) }));
  }

  async get(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => this.view(tx, await this.one(tx, t, id)));
  }

  /** Agents must have an extension (they call through it); a Manager's agents are members of their teams. */
  private async assertAgents(tx: Db, t: TenantRequestContext, ids: readonly string[]): Promise<void> {
    const s = this.manageScope(t);
    if (s.kind !== 'all' && ids.some((id) => id !== t.principal.userId && !t.access.teamMemberIds.includes(id))) {
      throw new ProblemError('FORBIDDEN', 'agents of your teams only');
    }
    const found = (await tx.execute<{ user_id: string }>(sql`
      SELECT DISTINCT a.user_id FROM agent_extensions a JOIN memberships m ON m.user_id = a.user_id AND m.status = 'active' WHERE a.user_id = ANY(${uuidArray(ids)})`)).rows.map((r) => r.user_id);
    const missing = ids.filter((id) => !found.includes(id));
    if (missing.length) throw new ProblemError('VALIDATION_FAILED', 'every agent needs an extension', { field: 'agentIds', missing });
  }

  async create(t: TenantRequestContext, body: z.infer<typeof DialerCampaignCreate>) {
    const scope = this.manageScope(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      // The list must be one the caller manages (dialer.list.manage, the same A34 row); RLS keeps it in their segments.
      const [l] = (await tx.execute<{ id: string; segment: 'b2b' | 'b2c'; team_id: string | null }>(sql`SELECT id, segment, team_id FROM dialer_lists WHERE id = ${body.listId}`)).rows;
      const teams = [...t.access.managedTeamIds, ...t.access.teamIds];
      if (!l || (scope.kind !== 'all' && !(l.team_id && teams.includes(l.team_id)))) throw new ProblemError('NOT_FOUND', 'no such dialer list');
      await this.assertAgents(tx, t, body.agentIds);
      const rules = await settingValue(tx, 'dialer.retry_rules') as { maxAttempts: number; busyMinutes: number; noAnswerMinutes: number; failedMinutes: number };
      const retry: Retry = body.retry ?? { busy: rules.busyMinutes, noAnswer: rules.noAnswerMinutes, failed: rules.failedMinutes };
      try {
        const [r] = (await tx.execute<{ id: string }>(sql`
          INSERT INTO dialer_campaigns (tenant_id, list_id, segment, team_id, name, mode, agent_ids, max_attempts, retry, created_by)
          VALUES (${t.tenant.id}, ${l.id}, ${l.segment}::segment, ${l.team_id}, ${body.name}, ${body.mode}, ${uuidArray(body.agentIds)}, ${body.maxAttempts ?? rules.maxAttempts},
            ${JSON.stringify(retry)}::jsonb, ${t.principal.userId}) RETURNING id`)).rows;
        const id = r?.id ?? '';
        await audit(tx, t.tenant.id, { action: 'dialer.campaign_created', actorId: t.principal.userId, targetType: 'dialer_campaign', targetId: id, details: { name: body.name, listId: l.id, mode: body.mode } });
        return await this.view(tx, await this.one(tx, t, id));
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', `a campaign named "${body.name}" exists`);
        throw e;
      }
    });
  }

  async patch(t: TenantRequestContext, id: string, version: number, body: z.infer<typeof DialerCampaignPatch>) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const c = await this.one(tx, t, id);
      if (c.version !== version) throw new ProblemError('PRECONDITION_FAILED');
      if (c.status === 'finished') throw new ProblemError('CAMPAIGN_STATE', 'a finished campaign does not change');
      if (body.agentIds) await this.assertAgents(tx, t, body.agentIds);
      try {
        await tx.execute(sql`UPDATE dialer_campaigns SET name = ${body.name ?? c.name}, mode = ${body.mode ?? c.mode}, agent_ids = ${uuidArray(body.agentIds ?? c.agent_ids)},
          max_attempts = ${body.maxAttempts ?? c.max_attempts}, retry = ${JSON.stringify(body.retry ?? c.retry)}::jsonb, version = version + 1 WHERE id = ${id}`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', 'a campaign with that name exists');
        throw e;
      }
      // An agent taken off the campaign gives back what they held.
      if (body.agentIds) {
        await tx.execute(sql`UPDATE dialer_entries SET status = 'pending', reserved_by = NULL, reserved_until = NULL
          WHERE campaign_id = ${id} AND status = 'reserved' AND NOT (reserved_by = ANY(${uuidArray(body.agentIds)}))`);
      }
      await audit(tx, t.tenant.id, { action: 'dialer.campaign_updated', actorId: t.principal.userId, targetType: 'dialer_campaign', targetId: id, details: { fields: Object.keys(body) } });
      return this.view(tx, await this.one(tx, t, id));
    });
  }

  /** Start or resume: the list's callable contacts not yet in the campaign are queued (CC-06 checks at queueing too). */
  async start(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const c = await this.one(tx, t, id);
      if (c.status === 'running' || c.status === 'finished') throw new ProblemError('CAMPAIGN_STATE', `the campaign is ${c.status}`);
      const [l] = (await tx.execute<ListRow>(sql`SELECT id, name, segment, tags, rfm, team_id FROM dialer_lists WHERE id = ${c.list_id}`)).rows;
      if (!l) throw new ProblemError('NOT_FOUND', 'the campaign’s list is gone');
      const callable = (await listCandidates(tx, t.tenant.id, l, MAX_ENTRIES)).filter((x) => x.phone && !x.dnc && x.consent);
      let queued = 0;
      for (let i = 0; i < callable.length; i += 1000) {
        const part = callable.slice(i, i + 1000);
        const r = await tx.execute(sql`
          INSERT INTO dialer_entries (tenant_id, campaign_id, contact_id, phone, segment)
          SELECT ${t.tenant.id}, ${id}, x.contact_id, x.phone, ${c.segment}::segment
          FROM jsonb_to_recordset(${JSON.stringify(part.map((p) => ({ contact_id: p.id, phone: p.phone })))}::jsonb) AS x(contact_id uuid, phone text)
          ON CONFLICT (campaign_id, contact_id) DO NOTHING`);
        queued += r.rowCount ?? 0;
      }
      await tx.execute(sql`UPDATE dialer_campaigns SET status = 'running', started_at = COALESCE(started_at, now()), version = version + 1 WHERE id = ${id}`);
      await audit(tx, t.tenant.id, { action: 'dialer.campaign_started', actorId: t.principal.userId, targetType: 'dialer_campaign', targetId: id, details: { queued } });
      return this.view(tx, await this.one(tx, t, id));
    });
  }

  async pause(t: TenantRequestContext, id: string) {
    return this.setStatus(t, id, 'paused', ['running']);
  }

  async finish(t: TenantRequestContext, id: string) {
    return this.setStatus(t, id, 'finished', ['draft', 'running', 'paused']);
  }

  private async setStatus(t: TenantRequestContext, id: string, to: 'paused' | 'finished', from: readonly Campaign['status'][]) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const c = await this.one(tx, t, id);
      if (!from.includes(c.status)) throw new ProblemError('CAMPAIGN_STATE', `the campaign is ${c.status}`);
      await tx.execute(sql`UPDATE dialer_campaigns SET status = ${to}, finished_at = ${to === 'finished' ? sql`now()` : sql`finished_at`}, version = version + 1 WHERE id = ${id}`);
      // Reservations end with the run; calls already out finish and are recorded by the job.
      await tx.execute(sql`UPDATE dialer_entries SET status = 'pending', reserved_by = NULL, reserved_until = NULL WHERE campaign_id = ${id} AND status = 'reserved'`);
      if (to === 'finished') await this.finishedEvent(tx, t.tenant.id, id, t.principal.userId);
      await audit(tx, t.tenant.id, { action: `dialer.campaign_${to}`, actorId: t.principal.userId, targetType: 'dialer_campaign', targetId: id });
      return this.view(tx, await this.one(tx, t, id));
    });
  }

  private async finishedEvent(tx: Db, tenantId: string, id: string, by: string | null): Promise<void> {
    await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
      VALUES (${tenantId}, 'dialer.campaign.finished', 'dialer_campaign', ${id}, ${JSON.stringify(by ? { type: 'user', id: by } : { type: 'system', id: null })}::jsonb, '{}'::jsonb, gen_random_uuid())`);
  }

  // ------------------------------------------------------------------ agents
  private assertAgent(t: TenantRequestContext): void {
    authorize(t, 'call_center.call.place');
  }

  async myCampaigns(t: TenantRequestContext) {
    this.assertAgent(t);
    return this.db.withTenant(dbCtx(t), async (tx) => ({
      data: (await tx.execute<{ id: string; name: string; mode: 'preview' | 'progressive'; status: Campaign['status']; pending: number; mine: number }>(sql`
        SELECT c.id, c.name, c.mode, c.status,
          (SELECT count(*)::int FROM dialer_entries e WHERE e.campaign_id = c.id AND e.status = 'pending') AS pending,
          (SELECT count(*)::int FROM dialer_entries e WHERE e.campaign_id = c.id AND e.done_by = ${t.principal.userId}) AS mine
        FROM dialer_campaigns c WHERE ${t.principal.userId}::uuid = ANY(c.agent_ids) AND c.status IN ('running', 'paused') ORDER BY c.name`)).rows,
    }));
  }

  /** A campaign the caller is an agent of (otherwise unknown, 404). */
  private async agentCampaign(tx: Db, t: TenantRequestContext, id: string): Promise<Campaign> {
    const [c] = await this.rows(tx, sql`c.id = ${id} AND ${t.principal.userId}::uuid = ANY(c.agent_ids)`);
    if (!c) throw new ProblemError('NOT_FOUND');
    return c;
  }

  private async entryView(tx: Db, e: Entry): Promise<z.output<typeof DialerEntryView>> {
    const [x] = (await tx.execute<{ campaign: string; name: string; open: number }>(sql`
      SELECT c.name AS campaign, t.full_name AS name,
        (SELECT count(*)::int FROM tasks k JOIN statuses s ON s.id = k.status_id WHERE k.related_type = 'contact' AND k.related_id = t.id AND k.deleted_at IS NULL AND s.category <> 'closed') AS open
      FROM dialer_campaigns c, contacts t WHERE c.id = ${e.campaign_id} AND t.id = ${e.contact_id}`)).rows;
    const last = (await tx.execute<{ at: string; direction: 'in' | 'out'; answered: boolean; disposition: string | null }>(sql`
      SELECT COALESCE(k.ringing_at, k.created_at) AS at, k.direction, k.answered_at IS NOT NULL AS answered, k.disposition_code AS disposition
      FROM calls k WHERE k.related_type = 'contact' AND k.related_id = ${e.contact_id} ORDER BY k.created_at DESC LIMIT 5`)).rows;
    const labels = await dispositionLabels(tx);
    return {
      id: e.id, campaign: { id: e.campaign_id, name: x?.campaign ?? '' }, contact: { id: e.contact_id, name: x?.name ?? '' }, phone: e.phone, segment: e.segment, status: e.status,
      attempts: e.attempts, lastOutcome: e.last_outcome, reservedUntil: iso(e.reserved_until), callId: e.call_id, openTasks: x?.open ?? 0,
      lastCalls: last.map((k) => ({ at: new Date(k.at).toISOString(), direction: k.direction, answered: k.answered, disposition: k.disposition, dispositionLabel: k.disposition && (labels.get(k.disposition) ?? k.disposition) })),
    };
  }

  private static readonly ENTRY_COLS = sql`id, campaign_id, contact_id, phone, segment, status, attempts, reserved_by, reserved_until, call_id, last_outcome`;

  /** The next due contact, held for `agent` (one at a time per agent and campaign). */
  private async claim(tx: Db, campaignId: string, agent: string, hold: SQL): Promise<Entry | null> {
    const [held] = (await tx.execute<Entry>(sql`SELECT ${DialerCampaignsService.ENTRY_COLS} FROM dialer_entries WHERE campaign_id = ${campaignId} AND reserved_by = ${agent} AND status = 'reserved'`)).rows;
    if (held) return held;
    const [e] = (await tx.execute<Entry>(sql`
      UPDATE dialer_entries SET status = 'reserved', reserved_by = ${agent}, reserved_until = ${hold}
      WHERE id = (SELECT id FROM dialer_entries WHERE campaign_id = ${campaignId} AND status = 'pending' AND next_at <= now() ORDER BY next_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING ${DialerCampaignsService.ENTRY_COLS}`)).rows;
    return e ?? null;
  }

  async next(t: TenantRequestContext, campaignId: string) {
    this.assertAgent(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const c = await this.agentCampaign(tx, t, campaignId);
      if (c.status !== 'running') throw new ProblemError('CAMPAIGN_NOT_RUNNING');
      if (c.mode !== 'preview') throw new ProblemError('CAMPAIGN_STATE', 'a progressive campaign calls on its own');
      const e = await this.claim(tx, c.id, t.principal.userId, sql`now() + ${RESERVATION}::interval`);
      return { entry: e ? await this.entryView(tx, e) : null };
    });
  }

  private async reservedEntry(tx: Db, t: TenantRequestContext, entryId: string): Promise<{ e: Entry; c: Campaign }> {
    const [e] = (await tx.execute<Entry>(sql`SELECT ${DialerCampaignsService.ENTRY_COLS} FROM dialer_entries WHERE id = ${entryId} FOR UPDATE`)).rows;
    if (!e) throw new ProblemError('NOT_FOUND');
    const c = await this.agentCampaign(tx, t, e.campaign_id);
    if (e.status !== 'reserved' || e.reserved_by !== t.principal.userId) throw new ProblemError('ENTRY_NOT_RESERVED');
    return { e, c };
  }

  async skip(t: TenantRequestContext, entryId: string) {
    this.assertAgent(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const { e } = await this.reservedEntry(tx, t, entryId);
      await tx.execute(sql`UPDATE dialer_entries SET status = 'skipped', skip_reason = 'agent', reserved_by = NULL, reserved_until = NULL, done_by = ${t.principal.userId} WHERE id = ${e.id}`);
      await audit(tx, t.tenant.id, { action: 'dialer.entry_skipped', actorId: t.principal.userId, targetType: 'contact', targetId: e.contact_id, details: { campaignId: e.campaign_id, reason: 'agent' } });
      const [after] = (await tx.execute<Entry>(sql`SELECT ${DialerCampaignsService.ENTRY_COLS} FROM dialer_entries WHERE id = ${e.id}`)).rows;
      return this.entryView(tx, after ?? e);
    });
  }

  async dial(t: TenantRequestContext, entryId: string) {
    this.assertAgent(t);
    const { e, c } = await this.db.withTenant(dbCtx(t), (tx) => this.reservedEntry(tx, t, entryId));
    if (c.status !== 'running') throw new ProblemError('CAMPAIGN_NOT_RUNNING');
    const r = await this.place(dbCtx(t), t.tenant.timezone, c, e, t.principal.userId);
    if (r.refused) throw new ProblemError(r.refused.code, undefined, { reason: r.refused.reason });
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [after] = (await tx.execute<Entry>(sql`SELECT ${DialerCampaignsService.ENTRY_COLS} FROM dialer_entries WHERE id = ${e.id}`)).rows;
      return this.entryView(tx, after ?? e);
    });
  }

  // ------------------------------------------------------------------ placing a call (both modes)
  /** Checks, then calls `e` for `agent` (AC-G8-3): do-not-call and withdrawn consent leave the contact out for good;
   *  outside calling hours it waits. Nothing that fails a check reaches the PBX. */
  private async place(ctx: { tenantId: string; userId: string | null; segments: readonly ('b2b' | 'b2c')[] }, timezone: string, c: Campaign, e: Entry, agent: string)
    : Promise<{ refused: { code: 'DNC_LISTED' | 'CONSENT_REQUIRED' | 'OUTSIDE_CALLING_HOURS' | 'NO_EXTENSION' | 'ENTRY_NOT_RESERVED'; reason: string } | null }> {
    const prep = await this.db.withTenant(ctx, async (tx) => {
      // The row stays locked until the call is marked out: a second click or tick for the same contact waits here and
      // then finds it no longer held, so it never reaches the PBX twice.
      const [held] = (await tx.execute<{ ok: boolean }>(sql`
        SELECT status = 'reserved' AND reserved_by = ${agent} AS ok FROM dialer_entries WHERE id = ${e.id} FOR UPDATE`)).rows;
      if (!held?.ok) return { refused: { code: 'ENTRY_NOT_RESERVED' as const, reason: 'not_reserved' } };
      const skip = async (reason: 'dnc' | 'no_consent') => {
        await tx.execute(sql`UPDATE dialer_entries SET status = 'skipped', skip_reason = ${reason}, reserved_by = NULL, reserved_until = NULL WHERE id = ${e.id}`);
        await audit(tx, c.tenant_id, { action: 'dialer.entry_skipped', actorType: agent === ctx.userId ? 'user' : 'system', actorId: ctx.userId, targetType: 'contact', targetId: e.contact_id, details: { campaignId: c.id, reason } });
      };
      if (((await tx.execute(sql`SELECT 1 FROM dnc_numbers WHERE e164 = ${e.phone}`)).rowCount ?? 0) > 0) {
        await skip('dnc');
        return { refused: { code: 'DNC_LISTED' as const, reason: 'dnc' } };
      }
      if (e.segment === 'b2c') {
        const r = await reachability(tx, c.tenant_id, e.contact_id, 'phone');
        if (!r.allowed) {
          await skip('no_consent');
          return { refused: { code: 'CONSENT_REQUIRED' as const, reason: r.reason ?? 'no_consent' } };
        }
      }
      if (!(await withinCallingHours(tx, timezone))) {
        // Not now: the contact waits for the calling hours (the reservation ends).
        await tx.execute(sql`UPDATE dialer_entries SET status = 'pending', reserved_by = NULL, reserved_until = NULL WHERE id = ${e.id}`);
        return { refused: { code: 'OUTSIDE_CALLING_HOURS' as const, reason: 'calling_hours' } };
      }
      const [ext] = (await tx.execute<ProviderRow & { extension: string; did: string | null }>(sql`
        SELECT p.*, a.extension, (SELECT n.e164 FROM telephony_numbers n WHERE n.provider_id = p.id ORDER BY n.created_at LIMIT 1) AS did
        FROM agent_extensions a JOIN telephony_providers p ON p.id = a.provider_id WHERE a.user_id = ${agent} AND p.status = 'active' ORDER BY p.created_at LIMIT 1`)).rows;
      if (!ext?.did) {
        await tx.execute(sql`UPDATE dialer_entries SET status = 'pending', reserved_by = NULL, reserved_until = NULL WHERE id = ${e.id}`);
        return { refused: { code: 'NO_EXTENSION' as const, reason: 'no_extension' } };
      }
      const [ref] = (await tx.execute<{ id: string }>(sql`SELECT uuidv7() AS id`)).rows;
      // Taken before the call goes out: a second tick or click cannot call the same contact twice.
      await tx.execute(sql`UPDATE dialer_entries SET status = 'calling', attempts = attempts + 1, call_id = ${ref?.id ?? null}, reserved_by = ${agent}, reserved_until = NULL WHERE id = ${e.id}`);
      return { refused: null, ext, ref: ref?.id ?? '', adapter: await this.telephony.adapter(tx, ext) };
    });
    if (prep.refused) return { refused: prep.refused };
    const { ext, ref, adapter } = prep;
    const r = await adapter.originate({ fromExtension: ext.extension, callerId: ext.did ?? '', to: e.phone, reference: ref });
    await this.db.withTenant(ctx, async (tx) => {
      if (!r.ok || !r.providerCallId) {
        // The PBX refused the command: a failed attempt, tried again by the rule.
        await this.settle(tx, c, { ...e, attempts: e.attempts + 1 }, 'failed');
        return;
      }
      await tx.execute(sql`
        INSERT INTO calls (id, tenant_id, provider_id, provider_call_id, direction, from_e164, to_e164, status, ringing_at, agent_extension, agent_user_id, related_type, related_id, customer_segment, source, dialer_entry_id)
        VALUES (${ref}, ${c.tenant_id}, ${ext.id}, ${r.providerCallId}, 'out', ${ext.did}, ${e.phone}, 'ringing', now(), ${ext.extension}, ${agent}, 'contact', ${e.contact_id}, ${e.segment}::segment, 'dialer', ${e.id})
        ON CONFLICT (tenant_id, provider_id, provider_call_id) DO UPDATE SET related_type = EXCLUDED.related_type, related_id = EXCLUDED.related_id, agent_user_id = EXCLUDED.agent_user_id,
          source = 'dialer', dialer_entry_id = EXCLUDED.dialer_entry_id`);
      const [stored] = (await tx.execute<{ id: string }>(sql`SELECT id FROM calls WHERE provider_id = ${ext.id} AND provider_call_id = ${r.providerCallId}`)).rows;
      await tx.execute(sql`UPDATE dialer_entries SET call_id = ${stored?.id ?? ref} WHERE id = ${e.id}`);
      await audit(tx, c.tenant_id, { action: 'dialer.call_placed', actorType: agent === ctx.userId ? 'user' : 'system', actorId: agent, targetType: 'contact', targetId: e.contact_id, details: { campaignId: c.id, callId: stored?.id ?? ref } });
    });
    if (!r.ok) this.log.warn(`campaign ${c.id}: the PBX refused a call (${r.code})`);
    return { refused: null };
  }

  /** The result of an attempt: answered is done; otherwise again after the rule's minutes, or failed at the limit. */
  private async settle(tx: Db, c: Campaign, e: Entry, outcome: Outcome): Promise<void> {
    if (outcome === 'answered') {
      await tx.execute(sql`UPDATE dialer_entries SET status = 'done', last_outcome = 'answered', done_by = reserved_by, reserved_by = NULL WHERE id = ${e.id}`);
    } else {
      const minutes = outcome === 'busy' ? c.retry.busy : outcome === 'failed' ? c.retry.failed : c.retry.noAnswer;
      const last = e.attempts >= c.max_attempts;
      await tx.execute(sql`UPDATE dialer_entries SET status = ${last ? 'failed' : 'pending'}, last_outcome = ${outcome}, reserved_by = NULL, reserved_until = NULL,
        next_at = now() + make_interval(mins => ${minutes}) WHERE id = ${e.id}`);
    }
    await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, segment, actor, payload, correlation_id)
      VALUES (${c.tenant_id}, 'dialer.attempt.completed', 'contact', ${e.contact_id}, ${e.segment}::segment, ${JSON.stringify({ type: 'system', id: null })}::jsonb,
        ${JSON.stringify({ campaignId: c.id, callId: e.call_id, outcome, attempt: e.attempts })}::jsonb, gen_random_uuid())`);
  }

  // ------------------------------------------------------------------ the pacing job (every minute)
  /** Campaigns with something to record, and running ones (see app.running_dialer_campaigns). */
  async tick(): Promise<{ settled: number; placed: number }> {
    const running = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; campaign_id: string }>(sql`SELECT tenant_id, campaign_id FROM app.running_dialer_campaigns()`)).rows);
    const out = { settled: 0, placed: 0 };
    for (const r of running) {
      try {
        const n = await this.tickCampaign(r.tenant_id, r.campaign_id);
        out.settled += n.settled;
        out.placed += n.placed;
      } catch (e) {
        this.log.warn(`campaign ${r.campaign_id} not paced: ${(e as Error).message}`);
      }
    }
    return out;
  }

  /** One campaign: record ended (or stalled) calls, free lapsed reservations, and, for a running progressive campaign
   *  of a tenant whose dialer is on, call for ready agents; finish when nothing is left. */
  async tickCampaign(tenantId: string, campaignId: string): Promise<{ settled: number; placed: number }> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const { c, tz, settled, dialing } = await this.db.withTenant(ctx, async (tx) => {
      const [c] = await this.rows(tx, sql`c.id = ${campaignId}`);
      const [tenant] = (await tx.execute<{ timezone: string; on: boolean }>(sql`
        SELECT timezone, (SELECT count(*) FROM tenant_modules m WHERE m.enabled AND m.module_id IN ('dialer', 'call_center')) = 2 AS on FROM tenants`)).rows;
      if (!c || !tenant) return { c: null, tz: 'UTC', settled: 0, dialing: false };
      // Ended calls; calls the PBX never reported again (no row, or ringing past LOST_CALL) fail; an answered call whose
      // end never came counts as answered after STALE_TALK.
      const ended = (await tx.execute<Entry & { answered: boolean; cause: string | null; stalled: boolean }>(sql`
        SELECT e.id, e.campaign_id, e.contact_id, e.phone, e.segment, e.status, e.attempts, e.reserved_by, e.reserved_until, e.call_id, e.last_outcome,
          k.answered_at IS NOT NULL AS answered, k.cause, k.status IS DISTINCT FROM 'ended' AS stalled
        FROM dialer_entries e LEFT JOIN calls k ON k.id = e.call_id
        WHERE e.campaign_id = ${c.id} AND e.status = 'calling' AND (
          k.status = 'ended'
          OR (k.id IS NULL AND e.updated_at < now() - ${LOST_CALL}::interval)
          OR (k.answered_at IS NULL AND COALESCE(k.ringing_at, k.created_at) < now() - ${LOST_CALL}::interval)
          OR (k.answered_at IS NOT NULL AND k.updated_at < now() - ${STALE_TALK}::interval))
        FOR UPDATE OF e SKIP LOCKED`)).rows;
      for (const x of ended) {
        const outcome: Outcome = x.answered ? 'answered' : x.stalled ? 'failed' : x.cause === 'busy' ? 'busy' : x.cause === 'failed' ? 'failed' : x.cause === 'canceled' ? 'canceled' : 'no_answer';
        await this.settle(tx, c, x, outcome);
      }
      await tx.execute(sql`UPDATE dialer_entries SET status = 'pending', reserved_by = NULL, reserved_until = NULL WHERE campaign_id = ${c.id} AND status = 'reserved' AND reserved_until < now()`);
      return { c, tz: tenant.timezone, settled: ended.length, dialing: c.status === 'running' && tenant.on };
    });
    if (!c) return { settled, placed: 0 };
    let placed = 0;
    // New calls only for a running campaign while the dialer and the call center are on; results above are recorded
    // whatever the campaign's state.
    if (dialing && c.mode === 'progressive') {
      // Ready agents with no live call and nothing out from this campaign: one call each.
      const free = await this.db.withTenant(ctx, async (tx) => (await tx.execute<{ user_id: string }>(sql`
        SELECT s.user_id FROM agent_states s JOIN memberships m ON m.user_id = s.user_id AND m.status = 'active'
        WHERE s.user_id = ANY(${uuidArray(c.agent_ids)}) AND s.state = 'ready'
          AND NOT EXISTS (SELECT 1 FROM calls k WHERE k.agent_user_id = s.user_id AND k.status <> 'ended' AND k.created_at > now() - interval '12 hours')
          AND NOT EXISTS (SELECT 1 FROM dialer_entries e WHERE e.campaign_id = ${c.id} AND e.reserved_by = s.user_id AND e.status IN ('reserved', 'calling'))
        ORDER BY s.since`)).rows.map((r) => r.user_id));
      if (free.length && (await this.db.withTenant(ctx, (tx) => withinCallingHours(tx, tz)))) {
        for (const agent of free) {
          // Contacts left out by a check do not cost the agent their turn: the next one is tried.
          for (let tries = 0; tries < 5; tries += 1) {
            const e = await this.db.withTenant(ctx, (tx) => this.claim(tx, c.id, agent, sql`now() + interval '1 minute'`));
            if (!e) break;
            const r = await this.place(ctx, tz, c, e, agent);
            if (!r.refused) { placed += 1; break; }
            if (r.refused.code === 'OUTSIDE_CALLING_HOURS' || r.refused.code === 'NO_EXTENSION') break;
          }
        }
      }
    }
    await this.db.withTenant(ctx, async (tx) => {
      const [left] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM dialer_entries WHERE campaign_id = ${c.id} AND status IN ('pending', 'reserved', 'calling')`)).rows;
      const [any] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM dialer_entries WHERE campaign_id = ${c.id}`)).rows;
      if ((left?.n ?? 0) === 0 && (any?.n ?? 0) > 0) {
        const r = await tx.execute(sql`UPDATE dialer_campaigns SET status = 'finished', finished_at = now(), version = version + 1 WHERE id = ${c.id} AND status = 'running'`);
        if ((r.rowCount ?? 0) > 0) await this.finishedEvent(tx, tenantId, c.id, null);
      }
    });
    return { settled, placed };
  }

}
