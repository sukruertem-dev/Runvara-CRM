import { Inject, Injectable, Logger } from '@nestjs/common';
import { recordScope } from '@flexa/authz';
import type { CallLink, CallListQuery, ClickToCall, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { deriveCall, ipAllowed, TelephonyEvent, verifySignature, type AgentStateEvent, type ParsedWebhook, type RecordingReady } from '@flexa/telephony';
import type { ApiEnv } from '@flexa/config';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { KeyedLimiter } from '../../common/keyed-limiter';
import { ProblemError } from '../../common/problem';
import { recordPredicate, uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB, ENV } from '../../infra/tokens';
import { CRM, readCrmRow } from '../crm/crm-objects';
import { reachability } from '../customers/customers.service';
import { canReadRecord } from '../records/mentions';
import { currentState, followCall, moveAgent } from './agent-state';
import { RecordingsService } from './recordings.service';
import { settingValue } from './settings';
import { TelephonyService, type ProviderRow } from './telephony.service';

// P10a (docs/p10-plan.md §3–6): calls. Provider callbacks come in signed; the tenant is the provider's, an inbound
// call's DID must belong to it (B1), a tenant in the body counts for nothing. Each event is stored once; the call is
// derived again from all its events, so duplicates and out-of-order delivery leave it right (AC-G7-2). The screen pop
// is asked by the agent with their own rights (CC-05); click-to-call passes the do-not-call list, consent and calling
// hours first (CC-06).

export type RecordType = 'contact' | 'account' | 'lead';
export type CallRow = {
  id: string; provider_id: string; provider_call_id: string; direction: 'in' | 'out'; from_e164: string; to_e164: string; status: 'ringing' | 'answered' | 'held' | 'ended';
  cause: 'completed' | 'busy' | 'no_answer' | 'failed' | 'canceled' | null; ringing_at: string | null; answered_at: string | null; ended_at: string | null; held_sec: number;
  duration_sec: number | null; talk_sec: number | null; agent_user_id: string | null; agent_name: string | null; queue_id: string | null; queue_name: string | null;
  related_type: RecordType | null; related_id: string | null; source: 'webhook' | 'click_to_call' | 'manual' | 'reconciliation'; logged_at: string | null;
  disposition_code: string | null; wrap_note: unknown; wrap_note_html: string | null; wrapped_at: string | null; wrapped_by: string | null; wrapped_by_name: string | null;
  recording_paused: boolean;
};
export const SYSTEM_SEGMENTS = ['b2b', 'b2c'] as const;
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
/** Is it within the workspace's outbound calling hours now (call_center.calling_hours, in its time zone)? */
export async function withinCallingHours(tx: Db, timezone: string): Promise<boolean> {
  const h = await settingValue(tx, 'call_center.calling_hours') as { days: number[]; from: string; to: string };
  const [now] = (await tx.execute<{ dow: number; hm: string }>(sql`
    SELECT extract(isodow FROM now() AT TIME ZONE ${timezone})::int AS dow, to_char(now() AT TIME ZONE ${timezone}, 'HH24:MI') AS hm`)).rows;
  return !!now && h.days.includes(now.dow) && now.hm >= h.from && now.hm < h.to;
}

export const customerNumber = (c: { direction: 'in' | 'out'; from_e164: string; to_e164: string }): string => (c.direction === 'in' ? c.from_e164 : c.to_e164);

/** A hold with no resume after it (in time order). */
function holdOpen(events: readonly TelephonyEvent[]): boolean {
  let open = false;
  for (const e of [...events].sort((a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime())) {
    if (e.type === 'call.held') open = true;
    if (e.type === 'call.resumed') open = false;
  }
  return open;
}

/** Names of records of a type, for the matches and the call view. */
const NAME: Record<RecordType, SQL> = {
  contact: sql`t.full_name`,
  account: sql`t.name`,
  lead: sql`btrim(coalesce(t.first_name, '') || ' ' || coalesce(t.last_name, '') || CASE WHEN t.company IS NOT NULL THEN ' (' || t.company || ')' ELSE '' END)`,
};

@Injectable()
export class CallsService {
  private readonly log = new Logger('calls');

  private readonly perTenant: KeyedLimiter;
  /** Recording transfers of one tenant (provider download, storage upload): their own bound, outside the event slots. */
  private readonly transfers: KeyedLimiter;

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly telephony: TelephonyService,
    private readonly recordings: RecordingsService,
    @Inject(ENV) env: ApiEnv,
  ) {
    this.perTenant = new KeyedLimiter(env.TELEPHONY_TENANT_CONCURRENCY);
    this.transfers = new KeyedLimiter(env.TELEPHONY_TENANT_CONCURRENCY);
  }

  // ------------------------------------------------------------------ ingest
  /** A provider callback: answers the HTTP status. Nothing about another tenant is revealed by any answer. */
  async ingest(providerId: string, rawBody: string | undefined, signature: string | undefined, ip: string): Promise<{ status: 202 }> {
    const [route] = await this.db.withAnonymous(async (tx) => (await tx.execute<{ provider_tenant: string | null; provider_status: string | null }>(sql`
      SELECT provider_tenant, provider_status FROM app.telephony_route(${providerId}, '')`)).rows);
    const tenantId = route?.provider_tenant ?? null;
    if (!tenantId) {
      await this.unrouted(null, 'unknown_provider', null, rawBody);
      throw new ProblemError('NOT_FOUND');
    }
    // One tenant's burst holds a bounded share of the connection pool; another tenant's callbacks are not queued behind it.
    const recordings = await this.perTenant.run(tenantId, () => this.ingestFor(tenantId, providerId, rawBody, signature, ip));
    // A slow recording transfer must not keep the tenant's live call events (ringing, hangup, agent state) waiting.
    if (recordings.length) await this.transfers.run(tenantId, () => this.fetchRecordings(tenantId, recordings));
    return { status: 202 };
  }

  /** Verifies and stores a callback; answers the recordings it announced, still to be fetched. */
  private async ingestFor(tenantId: string, providerId: string, rawBody: string | undefined, signature: string | undefined, ip: string): Promise<string[]> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const { provider, secrets, moduleOn } = await this.db.withTenant(ctx, async (tx) => {
      const p = await this.telephony.providerRow(tx, providerId);
      const on = (await tx.execute(sql`SELECT 1 FROM tenant_modules WHERE module_id = 'call_center' AND enabled`)).rowCount ?? 0;
      return { provider: p, secrets: await this.telephony.secrets(tx, p), moduleOn: on > 0 };
    });
    if (!ipAllowed(ip, provider.ip_allowlist)) throw new ProblemError('FORBIDDEN', 'address not allowed');
    const check = verifySignature(secrets, signature, rawBody ?? '');
    if (!check.ok) throw new ProblemError('SIGNATURE_INVALID', check.reason);
    if (!moduleOn) throw new ProblemError('MODULE_DISABLED');
    if (provider.status !== 'active') {
      await this.unrouted(providerId, 'provider_disabled', null, rawBody);
      return [];
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody ?? '');
    } catch {
      throw new ProblemError('VALIDATION_FAILED', 'body is not JSON');
    }
    const adapter = await this.db.withTenant(ctx, (tx) => this.telephony.adapter(tx, provider));
    let parsed: ParsedWebhook;
    try {
      parsed = adapter.parseWebhook(body, new Date());
    } catch (e) {
      throw new ProblemError('VALIDATION_FAILED', (e as Error).message.slice(0, 500));
    }
    return (await this.ingestEvents(tenantId, providerId, parsed)).recordings;
  }

  /** Normalized events of a provider whose tenant is known (webhook, ARI gateway, Data Service ingestion): an inbound
   *  call counts only through one of the tenant's DIDs (B1). Answers what became of the call events. */
  async ingestParsed(tenantId: string, providerId: string, parsed: ParsedWebhook): Promise<{ accepted: number; duplicates: number; unrouted: number }> {
    const { recordings, ...out } = await this.ingestEvents(tenantId, providerId, parsed);
    await this.fetchRecordings(tenantId, recordings);
    return out;
  }

  private async fetchRecordings(tenantId: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) await this.recordings.fetchSafely(tenantId, id);
  }

  /** Stores the events of a callback and the recordings it announces (as pending): no provider or storage transfer. */
  private async ingestEvents(tenantId: string, providerId: string, parsed: ParsedWebhook): Promise<{ accepted: number; duplicates: number; unrouted: number; recordings: string[] }> {
    const out = { accepted: 0, duplicates: 0, unrouted: 0, recordings: [] as string[] };
    for (const e of parsed.calls) {
      // An inbound call is routed by its DID, which must be one of this provider's tenant's numbers.
      if (e.direction === 'in') {
        const [r] = await this.db.withAnonymous(async (tx) => (await tx.execute<{ did_tenant: string | null }>(sql`SELECT did_tenant FROM app.telephony_route(${providerId}, ${e.to})`)).rows);
        if (r?.did_tenant !== tenantId) {
          await this.unrouted(providerId, r?.did_tenant ? 'did_of_other_tenant' : 'unknown_did', e.to, JSON.stringify(e));
          out.unrouted += 1;
          continue;
        }
      }
      if (await this.storeEvent(tenantId, providerId, e)) out.accepted += 1;
      else out.duplicates += 1;
    }
    for (const r of parsed.recordings) {
      const id = await this.recordingReady(tenantId, providerId, r);
      if (id !== null) out.recordings.push(id);
    }
    for (const a of parsed.agents) await this.agentReported(tenantId, providerId, a);
    // At most every 5 s: every callback writing the provider's row made a burst wait on that row's lock.
    await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, (tx) => tx.execute(sql`
      UPDATE telephony_providers SET last_event_at = now()
      WHERE id = ${providerId} AND (last_event_at IS NULL OR last_event_at < now() - interval '5 seconds')`));
    return out;
  }

  /** Stores one normalized event (once per provider event id) and applies it. Answers whether it was new. Used by
   *  the webhook and by reconciliation (events made from a CDR). */
  async storeEvent(tenantId: string, providerId: string, e: TelephonyEvent): Promise<boolean> {
    const stored = await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => (await tx.execute<{ id: string }>(sql`
      INSERT INTO call_events (tenant_id, provider_id, provider_event_id, provider_call_id, type, occurred_at, event)
      VALUES (${tenantId}, ${providerId}, ${e.providerEventId}, ${e.providerCallId}, ${e.type}, ${e.occurredAt}::timestamptz, ${JSON.stringify(e)}::jsonb)
      ON CONFLICT (tenant_id, provider_id, provider_event_id) DO NOTHING RETURNING id`)).rows[0]);
    // A resend: already stored, already applied (or waiting for the retry job).
    if (!stored) return false;
    await this.applySafely(tenantId, stored.id);
    return true;
  }

  /** Several events of one call at once (reconciliation): all are stored before any is applied, so the call is
   *  derived from the whole account and a past call does not move its agent through on-call again. */
  async storeEvents(tenantId: string, providerId: string, events: readonly TelephonyEvent[]): Promise<number> {
    const ids: string[] = [];
    await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
      for (const e of events) {
        const [row] = (await tx.execute<{ id: string }>(sql`
          INSERT INTO call_events (tenant_id, provider_id, provider_event_id, provider_call_id, type, occurred_at, event)
          VALUES (${tenantId}, ${providerId}, ${e.providerEventId}, ${e.providerCallId}, ${e.type}, ${e.occurredAt}::timestamptz, ${JSON.stringify(e)}::jsonb)
          ON CONFLICT (tenant_id, provider_id, provider_event_id) DO NOTHING RETURNING id`)).rows;
        if (row) ids.push(row.id);
      }
    });
    for (const id of ids) await this.applySafely(tenantId, id);
    return ids.length;
  }

  /** A finished recording of one of the tenant's calls: kept as pending (fetched and stored encrypted by the caller).
   *  Answers the new row, or null for a resend. */
  private async recordingReady(tenantId: string, providerId: string, r: RecordingReady): Promise<string | null> {
    // Kept even when its call is not known yet (the callback came first, or the call's events failed): the call is
    // resolved when the recording is fetched, by the sweep if not now.
    const id = await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
      const [call] = (await tx.execute<{ id: string }>(sql`SELECT id FROM calls WHERE provider_id = ${providerId} AND provider_call_id = ${r.providerCallId}`)).rows;
      return (await tx.execute<{ id: string }>(sql`
        INSERT INTO call_recordings (tenant_id, call_id, provider_id, provider_call_id, recording_ref, duration_sec)
        VALUES (${tenantId}, ${call?.id ?? null}, ${providerId}, ${r.providerCallId}, ${r.recordingRef}, ${r.durationSec})
        ON CONFLICT (tenant_id, provider_id, recording_ref) DO NOTHING RETURNING id`)).rows[0]?.id ?? null;
    });
    return id;
  }

  /** The PBX's side of an agent's state (two-way sync, CC-10). Unknown extensions are ignored. */
  private async agentReported(tenantId: string, providerId: string, a: AgentStateEvent): Promise<void> {
    await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
      const [ext] = (await tx.execute<{ user_id: string }>(sql`SELECT user_id FROM agent_extensions WHERE provider_id = ${providerId} AND extension = ${a.agentExtension}`)).rows;
      if (!ext) return;
      if (a.state === 'on_call') {
        // Busy on the PBX: the call events already put the agent on that call (and later into wrap-up); a busy report
        // must not drop the call it is about. Without a known call, the agent's live call (if any) is taken.
        const cur = await currentState(tx, ext.user_id);
        if (cur.state === 'on_call' || cur.state === 'wrap_up') return;
        const [live] = (await tx.execute<{ id: string }>(sql`
          SELECT id FROM calls WHERE agent_user_id = ${ext.user_id} AND status IN ('answered', 'held') ORDER BY id DESC LIMIT 1`)).rows;
        await moveAgent(tx, tenantId, ext.user_id, { state: 'on_call', callId: live?.id ?? null, source: 'provider' });
        return;
      }
      await moveAgent(tx, tenantId, ext.user_id, { state: a.state, reason: a.state === 'break' ? (a.reason ?? 'PBX') : null, source: 'provider' });
    });
  }

  private async unrouted(providerId: string | null, reason: string, to: string | null, raw: string | undefined): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(raw ?? 'null');
    } catch {
      payload = { unparsable: true };
    }
    await this.db.withAnonymous((tx) => tx.execute(sql`INSERT INTO telephony_unrouted_events (provider_id, reason, to_e164, payload) VALUES (${providerId}, ${reason}, ${to}, ${JSON.stringify(payload)}::jsonb)`));
  }

  async applySafely(tenantId: string, eventId: string): Promise<void> {
    try {
      await this.apply(tenantId, eventId);
    } catch (e) {
      const message = (e as Error).message.slice(0, 1000);
      this.log.warn(`call event ${eventId}: ${message}`);
      await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, (tx) => tx.execute(sql`UPDATE call_events SET error = ${message}, attempts = attempts + 1 WHERE id = ${eventId}`));
    }
  }

  /** Every 5 minutes: events whose processing failed are applied again; calls ended over 5 minutes ago and still not
   *  on the timeline (an event never came) are logged with what is known. */
  async retryPending(limit = 500): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.unprocessed_call_events(${limit})`)).rows);
    for (const d of due) await this.applySafely(d.tenant_id, d.id);
    const overdue = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.unlogged_calls(${limit})`)).rows);
    for (const c of overdue) {
      await this.db.withTenant({ tenantId: c.tenant_id, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
        const [row] = (await tx.execute<{ provider_id: string; provider_call_id: string; agent_user_id: string | null; related_type: RecordType | null; related_id: string | null; customer_segment: 'b2b' | 'b2c' | null; direction: 'in' | 'out' }>(sql`
          SELECT provider_id, provider_call_id, agent_user_id, related_type, related_id, customer_segment, direction FROM calls WHERE id = ${c.id} AND logged_at IS NULL FOR UPDATE`)).rows;
        if (!row) return;
        const all = (await tx.execute<{ event: TelephonyEvent }>(sql`SELECT event FROM call_events WHERE provider_id = ${row.provider_id} AND provider_call_id = ${row.provider_call_id}`)).rows.map((r) => TelephonyEvent.parse(r.event));
        const related = row.related_type && row.related_id ? { type: row.related_type, id: row.related_id } : null;
        await this.logActivity(tx, c.tenant_id, c.id, related, row.agent_user_id, deriveCall(all), row.direction, row.customer_segment);
      });
    }
    return due.length + overdue.length;
  }

  /** The call of the event, derived from all its events; side effects (screen pop, activity) once each. */
  private async apply(tenantId: string, eventId: string): Promise<void> {
    await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
      const [ev] = (await tx.execute<{ provider_id: string; provider_call_id: string; event: TelephonyEvent }>(sql`
        SELECT provider_id, provider_call_id, event FROM call_events WHERE id = ${eventId}`)).rows;
      if (!ev) return;
      const first = TelephonyEvent.parse(ev.event);
      // One writer per call: the row is created if new, then locked.
      await tx.execute(sql`
        INSERT INTO calls (tenant_id, provider_id, provider_call_id, direction, from_e164, to_e164, status, source)
        VALUES (${tenantId}, ${ev.provider_id}, ${ev.provider_call_id}, ${first.direction}, ${first.from}, ${first.to}, 'ringing', 'webhook')
        ON CONFLICT (tenant_id, provider_id, provider_call_id) DO NOTHING`);
      const [call] = (await tx.execute<{ id: string; status: string; agent_user_id: string | null; related_type: RecordType | null; related_id: string | null; logged_at: string | null }>(sql`
        SELECT id, status, agent_user_id, related_type, related_id, logged_at FROM calls WHERE provider_id = ${ev.provider_id} AND provider_call_id = ${ev.provider_call_id} FOR UPDATE`)).rows;
      if (!call) return;
      const all = (await tx.execute<{ event: TelephonyEvent }>(sql`
        SELECT event FROM call_events WHERE provider_id = ${ev.provider_id} AND provider_call_id = ${ev.provider_call_id}`)).rows.map((r) => TelephonyEvent.parse(r.event));
      const d = deriveCall(all);
      const agent = d.agentExtension ? (await tx.execute<{ user_id: string }>(sql`
        SELECT user_id FROM agent_extensions WHERE provider_id = ${ev.provider_id} AND extension = ${d.agentExtension}`)).rows[0]?.user_id ?? null : null;
      const queue = d.queueRef ? (await tx.execute<{ id: string }>(sql`
        SELECT id FROM telephony_queues WHERE provider_id = ${ev.provider_id} AND queue_ref = ${d.queueRef}`)).rows[0]?.id ?? null : null;
      // The customer: kept if already linked; otherwise the one record holding the number (several: left to the agent).
      let related = call.related_type && call.related_id ? { type: call.related_type, id: call.related_id } : null;
      if (!related) {
        const hits = await this.numberHolders(tx, customerNumber({ direction: first.direction, from_e164: first.from, to_e164: first.to }), null);
        if (hits.length === 1 && hits[0]) related = { type: hits[0].type, id: hits[0].id };
      }
      const segment = related ? await this.segmentOf(tx, related) : null;
      await tx.execute(sql`UPDATE calls SET status = ${d.status}, cause = ${d.cause}, ringing_at = ${d.ringingAt}::timestamptz, answered_at = ${d.answeredAt}::timestamptz,
        ended_at = ${d.endedAt}::timestamptz, held_sec = ${d.heldSec}, duration_sec = ${d.durationSec}, talk_sec = ${d.talkSec}, clock_skew_sec = ${d.clockSkewSec},
        agent_extension = ${d.agentExtension}, agent_user_id = ${agent ?? call.agent_user_id}, queue_id = COALESCE(${queue}::uuid, queue_id),
        related_type = ${related?.type ?? null}, related_id = ${related?.id ?? null}, customer_segment = ${segment}::segment, version = version + 1 WHERE id = ${call.id}`);
      await tx.execute(sql`UPDATE call_events SET call_id = ${call.id}, processed_at = now(), error = NULL WHERE provider_id = ${ev.provider_id} AND provider_call_id = ${ev.provider_call_id} AND processed_at IS NULL`);
      const owner = agent ?? call.agent_user_id;
      if (owner) await followCall(tx, tenantId, owner, call.id, d.status);
      const emit = (type: string) => tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, segment, actor, payload, correlation_id)
        VALUES (${tenantId}, ${type}, 'call', ${call.id}, ${segment}::segment, ${JSON.stringify({ type: 'system', id: null })}::jsonb,
          ${JSON.stringify({ callId: call.id, userIds: owner ? [owner] : [] })}::jsonb, gen_random_uuid())`);
      if (call.status !== d.status || call.agent_user_id !== owner) {
        if (d.status === 'ringing') await emit('call.ringing');
        else if (d.status === 'answered' && call.status === 'ringing') await emit('call.answered');
        else if (d.status === 'ended') await emit('call.ended');
      }
      // The finished call goes on the customer's timeline once (CC-08), when its events look complete: an answered call
      // with its answer and no hold left open. Out of order, the end may come first; the sweep logs what stays incomplete.
      const complete = d.cause !== 'completed' || (d.answeredAt !== null && !holdOpen(all));
      if (d.status === 'ended' && !call.logged_at && complete) await this.logActivity(tx, tenantId, call.id, related, owner, d, first.direction, segment);
    });
  }

  async logActivity(tx: Db, tenantId: string, callId: string, related: { type: RecordType; id: string } | null, owner: string | null, d: ReturnType<typeof deriveCall>, direction: 'in' | 'out', segment: 'b2b' | 'b2c' | null): Promise<void> {
    await tx.execute(sql`UPDATE calls SET logged_at = now() WHERE id = ${callId}`);
    if (!related) return;
    // Written like any timeline entry (same table and event), with the agent as actor; an unanswered queue call has none.
    const data = { callId, direction, cause: d.cause, durationSec: d.durationSec, talkSec: d.talkSec, heldSec: d.heldSec, at: d.endedAt };
    await tx.execute(sql`INSERT INTO activity_events (tenant_id, record_type, record_id, segment, kind, actor_id, data)
      VALUES (${tenantId}, ${related.type}, ${related.id}, ${segment}::segment, 'call_log', ${owner}, ${JSON.stringify(data)}::jsonb)`);
    await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, segment, actor, payload, correlation_id)
      VALUES (${tenantId}, 'activity.logged', ${related.type}, ${related.id}, ${segment}::segment, ${JSON.stringify(owner ? { type: 'user', id: owner } : { type: 'system', id: null })}::jsonb,
        ${JSON.stringify({ kind: 'call_log', callId })}::jsonb, gen_random_uuid())`);
  }

  /** Records holding the number. `ctx` narrows to what a person may read; null = the system sees all. */
  private async numberHolders(tx: Db, e164: string, ctx: TenantRequestContext | null): Promise<{ type: RecordType; id: string; name: string; segments: ('b2b' | 'b2c')[]; accountName: string | null }[]> {
    const out: { type: RecordType; id: string; name: string; segments: ('b2b' | 'b2c')[]; accountName: string | null }[] = [];
    for (const type of ['contact', 'account', 'lead'] as const) {
      const def = CRM[type];
      const pred = ctx ? await recordPredicate(tx, ctx, def.shape, 'read') : sql`TRUE`;
      const segs = type === 'lead' ? sql`ARRAY[t.segment]` : sql`t.segments`;
      const acct = type === 'contact'
        ? sql`(SELECT acr.account_id FROM account_contact_roles acr WHERE acr.contact_id = t.id ORDER BY acr.is_primary DESC, acr.created_at LIMIT 1)`
        : sql`NULL::uuid`;
      const rows = (await tx.execute<{ id: string; name: string; segments: ('b2b' | 'b2c')[]; account_id: string | null }>(sql`
        SELECT t.id, ${NAME[type]} AS name, ${segs}::text[] AS segments, ${acct} AS account_id FROM ${def.from}
        WHERE t.deleted_at IS NULL AND ${type === 'contact' ? sql`t.merged_into IS NULL AND ` : sql``}${type === 'lead' ? sql`t.converted_at IS NULL AND ` : sql``}
          EXISTS (SELECT 1 FROM contact_points p WHERE p.owner_type = ${type} AND p.owner_id = t.id AND p.e164 = ${e164}) AND ${pred}
        ORDER BY t.id LIMIT 20`)).rows;
      for (const r of rows) out.push({ type, id: r.id, name: r.name, segments: r.segments, accountName: r.account_id ? await this.accountName(tx, ctx, r.account_id) : null });
    }
    return out;
  }

  /** The contact's company, only when the reader may read that account too (the contact's rights do not cover it). */
  private async accountName(tx: Db, ctx: TenantRequestContext | null, accountId: string): Promise<string | null> {
    if (ctx && !(await canReadRecord(tx, ctx, 'account', accountId))) return null;
    return (await tx.execute<{ name: string }>(sql`SELECT name FROM accounts WHERE id = ${accountId}`)).rows[0]?.name ?? null;
  }

  /** A call about a record of one segment is that segment's; of both, or none, it is shared. */
  async segmentOf(tx: Db, r: { type: RecordType; id: string }): Promise<'b2b' | 'b2c' | null> {
    const q = r.type === 'lead' ? sql`SELECT ARRAY[segment]::text[] AS s FROM leads WHERE id = ${r.id}`
      : r.type === 'account' ? sql`SELECT segments::text[] AS s FROM accounts WHERE id = ${r.id}` : sql`SELECT segments::text[] AS s FROM contacts WHERE id = ${r.id}`;
    const s = (await tx.execute<{ s: ('b2b' | 'b2c')[] }>(q)).rows[0]?.s ?? [];
    return s.length === 1 ? (s[0] ?? null) : null;
  }

  // ------------------------------------------------------------------ reading
  /** Calls a person sees (alias `c`): own (theirs as agent), the team's, or all (record scope of `call_center.call`). */
  private callPredicate(t: TenantRequestContext): SQL {
    const scope = recordScope(t.authz, 'read', 'call_center.call');
    if (scope.kind === 'none') return sql`FALSE`;
    if (scope.kind === 'all') return sql`TRUE`;
    const ids = new Set([t.principal.userId]);
    if (scope.team) for (const u of t.access.teamMemberIds) ids.add(u);
    return sql`c.agent_user_id = ANY(${uuidArray([...ids])})`;
  }

  async rows(tx: Db, t: TenantRequestContext, where: SQL, limit = 100): Promise<CallRow[]> {
    return (await tx.execute<CallRow>(sql`
      SELECT c.id, c.provider_id, c.provider_call_id, c.direction, c.from_e164, c.to_e164, c.status, c.cause, c.ringing_at, c.answered_at, c.ended_at, c.held_sec,
        c.duration_sec, c.talk_sec, c.agent_user_id, u.display_name AS agent_name, c.queue_id, q.name AS queue_name, c.related_type, c.related_id, c.source, c.logged_at,
        c.disposition_code, c.wrap_note, c.wrap_note_html, c.wrapped_at, c.wrapped_by, w.display_name AS wrapped_by_name,
        EXISTS (SELECT 1 FROM recording_pauses rp WHERE rp.call_id = c.id AND rp.resumed_at IS NULL) AS recording_paused
      FROM calls c LEFT JOIN users u ON u.id = c.agent_user_id LEFT JOIN telephony_queues q ON q.id = c.queue_id LEFT JOIN users w ON w.id = c.wrapped_by
      WHERE ${this.callPredicate(t)} AND ${where} ORDER BY c.id DESC LIMIT ${limit}`)).rows;
  }

  async view(tx: Db, t: TenantRequestContext, c: CallRow) {
    // The linked record shows only to whoever may read it.
    let related: { type: RecordType; id: string; name: string } | null = null;
    if (c.related_type && c.related_id && (await canReadRecord(tx, t, c.related_type, c.related_id))) {
      const def = CRM[c.related_type];
      const [r] = (await tx.execute<{ name: string }>(sql`SELECT ${NAME[c.related_type]} AS name FROM ${def.from} WHERE t.id = ${c.related_id}`)).rows;
      related = { type: c.related_type, id: c.related_id, name: r?.name ?? '' };
    }
    return {
      id: c.id, direction: c.direction, from: c.from_e164, to: c.to_e164, status: c.status, cause: c.cause, ringingAt: iso(c.ringing_at), answeredAt: iso(c.answered_at),
      endedAt: iso(c.ended_at), heldSec: c.held_sec, durationSec: c.duration_sec, talkSec: c.talk_sec,
      agent: c.agent_user_id ? { id: c.agent_user_id, displayName: c.agent_name ?? '' } : null, queue: c.queue_id ? { id: c.queue_id, name: c.queue_name ?? '' } : null,
      related, source: c.source,
      wrapUp: c.disposition_code && c.wrapped_at ? {
        code: c.disposition_code, label: (await this.dispositionLabels(tx)).get(c.disposition_code) ?? c.disposition_code, noteHtml: c.wrap_note_html, at: iso(c.wrapped_at) ?? '',
        by: c.wrapped_by ? { id: c.wrapped_by, displayName: c.wrapped_by_name ?? '' } : null,
      } : null,
      recordingPaused: c.recording_paused,
    };
  }

  /** The workspace's outcome codes (a code removed later still shows by its code). */
  async dispositionLabels(tx: Db): Promise<Map<string, string>> {
    const v = await settingValue(tx, 'call_center.dispositions') as { codes: { code: string; label: string }[] };
    return new Map(v.codes.map((c) => [c.code, c.label]));
  }

  async one(tx: Db, t: TenantRequestContext, id: string): Promise<CallRow> {
    const [c] = await this.rows(tx, t, sql`c.id = ${id}`, 1);
    if (!c) throw new ProblemError('NOT_FOUND');
    return c;
  }

  async list(t: TenantRequestContext, q: z.infer<typeof CallListQuery>) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const terms: SQL[] = [sql`TRUE`];
      if (q.status) terms.push(sql`c.status = ${q.status}`);
      if (q.mine === 'true') terms.push(sql`c.agent_user_id = ${t.principal.userId}`);
      if (q.cursor) terms.push(sql`c.id < ${q.cursor}`);
      const rows = await this.rows(tx, t, sql.join(terms, sql` AND `), q.limit + 1);
      const page = rows.slice(0, q.limit);
      return { data: await Promise.all(page.map((c) => this.view(tx, t, c))), nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null };
    });
  }

  async get(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => this.view(tx, t, await this.one(tx, t, id)));
  }

  /** CC-04/05: the caller as this agent may see them. Records they cannot read do not exist here, not even as a count. */
  async screenPop(t: TenantRequestContext, id: string) {
    authorize(t, 'call_center.call.receive');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const c = await this.one(tx, t, id);
      const matches = await this.numberHolders(tx, customerNumber(c), t);
      // Only the segments the agent works in are shown as badges.
      const shown = matches.map((m) => ({ ...m, segments: m.segments.filter((s) => t.segments.includes(s)) }));
      return { call: await this.view(tx, t, c), known: shown.length > 0, matches: shown };
    });
  }

  async link(t: TenantRequestContext, id: string, body: z.infer<typeof CallLink>) {
    authorize(t, 'call_center.call.receive');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const c = await this.one(tx, t, id);
      if (c.agent_user_id !== t.principal.userId && recordScope(t.authz, 'update', 'call_center.call').kind !== 'all') throw new ProblemError('FORBIDDEN');
      await readCrmRow(tx, t, CRM[body.type], body.id);
      const segment = await this.segmentOf(tx, body);
      await tx.execute(sql`UPDATE calls SET related_type = ${body.type}, related_id = ${body.id}, customer_segment = ${segment}::segment, version = version + 1 WHERE id = ${id}`);
      // A call that ended before its customer was known (unknown or several matches) was handled without a timeline
      // entry: linking it now writes that entry, once per call.
      if (c.status === 'ended' && c.logged_at) {
        const logged = (await tx.execute(sql`SELECT 1 FROM activity_events WHERE kind = 'call_log' AND data->>'callId' = ${id}::text LIMIT 1`)).rowCount ?? 0;
        if (logged === 0) {
          const all = (await tx.execute<{ event: TelephonyEvent }>(sql`SELECT event FROM call_events WHERE provider_id = ${c.provider_id} AND provider_call_id = ${c.provider_call_id}`)).rows.map((r) => TelephonyEvent.parse(r.event));
          await this.logActivity(tx, t.tenant.id, id, { type: body.type, id: body.id }, c.agent_user_id, deriveCall(all), c.direction, segment);
        }
      }
      return this.view(tx, t, await this.one(tx, t, id));
    });
  }

  // ------------------------------------------------------------------ click-to-call
  private callingHours(tx: Db, t: TenantRequestContext): Promise<boolean> {
    return withinCallingHours(tx, t.tenant.timezone);
  }

  /** The checks a call must pass, in order: do-not-call, consent (B2C), calling hours. */
  async clickToCall(t: TenantRequestContext, body: z.infer<typeof ClickToCall>) {
    authorize(t, 'call_center.call.place');
    const prepared = await this.db.withTenant(dbCtx(t), async (tx) => {
      const rec = await readCrmRow(tx, t, CRM[body.related.type], body.related.id);
      const [point] = (await tx.execute<{ e164: string | null }>(sql`
        SELECT e164 FROM contact_points WHERE id = ${body.contactPointId} AND owner_type = ${body.related.type} AND owner_id = ${body.related.id} AND kind = 'phone'`)).rows;
      if (!point?.e164) throw new ProblemError('NOT_FOUND');
      const e164 = point.e164;
      if (((await tx.execute(sql`SELECT 1 FROM dnc_numbers WHERE e164 = ${e164}`)).rowCount ?? 0) > 0) throw new ProblemError('DNC_LISTED', undefined, { reason: 'dnc' });
      const segs = body.related.type === 'lead' ? [String(rec['segment'])] : ((rec['segments'] as string[] | undefined) ?? []);
      if (segs.includes('b2c')) {
        // Consent lives on contacts; a B2C lead or account has none on record (B124).
        const r = body.related.type === 'contact' ? await reachability(tx, t.tenant.id, body.related.id, 'phone') : { allowed: false, reason: 'no_consent' as const };
        if (!r.allowed) throw new ProblemError('CONSENT_REQUIRED', undefined, { reason: r.reason });
      }
      if (!(await this.callingHours(tx, t))) throw new ProblemError('OUTSIDE_CALLING_HOURS', undefined, { reason: 'calling_hours' });
      const [ext] = (await tx.execute<ProviderRow & { extension: string; did: string | null }>(sql`
        SELECT p.*, a.extension, (SELECT n.e164 FROM telephony_numbers n WHERE n.provider_id = p.id ORDER BY n.created_at LIMIT 1) AS did
        FROM agent_extensions a JOIN telephony_providers p ON p.id = a.provider_id WHERE a.user_id = ${t.principal.userId} AND p.status = 'active' ORDER BY p.created_at LIMIT 1`)).rows;
      if (!ext?.did) throw new ProblemError('NO_EXTENSION', ext ? 'the provider has no number to call from' : 'you have no extension');
      return { e164, ext, adapter: await this.telephony.adapter(tx, ext), segment: await this.segmentOf(tx, body.related) };
    });
    const reference = (await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ id: string }>(sql`SELECT uuidv7() AS id`)).rows[0]?.id)) ?? '';
    const r = await prepared.adapter.originate({ fromExtension: prepared.ext.extension, callerId: prepared.ext.did ?? '', to: prepared.e164, reference });
    if (!r.ok || !r.providerCallId) throw new ProblemError('TELEPHONY_UNAVAILABLE', r.ok ? 'no call id' : r.code);
    const providerCallId = r.providerCallId;
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await tx.execute(sql`
        INSERT INTO calls (id, tenant_id, provider_id, provider_call_id, direction, from_e164, to_e164, status, ringing_at, agent_extension, agent_user_id, related_type, related_id, customer_segment, source)
        VALUES (${reference}, ${t.tenant.id}, ${prepared.ext.id}, ${providerCallId}, 'out', ${prepared.ext.did}, ${prepared.e164}, 'ringing', now(), ${prepared.ext.extension},
          ${t.principal.userId}, ${body.related.type}, ${body.related.id}, ${prepared.segment}::segment, 'click_to_call')
        ON CONFLICT (tenant_id, provider_id, provider_call_id) DO UPDATE SET related_type = EXCLUDED.related_type, related_id = EXCLUDED.related_id, agent_user_id = EXCLUDED.agent_user_id`);
      await audit(tx, t.tenant.id, { action: 'call.placed', actorType: 'user', actorId: t.principal.userId, targetType: body.related.type, targetId: body.related.id, details: { callId: reference } });
      const [c] = await this.rows(tx, t, sql`c.provider_id = ${prepared.ext.id} AND c.provider_call_id = ${providerCallId}`, 1);
      if (!c) throw new ProblemError('NOT_FOUND');
      return this.view(tx, t, c);
    });
  }
}
