import { Inject, Injectable, Logger } from '@nestjs/common';
import { can, permissionScope, recordScope, type RecordScope } from '@flexa/authz';
import type { AgentStateSet, CallbackCreate, CallbackListQuery, ManualCall, MonitorStart, WallboardQueues, WrapUp, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { notify } from '../../common/notify';
import { ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { renderRichText, type RenderedRichText } from '../../common/rich-text';
import { DB } from '../../infra/tokens';
import { CRM, readCrmRow } from '../crm/crm-objects';
import { canReadRecord, syncMentions } from '../records/mentions';
import { callThresholds } from '../reports/calc';
import { ABANDONED, IN_SERVICE_LEVEL } from '../reports/datasets';
import { todayIn } from '../reports/engine';
import { TasksService } from '../tasks/tasks.service';
import { currentState, moveAgent, type AgentState } from './agent-state';
import { CallsService, customerNumber, SYSTEM_SEGMENTS, type CallRow, type RecordType } from './calls.service';
import { settingValue } from './settings';
import { TelephonyService, toE164, type ProviderRow } from './telephony.service';

// P10b (docs/p10-plan.md §8–10, §12, §14): wrap-up and outcome codes (CC-08, CC-09), the agent state (CC-10), callbacks
// (CC-11), live monitoring (CC-13) and calls logged by hand while the PBX is unreachable.

type Disposition = { code: string; label: string; requiresNote: boolean; followUp: 'none' | 'task' | 'callback' };
type Dispositions = { codes: Disposition[]; wrapUpSeconds: number; breakReasons: string[] };
type CallbackRow = {
  id: string; number: string; due_at: string; note: string | null; status: 'pending' | 'done' | 'canceled'; owner_user_id: string | null; owner_name: string | null;
  queue_id: string | null; queue_name: string | null; related_type: RecordType | null; related_id: string | null; call_id: string | null; queued_at: string | null;
  created_at: string; version: number; created_by: string;
};
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
const MODES = ['listen', 'whisper', 'barge'] as const;
/** States in which an owner takes their own callback; otherwise it goes to the queue. */
const AVAILABLE: readonly AgentState[] = ['ready', 'on_call', 'wrap_up'];

/** Widest of two scopes (the board is open to wallboard viewers and to supervisors who may monitor). */
function widest(a: RecordScope, b: RecordScope): RecordScope {
  if (a.kind === 'all' || b.kind === 'all') return { kind: 'all' };
  if (a.kind === 'none') return b;
  if (b.kind === 'none') return a;
  return { kind: 'scoped', own: a.own || b.own, team: a.team || b.team, queue: a.queue || b.queue };
}
/** Is a person (an agent) within a scope held by `t`? */
function inScope(t: TenantRequestContext, scope: RecordScope, userId: string | null): boolean {
  if (scope.kind === 'all') return true;
  if (scope.kind === 'none' || userId === null) return false;
  if (scope.own && userId === t.principal.userId) return true;
  return scope.team && t.access.teamMemberIds.includes(userId);
}

@Injectable()
export class CallCenterService {
  private readonly log = new Logger('call-center');

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly calls: CallsService,
    private readonly telephony: TelephonyService,
    private readonly tasks: TasksService,
  ) {}

  // ------------------------------------------------------------------ outcome codes and wrap-up
  private async settings(tx: Db): Promise<Dispositions> {
    return await settingValue(tx, 'call_center.dispositions') as unknown as Dispositions;
  }

  /** The codes the caller may choose: a code that creates a task is offered only to whoever may create tasks. */
  async dispositions(t: TenantRequestContext) {
    authorize(t, 'call_center.disposition.set');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const s = await this.settings(tx);
      const tasks = recordScope(t.authz, 'create', 'core.task').kind !== 'none';
      return { codes: s.codes.filter((c) => c.followUp !== 'task' || tasks), wrapUpSeconds: s.wrapUpSeconds, breakReasons: s.breakReasons };
    });
  }

  /** Validates the wrap-up and renders its note; mentions need a customer record (they notify its readers). */
  private async prepareWrapUp(tx: Db, t: TenantRequestContext, callId: string, related: { type: RecordType; id: string } | null,
    body: { dispositionCode: string; note: unknown; callbackAt: string | null }): Promise<{ code: Disposition; rendered: RenderedRichText | null }> {
    const s = await this.settings(tx);
    const code = s.codes.find((c) => c.code === body.dispositionCode);
    if (!code) throw new ProblemError('VALIDATION_FAILED', `dispositionCode: unknown code ${body.dispositionCode}`);
    if (code.followUp === 'task' && recordScope(t.authz, 'create', 'core.task').kind === 'none') throw new ProblemError('FORBIDDEN', 'this outcome creates a task you may not create');
    let rendered: RenderedRichText | null = null;
    if (body.note !== null && body.note !== undefined) {
      rendered = related ? await syncMentions(tx, t, related, 'call_note', callId, null, body.note) : renderRichText(body.note);
      if (!related && rendered && (rendered.mentions.users.size > 0 || rendered.mentions.teams.size > 0)) {
        throw new ProblemError('VALIDATION_FAILED', 'note: mentions need a customer record linked to the call');
      }
    }
    if (code.requiresNote && !rendered?.text.trim()) throw new ProblemError('VALIDATION_FAILED', `note: the outcome "${code.label}" needs a note`);
    if (code.followUp === 'callback') {
      if (!body.callbackAt) throw new ProblemError('VALIDATION_FAILED', `callbackAt: the outcome "${code.label}" plans a callback`);
      if (new Date(body.callbackAt).getTime() < Date.now() - 60_000) throw new ProblemError('VALIDATION_FAILED', 'callbackAt: in the past');
    }
    return { code, rendered };
  }

  /** Writes the wrap-up and what follows it (a task or a callback); the agent is ready again. */
  private async applyWrapUp(tx: Db, t: TenantRequestContext, c: CallRow, body: { note: unknown; callbackAt: string | null; taskTitle: string | null },
    prepared: { code: Disposition; rendered: RenderedRichText | null }): Promise<void> {
    const r = prepared.rendered;
    await tx.execute(sql`UPDATE calls SET disposition_code = ${prepared.code.code}, wrap_note = ${r ? JSON.stringify(body.note) : null}::jsonb, wrap_note_html = ${r?.html ?? null},
      wrap_note_text = ${r?.text.slice(0, 10_000) ?? null}, wrapped_at = now(), wrapped_by = ${t.principal.userId}, version = version + 1 WHERE id = ${c.id}`);
    const related = c.related_type && c.related_id ? { type: c.related_type, id: c.related_id } : null;
    if (prepared.code.followUp === 'task') {
      const due = new Date(Date.now() + 24 * 3600_000).toISOString();
      await this.tasks.insertTask(tx, t, { title: body.taskTitle ?? prepared.code.label, dueAt: due, ...(related ? { related } : {}) }, {});
    }
    if (prepared.code.followUp === 'callback' && body.callbackAt) {
      await tx.execute(sql`INSERT INTO callbacks (tenant_id, call_id, related_type, related_id, number, owner_user_id, queue_id, due_at, note, created_by)
        VALUES (${t.tenant.id}, ${c.id}, ${related?.type ?? null}, ${related?.id ?? null}, ${customerNumber(c)}, ${t.principal.userId}, ${c.queue_id},
          ${body.callbackAt}::timestamptz, ${r?.text.slice(0, 2000) ?? null}, ${t.principal.userId})`);
    }
    const cur = await currentState(tx, t.principal.userId);
    if (cur.state === 'wrap_up' && cur.call_id === c.id) await moveAgent(tx, t.tenant.id, t.principal.userId, { state: 'ready', source: 'call' });
  }

  async wrapUp(t: TenantRequestContext, callId: string, body: z.infer<typeof WrapUp>) {
    authorize(t, 'call_center.disposition.set');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      // Locked before it is read: of two wrap-ups at once, the second sees the first and gets ALREADY_WRAPPED.
      await tx.execute(sql`SELECT 1 FROM calls WHERE id = ${callId} FOR UPDATE`);
      const c = await this.calls.one(tx, t, callId);
      // The agent's own call; a supervisor with every call in scope may close one left open.
      if (c.agent_user_id !== t.principal.userId && recordScope(t.authz, 'update', 'call_center.call').kind !== 'all') throw new ProblemError('FORBIDDEN');
      if (c.wrapped_at) throw new ProblemError('ALREADY_WRAPPED');
      const related = c.related_type && c.related_id ? { type: c.related_type, id: c.related_id } : null;
      const prepared = await this.prepareWrapUp(tx, t, callId, related, body);
      await this.applyWrapUp(tx, t, c, body, prepared);
      return this.calls.view(tx, t, await this.calls.one(tx, t, callId));
    });
  }

  // ------------------------------------------------------------------ manual mode
  /** A call logged by hand while no PBX answers (ADR-0015 §6); reconciliation later joins it to its CDR (±2 min). */
  async manualCall(t: TenantRequestContext, body: z.infer<typeof ManualCall>) {
    authorize(t, 'call_center.disposition.set');
    if (!can(t.authz, 'call_center.call.receive').allow && !can(t.authz, 'call_center.call.place').allow) throw new ProblemError('FORBIDDEN');
    const e164 = toE164(t, body.number);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const providers = (await tx.execute<ProviderRow & { connection_status: string }>(sql`SELECT * FROM telephony_providers WHERE status = 'active' ORDER BY created_at`)).rows;
      const lost = providers.filter((p) => p.connection_status === 'lost');
      if (providers.length === 0 || lost.length < providers.length) throw new ProblemError('MANUAL_MODE_OFF');
      // The provider the agent works on (their extension), else the first; the line is one of its DIDs.
      const [ext] = (await tx.execute<{ provider_id: string; extension: string }>(sql`
        SELECT provider_id, extension FROM agent_extensions WHERE user_id = ${t.principal.userId} AND provider_id = ANY(${uuidArray(lost.map((p) => p.id))}) LIMIT 1`)).rows;
      const providerId = ext?.provider_id ?? lost[0]?.id ?? '';
      const [line] = (await tx.execute<{ e164: string }>(sql`SELECT e164 FROM telephony_numbers WHERE provider_id = ${providerId} ORDER BY created_at LIMIT 1`)).rows;
      if (!line) throw new ProblemError('NO_EXTENSION', 'the provider has no number');
      if (body.related) await readCrmRow(tx, t, CRM[body.related.type], body.related.id);
      const segment = body.related ? await this.calls.segmentOf(tx, body.related) : null;
      const id = (await tx.execute<{ id: string }>(sql`SELECT uuidv7() AS id`)).rows[0]?.id ?? '';
      const started = new Date(body.startedAt);
      const ended = new Date(started.getTime() + body.durationSec * 1000).toISOString();
      const [from, to] = body.direction === 'in' ? [e164, line.e164] : [line.e164, e164];
      await tx.execute(sql`
        INSERT INTO calls (id, tenant_id, provider_id, provider_call_id, direction, from_e164, to_e164, status, cause, ringing_at, answered_at, ended_at,
          duration_sec, talk_sec, agent_extension, agent_user_id, related_type, related_id, customer_segment, source)
        VALUES (${id}, ${t.tenant.id}, ${providerId}, ${`manual:${id}`}, ${body.direction}, ${from}, ${to}, 'ended', 'completed', ${started.toISOString()}::timestamptz,
          ${started.toISOString()}::timestamptz, ${ended}::timestamptz, ${body.durationSec}, ${body.durationSec}, ${ext?.extension ?? null}, ${t.principal.userId},
          ${body.related?.type ?? null}, ${body.related?.id ?? null}, ${segment}::segment, 'manual')`);
      const c = await this.calls.one(tx, t, id);
      const prepared = await this.prepareWrapUp(tx, t, id, body.related, { dispositionCode: body.dispositionCode, note: body.note, callbackAt: null });
      if (prepared.code.followUp === 'callback') throw new ProblemError('VALIDATION_FAILED', 'dispositionCode: plan the callback from the call after logging it');
      await this.calls.logActivity(tx, t.tenant.id, id, body.related, t.principal.userId,
        { status: 'ended', ringingAt: started.toISOString(), answeredAt: started.toISOString(), endedAt: ended, cause: 'completed', heldSec: 0, durationSec: body.durationSec,
          talkSec: body.durationSec, agentExtension: ext?.extension ?? null, queueRef: null, transfers: [], clockSkewSec: 0 }, body.direction, segment);
      await this.applyWrapUp(tx, t, c, { note: body.note, callbackAt: null, taskTitle: null }, prepared);
      await audit(tx, t.tenant.id, { action: 'call.logged_manually', actorType: 'user', actorId: t.principal.userId, targetType: 'call', targetId: id });
      return this.calls.view(tx, t, await this.calls.one(tx, t, id));
    });
  }

  // ------------------------------------------------------------------ agent state
  private stateView(s: { state: AgentState; reason: string | null; since: string; call_id: string | null }, syncError: string | null = null) {
    return { state: s.state, reason: s.reason, since: new Date(s.since).toISOString(), callId: s.call_id, syncError };
  }

  async myState(t: TenantRequestContext) {
    authorize(t, 'call_center.agent_state.set');
    return this.db.withTenant(dbCtx(t), async (tx) => this.stateView(await currentState(tx, t.principal.userId)));
  }

  /** Ready, break (a configured reason) or offline. Not during a call; from wrap-up only when the timer allows it. */
  async setState(t: TenantRequestContext, body: z.infer<typeof AgentStateSet>) {
    authorize(t, 'call_center.agent_state.set');
    const { row, sync } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const s = await this.settings(tx);
      if (body.state === 'break' && (!body.reason || !s.breakReasons.includes(body.reason))) throw new ProblemError('VALIDATION_FAILED', 'reason: pick one of the break reasons');
      const cur = await currentState(tx, t.principal.userId);
      if (cur.state === 'on_call') throw new ProblemError('AGENT_ON_CALL');
      if (cur.state === 'wrap_up' && s.wrapUpSeconds === 0 && cur.call_id) {
        const [c] = (await tx.execute<{ wrapped_at: string | null }>(sql`SELECT wrapped_at FROM calls WHERE id = ${cur.call_id}`)).rows;
        if (c && !c.wrapped_at) throw new ProblemError('CONFLICT', 'wrap the call up first');
      }
      await moveAgent(tx, t.tenant.id, t.principal.userId, { state: body.state, reason: body.reason, source: 'manual' });
      const exts = (await tx.execute<{ provider_id: string; extension: string }>(sql`SELECT provider_id, extension FROM agent_extensions WHERE user_id = ${t.principal.userId}`)).rows;
      const adapters = [];
      for (const e of exts) adapters.push({ ext: e.extension, adapter: await this.telephony.adapter(tx, await this.telephony.providerRow(tx, e.provider_id)) });
      return { row: await currentState(tx, t.principal.userId), sync: adapters };
    });
    // The PBX follows; when it does not, the state here still changed and the agent is told (two-way sync, CC-10).
    let syncError: string | null = null;
    for (const s of sync) {
      const r = await s.adapter.setAgentState(s.ext, row.state === 'wrap_up' ? 'on_call' : row.state, row.reason);
      if (!r.ok) syncError = `${r.code}${r.message ? `: ${r.message}` : ''}`.slice(0, 300);
    }
    return this.stateView(row, syncError);
  }

  /** Every minute: agents whose wrap-up timer ran out are ready again (0 = until they save the wrap-up). */
  async wrapUpTimers(limit = 500): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; user_id: string; since: string }>(sql`SELECT tenant_id, user_id, since FROM app.agents_in_wrap_up(${limit})`)).rows);
    let moved = 0;
    for (const d of due) {
      await this.db.withTenant({ tenantId: d.tenant_id, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
        const s = await this.settings(tx);
        if (s.wrapUpSeconds === 0 || new Date(d.since).getTime() > Date.now() - s.wrapUpSeconds * 1000) return;
        const cur = await currentState(tx, d.user_id);
        if (cur.state !== 'wrap_up') return;
        if (await moveAgent(tx, d.tenant_id, d.user_id, { state: 'ready', source: 'system' })) moved += 1;
      });
    }
    return moved;
  }

  // ------------------------------------------------------------------ supervisor board and live monitoring
  private boardScope(t: TenantRequestContext): RecordScope {
    return widest(permissionScope(t.authz, 'call_center.wallboard.view', 'read'), permissionScope(t.authz, 'call_center.monitor.listen'));
  }

  async board(t: TenantRequestContext) {
    const scope = this.boardScope(t);
    if (scope.kind === 'none') {
      // Not held at all, or the monitoring policy is off: answer like any refused action (module off → 404 first).
      authorize(t, 'call_center.wallboard.view', 'read');
    }
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<{ user_id: string; display_name: string; state: AgentState | null; reason: string | null; since: string | null }>(sql`
        SELECT a.user_id, u.display_name, s.state, s.reason, s.since FROM (SELECT DISTINCT user_id FROM agent_extensions UNION SELECT user_id FROM agent_states) a
        JOIN users u ON u.id = a.user_id JOIN memberships m ON m.user_id = a.user_id AND m.status = 'active'
        LEFT JOIN agent_states s ON s.user_id = a.user_id ORDER BY u.display_name, a.user_id`)).rows.filter((r) => inScope(t, scope, r.user_id));
      const ids = rows.map((r) => r.user_id);
      const live = (await tx.execute<{ id: string; agent_user_id: string; direction: 'in' | 'out'; status: 'ringing' | 'answered' | 'held' | 'ended'; answered_at: string | null; ringing_at: string | null }>(sql`
        SELECT DISTINCT ON (agent_user_id) id, agent_user_id, direction, status, answered_at, ringing_at FROM calls
        WHERE agent_user_id = ANY(${uuidArray(ids)}) AND status <> 'ended' AND created_at > now() - interval '12 hours' ORDER BY agent_user_id, id DESC`)).rows;
      const monitors = (await tx.execute<{ call_id: string; supervisor_id: string; display_name: string }>(sql`
        SELECT DISTINCT m.call_id, m.supervisor_id, u.display_name FROM call_monitor_sessions m JOIN users u ON u.id = m.supervisor_id
        WHERE m.call_id = ANY(${uuidArray(live.map((c) => c.id))})`)).rows;
      return {
        data: rows.map((r) => {
          const c = live.find((x) => x.agent_user_id === r.user_id);
          return {
            user: { id: r.user_id, displayName: r.display_name }, state: r.state ?? 'offline', reason: r.reason, since: iso(r.since) ?? new Date(0).toISOString(),
            call: c ? { id: c.id, direction: c.direction, status: c.status, since: iso(c.answered_at ?? c.ringing_at),
              monitoredBy: monitors.filter((m) => m.call_id === c.id).map((m) => ({ id: m.supervisor_id, displayName: m.display_name })) } : null,
          };
        }),
        monitorModes: MODES.filter((m) => can(t.authz, `call_center.monitor.${m}`).allow),
      };
    });
  }

  /** CC-14 (docs/p11-plan.md §20): the queues the caller may watch — all of them, or those of their teams. Today's
   *  figures use the report definitions (abandoned, service level, ASA), so the wallboard and the call report agree;
   *  calls the reconciliation job completed from the PBX records count like any other. */
  async queues(t: TenantRequestContext): Promise<z.output<typeof WallboardQueues>> {
    const scope = this.boardScope(t);
    if (scope.kind === 'none') authorize(t, 'call_center.wallboard.view', 'read');
    const tz = t.tenant.timezone;
    const day = todayIn(tz);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const th = await callThresholds(tx);
      const teams = [...new Set([...t.access.teamIds, ...t.access.managedTeamIds])];
      const visible = scope.kind === 'all' ? sql`TRUE` : sql`q.team_id = ANY(${uuidArray(teams)})`;
      const segment = sql`(c.customer_segment IS NULL OR c.customer_segment::text = ANY(${`{${t.segments.join(',')}}`}::text[]))`;
      const rows = (await tx.execute<{
        id: string; name: string; team_id: string | null; team_name: string | null; waiting: number; longest: number | null; offered: number; answered: number;
        abandoned: number; ended: number; in_sl: number; asa: number | null; ready: number; on_call: number; wrap_up: number; on_break: number;
      }>(sql`
        SELECT q.id, q.name, q.team_id, tm.name AS team_name,
          live.waiting, live.longest, d.offered, d.answered, d.abandoned, d.ended, d.in_sl, d.asa,
          a.ready, a.on_call, a.wrap_up, a.on_break
        FROM telephony_queues q
        LEFT JOIN teams tm ON tm.id = q.team_id
        CROSS JOIN LATERAL (
          SELECT count(*)::int AS waiting, max(extract(epoch FROM (now() - COALESCE(c.ringing_at, c.created_at))))::int AS longest
          FROM calls c WHERE c.queue_id = q.id AND c.status = 'ringing' AND c.direction = 'in' AND c.answered_at IS NULL
            AND c.created_at > now() - interval '12 hours' AND ${segment}) live
        CROSS JOIN LATERAL (
          SELECT count(*)::int AS offered,
            count(*) FILTER (WHERE c.answered_at IS NOT NULL)::int AS answered,
            count(*) FILTER (WHERE ${ABANDONED})::int AS abandoned,
            count(*) FILTER (WHERE c.status = 'ended')::int AS ended,
            count(*) FILTER (WHERE ${IN_SERVICE_LEVEL(th)})::int AS in_sl,
            avg(GREATEST(extract(epoch FROM (c.answered_at - c.ringing_at)), 0)) FILTER (WHERE c.answered_at IS NOT NULL AND c.ringing_at IS NOT NULL)::float8 AS asa
          FROM calls c WHERE c.queue_id = q.id AND c.direction = 'in' AND ${segment}
            AND COALESCE(c.ringing_at, c.created_at) >= (${day}::date)::timestamp AT TIME ZONE ${tz}
            AND COALESCE(c.ringing_at, c.created_at) < ((${day}::date + 1)::timestamp) AT TIME ZONE ${tz}) d
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE s.state = 'ready')::int AS ready, count(*) FILTER (WHERE s.state = 'on_call')::int AS on_call,
            count(*) FILTER (WHERE s.state = 'wrap_up')::int AS wrap_up, count(*) FILTER (WHERE s.state = 'break')::int AS on_break
          FROM team_members m JOIN memberships ms ON ms.user_id = m.user_id AND ms.status = 'active' JOIN agent_states s ON s.user_id = m.user_id
          WHERE m.team_id = q.team_id) a
        WHERE ${visible}
        ORDER BY q.name, q.id`)).rows;
      const pct = (n: number, d: number): number | null => (d === 0 ? null : Math.round((n * 10000) / d) / 100);
      return {
        day,
        thresholdSeconds: th.serviceLevelSec,
        generatedAt: new Date().toISOString(),
        data: rows.map((r) => ({
          id: r.id, name: r.name, team: r.team_id ? { id: r.team_id, displayName: r.team_name ?? '' } : null,
          waiting: r.waiting, longestWaitSec: r.longest, offered: r.offered, answered: r.answered, abandoned: r.abandoned,
          abandonRate: pct(r.abandoned, r.ended), serviceLevel: pct(r.in_sl, r.ended), asaSec: r.asa === null ? null : Math.round(r.asa * 10) / 10,
          agents: { ready: r.ready, onCall: r.on_call, wrapUp: r.wrap_up, onBreak: r.on_break },
        })),
      };
    });
  }

  /** CC-13: with the policy on and the agent in scope, the supervisor joins through their own extension; the agent is
   *  told at once (SSE) and the session is audited. */
  async monitor(t: TenantRequestContext, callId: string, body: z.infer<typeof MonitorStart>) {
    authorize(t, `call_center.monitor.${body.mode}`);
    const scope = permissionScope(t.authz, `call_center.monitor.${body.mode}`);
    const prep = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [c] = (await tx.execute<{ id: string; status: string; agent_user_id: string | null; provider_id: string; provider_call_id: string }>(sql`
        SELECT id, status, agent_user_id, provider_id, provider_call_id FROM calls WHERE id = ${callId}`)).rows;
      if (!c || !inScope(t, scope, c.agent_user_id) || c.agent_user_id === t.principal.userId) throw new ProblemError('NOT_FOUND');
      if (c.status !== 'answered' && c.status !== 'held') throw new ProblemError('CALL_NOT_ACTIVE');
      const [ext] = (await tx.execute<{ extension: string }>(sql`SELECT extension FROM agent_extensions WHERE provider_id = ${c.provider_id} AND user_id = ${t.principal.userId}`)).rows;
      if (!ext) throw new ProblemError('NO_EXTENSION');
      return { c, ext: ext.extension, adapter: await this.telephony.adapter(tx, await this.telephony.providerRow(tx, c.provider_id)) };
    });
    const r = await prep.adapter.monitor(prep.c.provider_call_id, body.mode, prep.ext);
    if (!r.ok) throw new ProblemError('TELEPHONY_UNAVAILABLE', r.message ?? r.code);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [s] = (await tx.execute<{ started_at: string }>(sql`
        INSERT INTO call_monitor_sessions (tenant_id, call_id, supervisor_id, mode) VALUES (${t.tenant.id}, ${callId}, ${t.principal.userId}, ${body.mode}) RETURNING started_at`)).rows;
      await audit(tx, t.tenant.id, { action: 'call.monitored', actorType: 'user', actorId: t.principal.userId, targetType: 'call', targetId: callId, details: { mode: body.mode, agentId: prep.c.agent_user_id } });
      const [me] = (await tx.execute<{ display_name: string }>(sql`SELECT display_name FROM users WHERE id = ${t.principal.userId}`)).rows;
      await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
        VALUES (${t.tenant.id}, 'call.monitored', 'call', ${callId}, ${JSON.stringify({ type: 'user', id: t.principal.userId })}::jsonb,
          ${JSON.stringify({ callId, userIds: [prep.c.agent_user_id], mode: body.mode, by: me?.display_name ?? '' })}::jsonb, gen_random_uuid())`);
      return { callId, mode: body.mode, startedAt: iso(s?.started_at ?? null) ?? new Date().toISOString() };
    });
  }

  // ------------------------------------------------------------------ callbacks (CC-11)
  private async callbackRows(tx: Db, where: SQL): Promise<CallbackRow[]> {
    return (await tx.execute<CallbackRow>(sql`
      SELECT c.id, c.number, c.due_at, c.note, c.status, c.owner_user_id, u.display_name AS owner_name, c.queue_id, q.name AS queue_name, c.related_type, c.related_id,
        c.call_id, c.queued_at, c.created_at, c.version, c.created_by
      FROM callbacks c LEFT JOIN users u ON u.id = c.owner_user_id LEFT JOIN telephony_queues q ON q.id = c.queue_id
      WHERE ${where} ORDER BY c.due_at, c.id LIMIT 200`)).rows;
  }

  private async callbackView(tx: Db, t: TenantRequestContext, c: CallbackRow) {
    let related: { type: RecordType; id: string; name: string } | null = null;
    // The customer shows only to whoever may read it; the number is what the callback is for.
    if (c.related_type && c.related_id && (await canReadRecord(tx, t, c.related_type, c.related_id))) {
      const def = CRM[c.related_type];
      const name = c.related_type === 'account' ? sql`t.name` : c.related_type === 'contact' ? sql`t.full_name` : sql`btrim(coalesce(t.first_name, '') || ' ' || coalesce(t.last_name, ''))`;
      const [r] = (await tx.execute<{ name: string }>(sql`SELECT ${name} AS name FROM ${def.from} WHERE t.id = ${c.related_id}`)).rows;
      related = { type: c.related_type, id: c.related_id, name: r?.name ?? '' };
    }
    return {
      id: c.id, number: c.number, dueAt: iso(c.due_at) ?? '', note: c.note, status: c.status,
      owner: c.owner_user_id ? { id: c.owner_user_id, displayName: c.owner_name ?? '' } : null, queue: c.queue_id ? { id: c.queue_id, name: c.queue_name ?? '' } : null,
      related, callId: c.call_id, queuedAt: iso(c.queued_at), createdAt: iso(c.created_at) ?? '', version: c.version,
    };
  }

  async listCallbacks(t: TenantRequestContext, q: z.infer<typeof CallbackListQuery>) {
    authorize(t, 'call_center.callback.manage');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      let who: SQL;
      if (q.scope === 'mine') who = sql`c.owner_user_id = ${t.principal.userId}`;
      else if (q.scope === 'queue') who = sql`c.owner_user_id IS NULL`;
      else {
        const scope = permissionScope(t.authz, 'call_center.callback.manage');
        who = scope.kind === 'all' ? sql`TRUE` : sql`c.owner_user_id = ANY(${uuidArray([t.principal.userId, ...(scope.kind === 'scoped' && scope.team ? t.access.teamMemberIds : [])])})`;
      }
      const rows = await this.callbackRows(tx, sql`${who} AND c.status = ${q.status}`);
      return { data: await Promise.all(rows.map((r) => this.callbackView(tx, t, r))) };
    });
  }

  async createCallback(t: TenantRequestContext, body: z.infer<typeof CallbackCreate>) {
    authorize(t, 'call_center.callback.manage');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await readCrmRow(tx, t, CRM[body.related.type], body.related.id);
      const [p] = (await tx.execute<{ e164: string | null }>(sql`
        SELECT e164 FROM contact_points WHERE id = ${body.contactPointId} AND owner_type = ${body.related.type} AND owner_id = ${body.related.id} AND kind = 'phone'`)).rows;
      if (!p?.e164) throw new ProblemError('NOT_FOUND');
      const [row] = (await tx.execute<{ id: string }>(sql`
        INSERT INTO callbacks (tenant_id, related_type, related_id, number, owner_user_id, due_at, note, created_by)
        VALUES (${t.tenant.id}, ${body.related.type}, ${body.related.id}, ${p.e164}, ${t.principal.userId}, ${body.dueAt}::timestamptz, ${body.note}, ${t.principal.userId}) RETURNING id`)).rows;
      const [c] = await this.callbackRows(tx, sql`c.id = ${row?.id ?? ''}`);
      if (!c) throw new ProblemError('INTERNAL');
      return this.callbackView(tx, t, c);
    });
  }

  /** From the queue to me (one agent wins; the other sees 409). */
  async claimCallback(t: TenantRequestContext, id: string) {
    authorize(t, 'call_center.callback.manage');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [c] = await this.callbackRows(tx, sql`c.id = ${id}`);
      if (!c) throw new ProblemError('NOT_FOUND');
      const r = await tx.execute(sql`UPDATE callbacks SET owner_user_id = ${t.principal.userId}, version = version + 1 WHERE id = ${id} AND owner_user_id IS NULL AND status = 'pending'`);
      if ((r.rowCount ?? 0) === 0) throw new ProblemError('CONFLICT', 'the callback was taken or closed');
      const [after] = await this.callbackRows(tx, sql`c.id = ${id}`);
      if (!after) throw new ProblemError('INTERNAL');
      return this.callbackView(tx, t, after);
    });
  }

  async completeCallback(t: TenantRequestContext, id: string, outcome: 'done' | 'canceled') {
    authorize(t, 'call_center.callback.manage');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [c] = await this.callbackRows(tx, sql`c.id = ${id}`);
      const scope = permissionScope(t.authz, 'call_center.callback.manage');
      if (!c || (c.owner_user_id !== null && !inScope(t, scope, c.owner_user_id))) throw new ProblemError('NOT_FOUND');
      if (c.owner_user_id === null) throw new ProblemError('CONFLICT', 'take the callback first');
      const r = await tx.execute(sql`UPDATE callbacks SET status = ${outcome}, done_at = now(), done_by = ${t.principal.userId}, version = version + 1 WHERE id = ${id} AND status = 'pending'`);
      if ((r.rowCount ?? 0) === 0) throw new ProblemError('CONFLICT', 'the callback is closed');
      const [after] = await this.callbackRows(tx, sql`c.id = ${id}`);
      if (!after) throw new ProblemError('INTERNAL');
      return this.callbackView(tx, t, after);
    });
  }

  /** Every minute: a callback that came due reminds its owner; when the owner is not available (break, offline) it goes
   *  to the queue and the agents who are ready hear about it. */
  async remindCallbacks(limit = 500): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.due_callbacks(${limit})`)).rows);
    for (const d of due) {
      await this.db.withTenant({ tenantId: d.tenant_id, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
        const [c] = (await tx.execute<CallbackRow>(sql`SELECT * FROM callbacks WHERE id = ${d.id} AND status = 'pending' AND reminded_at IS NULL FOR UPDATE`)).rows;
        if (!c) return;
        const owner = c.owner_user_id ? await currentState(tx, c.owner_user_id) : null;
        const ctx = { tenant: { id: d.tenant_id }, principal: { userId: c.created_by } };
        const record = c.related_type && c.related_id ? { recordType: c.related_type, recordId: c.related_id } : { recordType: 'callback', recordId: c.id };
        if (c.owner_user_id && owner && AVAILABLE.includes(owner.state)) {
          await tx.execute(sql`UPDATE callbacks SET reminded_at = now() WHERE id = ${c.id}`);
          await notify(tx, ctx, { users: [c.owner_user_id], kind: 'assigned', sourceType: 'callback', sourceId: c.id, ...record, message: c.number, includeActor: true });
          return;
        }
        await tx.execute(sql`UPDATE callbacks SET reminded_at = now(), queued_at = now(), owner_user_id = NULL, version = version + 1 WHERE id = ${c.id}`);
        const ready = (await tx.execute<{ user_id: string }>(sql`SELECT user_id FROM agent_states WHERE state = 'ready'`)).rows.map((r) => r.user_id);
        await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
          VALUES (${d.tenant_id}, 'callback.queued', 'callback', ${c.id}, ${JSON.stringify({ type: 'system', id: null })}::jsonb, ${JSON.stringify({ userIds: ready, callbackId: c.id })}::jsonb, gen_random_uuid())`);
      });
    }
    return due.length;
  }
}
