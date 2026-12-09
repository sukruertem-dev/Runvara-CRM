import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Simulator } from '@flexa/telephony';
import { CallCenterService } from '../src/modules/telephony/call-center.service';
import { ReconcileService } from '../src/modules/telephony/reconcile.service';
import { RecordingsService } from '../src/modules/telephony/recordings.service';
import type { ObjectStorage } from '../src/infra/storage';
import { STORAGE } from '../src/infra/tokens';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P10b (docs/p10-plan.md §8–16): wrap-up and outcome codes (CC-08/09), agent state with two-way sync (CC-10),
// callbacks that fall to the queue (CC-11), recordings encrypted with policy-bound, audited listening and PCI pause
// (CC-12, AC-G7-8, SCN-09), live monitoring with notice and audit (CC-13, SCN-10), and the chaos test: a lost PBX
// connection, calls logged by hand, reconciliation on reconnect (CC-21, AC-G7-7).

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const code = (r: Res): unknown => r.body.code;
const T = '/v1/telephony';
let didSeq = 0;
const newDid = () => `+90216${String(4_000_000 + process.pid % 1000 * 1000 + (didSeq += 1)).padStart(7, '0')}`;
const note = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId };
}

/** A workspace on one simulator (webhooks and commands), one DID, an agent on 101 and the Admin on 200. */
async function setup() {
  const admin = await signupAndLogin(h);
  const userId = String((ok(await admin.c.get('/v1/me')).user as Json).id);
  for (const m of ['crm', 'call_center']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const agent = await member(admin.c, 'call_agent');
  const credentials = { accountId: 'AC1', apiToken: uniq('tok') };
  const hook = new Client(h.app);
  let providerId = '';
  const post = async (body: string, headers: Record<string, string>) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status;
  const created = ok(await admin.c.post(`${T}/providers`, { kind: 'webhook_ccaas', name: 'Bulut santral', baseUrl: 'http://127.0.0.1:9/', ...credentials }), 201);
  providerId = String((created.provider as Json).id);
  const sim = new Simulator({ secret: String(created.webhookSecret), credentials, post });
  const baseUrl = await sim.listen();
  ok(await admin.c.req('PATCH', `${T}/providers/${providerId}`, { baseUrl }));
  const did = newDid();
  ok(await admin.c.post(`${T}/numbers`, { providerId, number: did, label: 'Ana hat' }), 201);
  ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '101', userId: agent.userId }));
  ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '200', userId }));
  return { ...admin, userId, agent, sim, providerId, did };
}
type W = Awaited<ReturnType<typeof setup>>;
const setConfig = async (w: W, key: string, value: Json) => {
  const cur = ok(await w.c.get(`/v1/config/${key}?scope=tenant`));
  return ok(await w.c.req('PUT', `/v1/config/${key}?scope=tenant`, { value }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const posts = (w: W, path: string) => w.sim.commands.filter((x) => x.method === 'POST' && x.path.includes(path)).map((x) => x.body);
const callId = async (w: W, sid: string) => String((await sql(`SELECT id::text FROM calls WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, sid]))[0]?.id);

describe('wrap-up, agent state and callbacks (CC-08…11)', () => {
  it('the call moves the agent; the wrap-up writes the outcome and its callback; the PBX hears the agent state', async () => {
    const w = await setup();
    try {
      const contact = ok(await w.c.post('/v1/contacts', { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], ownerUserId: w.agent.userId, contactPoints: [{ kind: 'phone', value: '+905321112233' }] }), 201);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'offline' });
      expect(ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }))).toMatchObject({ state: 'ready', syncError: null });
      expect(code(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'break', reason: 'Kahve' }))).toBe('VALIDATION_FAILED');
      expect(ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'break', reason: 'Yemek' }))).toMatchObject({ state: 'break', reason: 'Yemek' });
      expect(posts(w, '/Agents/101/Status')).toEqual([{ Status: 'available' }, { Status: 'break', Reason: 'Yemek' }]);
      ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));

      // The call: answered → on call (no manual change meanwhile), ended → wrap-up.
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      await call.ring();
      await call.answer(3);
      const id = await callId(w, call.sid);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'on_call', callId: id });
      expect(code(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }))).toBe('AGENT_ON_CALL');
      await call.end(40);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'wrap_up', callId: id });

      // Codes: an agent who may not create tasks is not offered a code that creates one.
      const codes = (ok(await w.agent.c.get('/v1/call-center/dispositions')).codes as Json[]).map((c) => c.code);
      expect(codes).toContain('interested');
      expect(codes).not.toContain('support_follow_up');
      expect((ok(await w.c.get('/v1/call-center/dispositions')).codes as Json[]).map((c) => c.code)).toContain('support_follow_up');

      const due = new Date(Date.now() + 3600_000).toISOString();
      expect(code(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'nope' }))).toBe('VALIDATION_FAILED');
      expect(code(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'interested', callbackAt: due }))).toBe('VALIDATION_FAILED');
      expect(code(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'interested', note: note('Fiyat sordu') }))).toBe('VALIDATION_FAILED');
      expect(code(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'support_follow_up', note: note('x') }))).toBe('FORBIDDEN');
      const wrapped = ok(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'interested', note: note('Fiyat sordu, yarın aranacak'), callbackAt: due }));
      expect(wrapped.wrapUp).toMatchObject({ code: 'interested', label: 'İlgileniyor, yeniden aranacak', noteHtml: '<p>Fiyat sordu, yarın aranacak</p>' });
      expect(code(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'sale' }))).toBe('ALREADY_WRAPPED');
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'ready' });

      // The customer's timeline shows the outcome and the note (CC-08).
      const log = (ok(await w.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log');
      expect(log).toHaveLength(1);
      expect(log[0]?.data).toMatchObject({ disposition: 'interested', dispositionLabel: 'İlgileniyor, yeniden aranacak', note: 'Fiyat sordu, yarın aranacak', talkSec: 40 });

      // The callback is the agent's.
      const mine = ok(await w.agent.c.get('/v1/callbacks')).data as Json[];
      expect(mine).toEqual([expect.objectContaining({ number: '+905321112233', status: 'pending', callId: id, related: { type: 'contact', id: contact.id, name: 'Deniz Kara' } })]);
      expect(ok(await w.agent.c.get('/v1/callbacks?scope=queue')).data).toEqual([]);

      // The PBX reports a break: the state follows (two-way sync).
      expect(await w.sim.agentStatus('101', 'break', 'Toplantı')).toBe(202);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'break', reason: 'Toplantı' });
      const sources = await sql(`SELECT state, source FROM agent_state_history WHERE tenant_id = $1 AND user_id = $2 ORDER BY started_at, id`, [w.tenantId, w.agent.userId]);
      expect(sources.map((s) => `${String(s.state)}/${String(s.source)}`)).toEqual(['ready/manual', 'break/manual', 'ready/manual', 'on_call/call', 'wrap_up/call', 'ready/call', 'break/provider']);

      // Due while the owner is on a break: it goes to the queue; another agent takes it, the owner then cannot.
      await sql(`UPDATE callbacks SET due_at = now() - interval '1 minute' WHERE tenant_id = $1`, [w.tenantId]);
      await h.app.get(CallCenterService).remindCallbacks();
      const queued = ok(await w.agent.c.get('/v1/callbacks?scope=queue')).data as Json[];
      expect(queued).toEqual([expect.objectContaining({ owner: null, queuedAt: expect.any(String) })]);
      const other = await member(w.c, 'call_agent');
      const cb = String(queued[0]?.id);
      expect(ok(await other.c.post(`/v1/callbacks/${cb}/claim`))).toMatchObject({ owner: { id: other.userId } });
      expect(code(await w.agent.c.post(`/v1/callbacks/${cb}/claim`))).toBe('CONFLICT');
      expect(ok(await other.c.post(`/v1/callbacks/${cb}/complete`, { outcome: 'done' }))).toMatchObject({ status: 'done' });

      // Planned from the record, due while the owner is available: a reminder.
      const point = String(((ok(await w.c.get(`/v1/contacts/${String(contact.id)}`)).contactPoints as Json[])[0])?.id);
      ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));
      ok(await w.agent.c.post('/v1/callbacks', { related: { type: 'contact', id: contact.id }, contactPointId: point, dueAt: new Date(Date.now() - 1000).toISOString(), note: 'Teklifi sor' }), 201);
      await h.app.get(CallCenterService).remindCallbacks();
      const notes = await sql(`SELECT kind, source_type FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND source_type = 'callback'`, [w.tenantId, w.agent.userId]);
      expect(notes).toEqual([{ kind: 'assigned', source_type: 'callback' }]);
    } finally {
      await w.sim.close();
    }
  });

  it('the wrap-up timer makes the agent ready again; a note mentioning someone needs a customer record', async () => {
    const w = await setup();
    try {
      ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));
      const call = w.sim.incoming({ from: '+905557776655', did: w.did, agent: '101' });
      await call.ring();
      await call.answer(2);
      await call.end(20);
      const id = await callId(w, call.sid);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'wrap_up' });
      const mention = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { kind: 'user', id: w.userId } }] }] };
      expect(code(await w.agent.c.post(`/v1/calls/${id}/wrap-up`, { dispositionCode: 'wrong_number', note: mention }))).toBe('VALIDATION_FAILED');
      await sql(`UPDATE agent_states SET since = now() - interval '10 minutes' WHERE tenant_id = $1`, [w.tenantId]);
      expect(await h.app.get(CallCenterService).wrapUpTimers()).toBeGreaterThanOrEqual(1);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'ready' });
    } finally {
      await w.sim.close();
    }
  });
});

describe('recordings (CC-12, AC-G7-8, SCN-09)', () => {
  it('stored encrypted; listening needs the policy and the call in scope; every link is audited; PCI pause; retention', async () => {
    const w = await setup();
    try {
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      await call.ring();
      await call.answer(3);
      const id = await callId(w, call.sid);
      // PCI: the agent pauses the recording of their live call; the PBX is told.
      expect(ok(await w.agent.c.post(`/v1/calls/${id}/recording/pause`))).toEqual({ paused: true });
      expect(ok(await w.agent.c.get(`/v1/calls/${id}`))).toMatchObject({ recordingPaused: true });
      expect(ok(await w.agent.c.post(`/v1/calls/${id}/recording/resume`))).toEqual({ paused: false });
      expect(posts(w, '/Recording')).toEqual([{ Action: 'pause' }, { Action: 'resume' }]);
      expect((await w.c.post(`/v1/calls/${id}/recording/pause`)).status).toBe(404);
      await call.end(30);
      expect(code(await w.agent.c.post(`/v1/calls/${id}/recording/pause`))).toBe('CALL_NOT_ACTIVE');

      const audio = Buffer.from('ID3 gizli ses kaydı');
      const rec = await call.recorded(audio, 33);
      expect(rec.status).toBe(202);
      const [row] = await sql(`SELECT id::text, status, size_bytes::int AS size, storage_key FROM call_recordings WHERE tenant_id = $1`, [w.tenantId]);
      expect(row).toMatchObject({ status: 'stored', size: audio.length });
      // Object storage holds only ciphertext.
      const storage = h.app.get<ObjectStorage | null>(STORAGE);
      const chunks: Buffer[] = [];
      for await (const c of await storage!.stream(String(row?.storage_key))) chunks.push(Buffer.from(c));
      const stored = Buffer.concat(chunks);
      expect(stored.includes(audio)).toBe(false);
      expect(stored.length).toBeGreaterThan(audio.length);

      // Policy off (the default): the recording does not exist for anyone.
      expect((await w.c.get(`/v1/calls/${id}/recordings`)).status).toBe(404);
      expect((await w.agent.c.get(`/v1/calls/${id}/recordings`)).status).toBe(404);
      await setConfig(w, 'call_center.recording_policy', { record: true, announce: true, retentionDays: 30, listenTeam: true, listenOwn: false });
      const list = ok(await w.c.get(`/v1/calls/${id}/recordings`)).data as Json[];
      expect(list).toEqual([expect.objectContaining({ id: row?.id, status: 'stored', durationSec: 33, pauses: [expect.objectContaining({ to: expect.any(String) })] })]);
      // The agent listens to their own calls only when that policy is on too (SCN-09: otherwise 404).
      expect((await w.agent.c.get(`/v1/calls/${id}/recordings`)).status).toBe(404);

      const link = ok(await w.c.post(`/v1/recordings/${String(row?.id)}/listen`));
      const anon = new Client(h.app);
      const played = await anon.raw('GET', String(link.url));
      expect(played.statusCode).toBe(200);
      expect(played.headers['content-type']).toContain('audio/mpeg');
      expect(Buffer.from(played.rawPayload).equals(audio)).toBe(true);
      const accessed = await sql(`SELECT actor_id::text AS actor FROM audit_log WHERE tenant_id = $1 AND action = 'recording.accessed'`, [w.tenantId]);
      expect(accessed).toEqual([{ actor: w.userId }]);
      // A forged or foreign token reaches nothing.
      const [payload] = String(link.url).split('token=')[1]?.split('.') ?? [];
      expect((await anon.raw('GET', `/v1/recordings/${String(row?.id)}/audio?token=${payload ?? ''}.AAAA`)).statusCode).toBe(404);
      expect((await anon.raw('GET', `/v1/recordings/${String(row?.id)}/audio`)).statusCode).toBe(404);

      await setConfig(w, 'call_center.recording_policy', { record: true, announce: true, retentionDays: 30, listenTeam: true, listenOwn: true });
      expect((ok(await w.agent.c.get(`/v1/calls/${id}/recordings`)).data as Json[])).toHaveLength(1);
      const other = await member(w.c, 'call_agent');
      expect((await other.c.get(`/v1/calls/${id}/recordings`)).status).toBe(404);

      // Past its retention it is deleted from storage; the row stays as proof.
      await sql(`UPDATE call_recordings SET delete_after = now() - interval '1 minute' WHERE tenant_id = $1`, [w.tenantId]);
      await h.app.get(RecordingsService).sweep();
      expect((await sql(`SELECT status, storage_key FROM call_recordings WHERE tenant_id = $1`, [w.tenantId]))[0]).toEqual({ status: 'deleted', storage_key: null });
      expect((await anon.raw('GET', String(link.url))).statusCode).toBe(404);
    } finally {
      await w.sim.close();
    }
  });

  it('slow recording transfers do not hold the slots of a tenant\'s live call events (PR #40)', async () => {
    const w = await setup();
    const recordings = h.app.get(RecordingsService);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slow = vi.spyOn(recordings, 'fetchSafely').mockImplementation(() => held);
    try {
      // More recordings in transfer than the tenant's event slots (TELEPHONY_TENANT_CONCURRENCY, 4).
      const ended = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      const transfers = Array.from({ length: 6 }, () => ended.recorded(Buffer.from('ses'), 5));
      await vi.waitFor(async () => {
        expect(await sql(`SELECT count(*)::int AS n FROM call_recordings WHERE tenant_id = $1`, [w.tenantId])).toEqual([{ n: 6 }]);
      });
      // A new call still rings through while every transfer waits.
      const live = w.sim.incoming({ from: '+905321114455', did: w.did, agent: '101' });
      expect(await Promise.race([live.ring(), new Promise((r) => setTimeout(() => r('blocked'), 5000))])).toEqual([202]);
      expect(await callId(w, live.sid)).toMatch(/^[0-9a-f-]{36}$/);
      release();
      expect((await Promise.all(transfers)).map((t) => t.status)).toEqual(Array(6).fill(202));
    } finally {
      release();
      slow.mockRestore();
      await w.sim.close();
    }
  });
});

describe('live monitoring (CC-13, SCN-10)', () => {
  it('only with the policy on; the agent is told, the session is audited; the board shows it', async () => {
    const w = await setup();
    try {
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      await call.ring();
      await call.answer(3);
      const id = await callId(w, call.sid);
      const off = await w.c.post(`/v1/calls/${id}/monitor`, { mode: 'listen' });
      expect(off.status).toBe(403);
      expect((ok(await w.c.get('/v1/call-center/agents')).monitorModes)).toEqual([]);

      await setConfig(w, 'call_center.monitoring_policy', { enabled: true, notifyAgent: true });
      expect(ok(await w.c.post(`/v1/calls/${id}/monitor`, { mode: 'whisper' }), 201)).toMatchObject({ callId: id, mode: 'whisper' });
      expect(posts(w, '/Monitor')).toEqual([{ Mode: 'whisper', Extension: '200' }]);
      const notice = await sql(`SELECT payload FROM outbox_events WHERE tenant_id = $1 AND type = 'call.monitored'`, [w.tenantId]);
      expect(notice[0]?.payload).toMatchObject({ callId: id, userIds: [w.agent.userId], mode: 'whisper' });
      const audited = await sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'call.monitored'`, [w.tenantId]);
      expect(audited[0]?.details).toMatchObject({ mode: 'whisper', agentId: w.agent.userId });

      const board = ok(await w.c.get('/v1/call-center/agents'));
      expect(board.monitorModes).toEqual(['listen', 'whisper', 'barge']);
      const row = (board.data as Json[]).find((r) => (r.user as Json).id === w.agent.userId);
      expect(row).toMatchObject({ state: 'on_call', call: { id, status: 'answered', monitoredBy: [{ id: w.userId }] } });
      // A call agent may not monitor; their board (own queue scope) shows only themselves.
      expect((await w.agent.c.post(`/v1/calls/${id}/monitor`, { mode: 'listen' })).status).toBe(403);
      expect((ok(await w.agent.c.get('/v1/call-center/agents')).data as Json[]).map((r) => (r.user as Json).id)).toEqual([w.agent.userId]);

      await call.end(20);
      expect(code(await w.c.post(`/v1/calls/${id}/monitor`, { mode: 'listen' }))).toBe('CALL_NOT_ACTIVE');
    } finally {
      await w.sim.close();
    }
  });
});

describe('chaos: lost connection, manual mode, reconciliation (CC-21, AC-G7-7)', () => {
  it('events lost while the PBX is unreachable are completed from its CDR on reconnect; manual calls are joined', async () => {
    const w = await setup();
    const reconcile = h.app.get(ReconcileService);
    try {
      const contact = ok(await w.c.post('/v1/contacts', { firstName: 'Ece', lastName: 'Yıldız', segments: ['b2b'], ownerUserId: w.agent.userId, contactPoints: [{ kind: 'phone', value: '+905321119999' }] }), 201);
      await reconcile.check(w.tenantId, w.providerId);
      expect(code(await w.agent.c.post('/v1/calls/manual', { direction: 'in', number: '+905321119999', startedAt: new Date().toISOString(), durationSec: 60, dispositionCode: 'sale' }))).toBe('MANUAL_MODE_OFF');

      // 1: rings, then the connection drops: its answer and end are lost.
      const first = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      await first.ring();
      w.sim.offline = true;
      expect(await first.answer(3)).toEqual([0]);
      await first.end(50);
      await reconcile.check(w.tenantId, w.providerId);
      expect(ok(await w.agent.c.get(`${T}/status`))).toMatchObject({ manualMode: true, providers: [{ connection: 'lost' }] });
      const lost = await sql(`SELECT payload FROM outbox_events WHERE tenant_id = $1 AND type = 'telephony.connection_lost'`, [w.tenantId]);
      expect((lost[0]?.payload as Json).userIds).toEqual(expect.arrayContaining([w.agent.userId]));

      // 2: a whole call during the outage, logged by hand by the agent.
      const second = w.sim.incoming({ from: '+905321119999', did: w.did, agent: '101' });
      await second.ring();
      await second.answer(2);
      await second.end(70);
      const started = second.cdr()?.StartTime ?? '';
      const manual = ok(await w.agent.c.post('/v1/calls/manual', {
        direction: 'in', number: '0532 111 99 99', related: { type: 'contact', id: contact.id }, startedAt: new Date(Date.parse(started) + 30_000).toISOString(), durationSec: 65,
        dispositionCode: 'sale', note: note('Elle kaydedildi'),
      }), 201);
      expect(manual).toMatchObject({ source: 'manual', status: 'ended', wrapUp: { code: 'sale' }, related: { id: contact.id } });
      // 3: a call nobody logged.
      const third = w.sim.incoming({ from: '+905557770000', did: w.did, agent: '101' });
      await third.ring();
      await third.end(15, 'no-answer');

      // Back: the reconnect reconciles the gap at once.
      w.sim.offline = false;
      await reconcile.check(w.tenantId, w.providerId);
      expect(ok(await w.agent.c.get(`${T}/status`))).toMatchObject({ manualMode: false, providers: [{ connection: 'connected' }] });
      const runs = ok(await w.c.get(`${T}/reconciliations`)).data as Json[];
      expect(runs[0]).toMatchObject({ trigger: 'reconnect', cdrCount: 3, createdCalls: 1, completedCalls: 1, mergedManual: 1, error: null });
      const rows = await sql(`SELECT provider_call_id, status, cause, source, talk_sec, disposition_code, reconciled_at IS NOT NULL AS reconciled FROM calls WHERE tenant_id = $1 ORDER BY created_at`, [w.tenantId]);
      expect(rows).toEqual([
        { provider_call_id: first.sid, status: 'ended', cause: 'completed', source: 'webhook', talk_sec: 50, disposition_code: null, reconciled: true },
        { provider_call_id: second.sid, status: 'ended', cause: 'completed', source: 'manual', talk_sec: 70, disposition_code: 'sale', reconciled: true },
        { provider_call_id: third.sid, status: 'ended', cause: 'no_answer', source: 'reconciliation', talk_sec: null, disposition_code: null, reconciled: true },
      ]);
      // The hand-logged call is on the timeline once.
      expect((ok(await w.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log')).toHaveLength(1);
      // A rerun adds nothing.
      const again = ok(await w.c.post(`${T}/providers/${w.providerId}/reconcile`));
      expect(again).toMatchObject({ trigger: 'manual', createdCalls: 0, completedCalls: 0, mergedManual: 0 });
      expect(await sql(`SELECT count(*)::int AS n FROM calls WHERE tenant_id = $1`, [w.tenantId])).toEqual([{ n: 3 }]);
      expect((await w.agent.c.post(`${T}/providers/${w.providerId}/reconcile`)).status).toBe(403);
    } finally {
      await w.sim.close();
    }
  });
});

describe('review fixes (PR #29)', () => {
  it('a PBX busy report keeps the call; two wrap-ups at once make one; a recording before its call is kept; an open call stays in the CDR window', async () => {
    const w = await setup();
    const reconcile = h.app.get(ReconcileService);
    try {
      // Busy from the PBX while on the call: the end still leads to wrap-up.
      ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      await call.ring();
      await call.answer(2);
      expect(await w.sim.agentStatus('101', 'busy')).toBe(202);
      const id = await callId(w, call.sid);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'on_call', callId: id });
      await call.end(20);
      expect(ok(await w.agent.c.get('/v1/me/agent-state'))).toMatchObject({ state: 'wrap_up', callId: id });

      // Two wrap-ups at once: one outcome, one callback, the other is told.
      const due = new Date(Date.now() + 3600_000).toISOString();
      const body = { dispositionCode: 'interested', note: note('Aranacak'), callbackAt: due };
      const both = await Promise.all([w.agent.c.post(`/v1/calls/${id}/wrap-up`, body), w.agent.c.post(`/v1/calls/${id}/wrap-up`, body)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await sql(`SELECT count(*)::int AS n FROM callbacks WHERE tenant_id = $1`, [w.tenantId])).toEqual([{ n: 1 }]);

      // The recording callback comes before the call's events: kept, then stored once the call is known.
      const early = w.sim.incoming({ from: '+905321119999', did: w.did, agent: '101' });
      expect((await early.recorded(Buffer.from('erken kayit'), 10)).status).toBe(202);
      expect(await sql(`SELECT status, call_id FROM call_recordings WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, early.sid])).toEqual([{ status: 'pending', call_id: null }]);
      await early.ring();
      await early.answer(2);
      await early.end(10);
      await h.app.get(RecordingsService).sweep();
      const [rec] = await sql(`SELECT status, call_id::text AS call FROM call_recordings WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, early.sid]);
      expect(rec).toEqual({ status: 'stored', call: await callId(w, early.sid) });

      // A call that started 40 minutes ago and lost its end: still in the window after a recent reconciliation.
      const old = w.sim.incoming({ from: '+905557771111', did: w.did, agent: '101' }, Date.now() - 40 * 60_000);
      await old.ring();
      w.sim.offline = true;
      await old.answer(5);
      await old.end(60);
      w.sim.offline = false;
      await sql(`UPDATE telephony_providers SET last_reconciled_at = now() - interval '1 minute' WHERE id = $1`, [w.providerId]);
      const run = await reconcile.reconcile(w.tenantId, w.providerId, 'manual');
      expect(run.completed_calls).toBeGreaterThanOrEqual(1);
      expect((await sql(`SELECT status FROM calls WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, old.sid]))[0]).toEqual({ status: 'ended' });
    } finally {
      await w.sim.close();
    }
  });
});
