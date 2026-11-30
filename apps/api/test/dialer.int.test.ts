import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Simulator } from '@flexa/telephony';
import { DialerCampaignsService } from '../src/modules/dialer/campaigns.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11d (docs/p11-plan.md §24–25, CC-15, AC-G8-3): dialer campaigns. Preview and progressive modes over a dialer list;
// do-not-call, consent and calling hours are checked right before every call and a refused call never reaches the
// PBX; attempts follow the retry rule up to the limit; a Manager runs their team's campaigns only.

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const code = (r: Res): unknown => r.body.code;
const T = '/v1/telephony';
const D = '/v1/dialer';
let seq = 0;
const mobile = () => `+90533${String(1_000_000 + (process.pid % 900) * 1000 + (seq += 1)).padStart(7, '0')}`;
const didNo = () => `+90216${String(6_000_000 + (process.pid % 900) * 1000 + (seq += 1)).padStart(7, '0')}`;

async function member(admin: Client, role: string, teamId?: string, teamRole: 'member' | 'manager' = 'member') {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  if (teamId) ok(await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: teamRole }));
  return { c, userId };
}

/** A B2C workspace on a simulated PBX: a team with its Manager and an agent (extension 101), an agent outside it. */
async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'call_center', 'sales_b2c', 'dialer']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const team = String(ok(await admin.c.post('/v1/teams', { name: uniq('Arama ') }), 201).id);
  const mgr = await member(admin.c, 'manager', team, 'manager');
  const agent = await member(admin.c, 'call_agent', team);
  const outsider = await member(admin.c, 'call_agent');
  const credentials = { accountId: 'AC1', apiToken: uniq('tok') };
  const hook = new Client(h.app);
  let providerId = '';
  const post = async (body: string, headers: Record<string, string>) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status;
  const created = ok(await admin.c.post(`${T}/providers`, { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', ...credentials }), 201);
  providerId = String((created.provider as Json).id);
  const sim = new Simulator({ secret: String(created.webhookSecret), credentials, post });
  ok(await admin.c.req('PATCH', `${T}/providers/${providerId}`, { baseUrl: await sim.listen() }));
  ok(await admin.c.post(`${T}/numbers`, { providerId, number: didNo(), label: 'Kampanya' }), 201);
  ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '101', userId: agent.userId }));
  ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '102', userId: outsider.userId }));
  return { ...admin, team, mgr, agent, outsider, sim, providerId };
}
type W = Awaited<ReturnType<typeof setup>>;
const setConfig = async (w: W, key: string, value: Json) => {
  const cur = ok(await w.c.get(`/v1/config/${key}?scope=tenant`));
  return ok(await w.c.req('PUT', `/v1/config/${key}?scope=tenant`, { value }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const allDay = (w: W) => setConfig(w, 'call_center.calling_hours', { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' });
/** Calling hours that are certainly not now (yesterday's weekday only). */
const notNow = (w: W) => {
  const dow = ((new Date().getUTCDay() + 5) % 7) + 1;
  return setConfig(w, 'call_center.calling_hours', { days: [((dow + 4) % 7) + 1], from: '00:00', to: '00:01' });
};
/** A B2C customer of the agent, with phone consent unless told otherwise. */
async function customer(w: W, name: string, consent = true): Promise<{ id: string; phone: string }> {
  const phone = mobile();
  const r = ok(await w.c.post('/v1/contacts', { firstName: name, lastName: 'Müşteri', segments: ['b2c'], ownerUserId: w.agent.userId, contactPoints: [{ kind: 'phone', value: phone }] }), 201);
  const id = String(r.id);
  ok(await w.c.req('PUT', `/v1/sales/b2c/customers/${id}/profile`, { preferredChannel: null, language: null, tags: ['kampanya'] }, { 'if-match': '"0"' }));
  if (consent) ok(await w.c.post(`/v1/sales/b2c/customers/${id}/consents`, { channel: 'phone', status: 'granted', source: 'web_form', evidence: 'Form' }));
  return { id, phone };
}
const originated = (w: W) => w.sim.commands.filter((x) => x.method === 'POST' && x.path.endsWith('/Calls')).length;
const entryOf = async (campaignId: unknown, contactId: string) =>
  (await sql(`SELECT status, attempts, skip_reason, last_outcome, call_id::text AS call FROM dialer_entries WHERE campaign_id = $1 AND contact_id = $2`, [campaignId, contactId]))[0] as Json;
const endCall = (callId: unknown, answered: boolean, cause = 'no_answer') => sql(
  `UPDATE calls SET status = 'ended', answered_at = ${answered ? 'now()' : 'NULL'}, ended_at = now(), cause = $2 WHERE id = $1`, [callId, answered ? 'completed' : cause]);

describe('dialer campaigns (CC-15, AC-G8-3)', () => {
  it('preview: DNC, withdrawn consent and calling hours are checked at the call; retries up to the limit; the campaign finishes', async () => {
    const w = await setup();
    try {
      await allDay(w);
      const a = await customer(w, 'Ayla');
      const b = await customer(w, 'Bora');
      const c = await customer(w, 'Cem');
      await customer(w, 'Dila', false);
      const e = await customer(w, 'Ece');
      ok(await w.c.post('/v1/telephony/dnc', { number: e.phone, reason: 'İstemiyor' }), 201);
      const list = ok(await w.c.post(`${D}/lists`, { name: 'Kampanya listesi', segment: 'b2c', tags: ['kampanya'], teamId: w.team }), 201);

      // A Manager: their team's list and agents only.
      expect(code(await w.mgr.c.post(`${D}/campaigns`, { name: 'Dış', listId: list.id, mode: 'preview', agentIds: [w.outsider.userId] }))).toBe('FORBIDDEN');
      const camp = ok(await w.mgr.c.post(`${D}/campaigns`, { name: 'Yaz kampanyası', listId: list.id, mode: 'preview', agentIds: [w.agent.userId], maxAttempts: 2, retry: { busy: 1, noAnswer: 1, failed: 1 } }), 201);
      expect(camp).toMatchObject({ status: 'draft', mode: 'preview', maxAttempts: 2, agents: [{ id: w.agent.userId }] });
      expect((await w.agent.c.get(`${D}/campaigns`)).status).toBe(403);
      // Only callable contacts are queued: no consent (Dila) and DNC (Ece) never are.
      const started = ok(await w.mgr.c.post(`${D}/campaigns/${String(camp.id)}/start`));
      expect(started).toMatchObject({ status: 'running', stats: { total: 3, pending: 3 } });
      expect(code(await w.mgr.c.post(`${D}/campaigns/${String(camp.id)}/start`))).toBe('CAMPAIGN_STATE');

      expect((ok(await w.agent.c.get(`${D}/my-campaigns`)).data as Json[]).map((x) => x.id)).toEqual([camp.id]);
      expect((await w.outsider.c.post(`${D}/campaigns/${String(camp.id)}/next`)).status).toBe(404);

      // The order is the queue's; collect who comes when.
      const nextEntry = async () => (ok(await w.agent.c.post(`${D}/campaigns/${String(camp.id)}/next`)).entry as Json | null);
      const first = await nextEntry();
      expect(first).toMatchObject({ status: 'reserved', attempts: 0, segment: 'b2c' });
      expect((await nextEntry())?.id).toBe(first?.id);
      const byId = new Map([[a.id, a], [b.id, b], [c.id, c]]);
      const who = (x: Json | null) => byId.get(String((x?.contact as Json).id));
      const sent = originated(w);

      // 1: consent withdrawn since queueing → refused, left out for good, nothing sent to the PBX.
      ok(await w.c.post(`/v1/sales/b2c/customers/${String(who(first)?.id)}/consents`, { channel: 'phone', status: 'withdrawn', source: 'phone', evidence: 'Aradı' }));
      expect(code(await w.agent.c.post(`${D}/entries/${String(first?.id)}/dial`))).toBe('CONSENT_REQUIRED');
      expect(await entryOf(camp.id, String(who(first)?.id))).toMatchObject({ status: 'skipped', skip_reason: 'no_consent', attempts: 0 });
      // 2: put on the DNC list since → refused for good.
      const second = await nextEntry();
      ok(await w.c.post('/v1/telephony/dnc', { number: who(second)?.phone, reason: 'Şikâyet' }), 201);
      expect(code(await w.agent.c.post(`${D}/entries/${String(second?.id)}/dial`))).toBe('DNC_LISTED');
      expect(await entryOf(camp.id, String(who(second)?.id))).toMatchObject({ status: 'skipped', skip_reason: 'dnc' });
      // 3: outside the calling hours → not now; it waits.
      const third = await nextEntry();
      await notNow(w);
      expect(code(await w.agent.c.post(`${D}/entries/${String(third?.id)}/dial`))).toBe('OUTSIDE_CALLING_HOURS');
      expect(await entryOf(camp.id, String(who(third)?.id))).toMatchObject({ status: 'pending', attempts: 0 });
      expect(originated(w)).toBe(sent);
      expect(await sql(`SELECT 1 FROM calls WHERE tenant_id = $1 AND source = 'dialer'`, [w.tenantId])).toHaveLength(0);

      // Within the hours: the call goes out.
      await allDay(w);
      const again = await nextEntry();
      expect(again?.id).toBe(third?.id);
      // Two clicks at once: one call goes out, the other finds the contact no longer held.
      const both = await Promise.all([w.agent.c.post(`${D}/entries/${String(again?.id)}/dial`), w.agent.c.post(`${D}/entries/${String(again?.id)}/dial`)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(both.find((r) => r.status === 409)?.body.code).toBe('ENTRY_NOT_RESERVED');
      expect(both.find((r) => r.status === 200)?.body).toMatchObject({ status: 'calling', attempts: 1 });
      expect(originated(w)).toBe(sent + 1);
      const call1 = (await entryOf(camp.id, String(who(third)?.id))).call;
      expect(await sql(`SELECT source, related_id::text AS rel, agent_user_id::text AS agent FROM calls WHERE id = $1`, [call1])).toEqual([{ source: 'dialer', rel: who(third)?.id, agent: w.agent.userId }]);

      // Paused meanwhile: the call that was out is still recorded (the job looks at it), nothing new is called.
      const pace = h.app.get(DialerCampaignsService);
      ok(await w.mgr.c.post(`${D}/campaigns/${String(camp.id)}/pause`));
      await endCall(call1, false);
      await pace.tick();
      // No answer → again after the rule's minute; at the limit (2) it fails; the campaign then finishes.
      expect(await entryOf(camp.id, String(who(third)?.id))).toMatchObject({ status: 'pending', attempts: 1, last_outcome: 'no_answer' });
      ok(await w.mgr.c.post(`${D}/campaigns/${String(camp.id)}/start`));
      expect(await nextEntry()).toBeNull();
      await sql(`UPDATE dialer_entries SET next_at = now() WHERE campaign_id = $1`, [camp.id]);
      const retry = await nextEntry();
      ok(await w.agent.c.post(`${D}/entries/${String(retry?.id)}/dial`));
      await endCall((await entryOf(camp.id, String(who(third)?.id))).call, false, 'busy');
      await pace.tickCampaign(w.tenantId, String(camp.id));
      expect(await entryOf(camp.id, String(who(third)?.id))).toMatchObject({ status: 'failed', attempts: 2, last_outcome: 'busy' });

      const done = ok(await w.mgr.c.get(`${D}/campaigns/${String(camp.id)}`));
      expect(done).toMatchObject({ status: 'finished', stats: { total: 3, failed: 1, done: 0, attempts: 2, skipped: { dnc: 1, no_consent: 1, agent: 0, no_phone: 0 }, contactRate: 0 } });
      expect((done.stats as Json).perAgent).toEqual([expect.objectContaining({ user: expect.objectContaining({ id: w.agent.userId }), calls: 2, answered: 0 })]);
      expect(await sql(`SELECT 1 FROM outbox_events WHERE tenant_id = $1 AND type = 'dialer.campaign.finished'`, [w.tenantId])).toHaveLength(1);
      expect((await sql(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'dialer.%' ORDER BY at`, [w.tenantId])).map((x) => x.action))
        .toEqual(expect.arrayContaining(['dialer.campaign_created', 'dialer.campaign_started', 'dialer.entry_skipped', 'dialer.call_placed']));
    } finally {
      await w.sim.close();
    }
  });

  it('progressive: one call per ready agent, none while on a call or outside the hours; a checked-out contact is skipped', async () => {
    const w = await setup();
    try {
      await allDay(w);
      const f = await customer(w, 'Fırat');
      const g = await customer(w, 'Gül');
      const list = ok(await w.c.post(`${D}/lists`, { name: 'İlerlemeli', segment: 'b2c', tags: ['kampanya'], teamId: w.team }), 201);
      const camp = ok(await w.c.post(`${D}/campaigns`, { name: 'Otomatik', listId: list.id, mode: 'progressive', agentIds: [w.agent.userId], maxAttempts: 1 }), 201);
      expect(camp.retry).toEqual({ busy: 15, noAnswer: 120, failed: 30 });
      ok(await w.c.post(`${D}/campaigns/${String(camp.id)}/start`));
      expect(code(await w.agent.c.post(`${D}/campaigns/${String(camp.id)}/next`))).toBe('CAMPAIGN_STATE');
      const pace = h.app.get(DialerCampaignsService);

      // The agent is not ready: nothing is called.
      expect(await pace.tickCampaign(w.tenantId, String(camp.id))).toEqual({ settled: 0, placed: 0 });
      ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));
      // Outside the hours: nothing either.
      await notNow(w);
      expect((await pace.tickCampaign(w.tenantId, String(camp.id))).placed).toBe(0);
      await allDay(w);

      const sent = originated(w);
      expect((await pace.tickCampaign(w.tenantId, String(camp.id))).placed).toBe(1);
      expect(originated(w)).toBe(sent + 1);
      // On that call: no second one.
      expect((await pace.tickCampaign(w.tenantId, String(camp.id))).placed).toBe(0);
      const firstCall = (await sql(`SELECT e.contact_id::text AS contact, e.call_id::text AS call FROM dialer_entries e WHERE e.campaign_id = $1 AND e.status = 'calling'`, [camp.id]))[0] as Json;
      const other = firstCall.contact === f.id ? g : f;
      // Before the next call, the other contact goes on the DNC list: it is skipped, not called.
      ok(await w.c.post('/v1/telephony/dnc', { number: other.phone, reason: 'İstemiyor' }), 201);
      await endCall(firstCall.call, true);
      const after = await pace.tickCampaign(w.tenantId, String(camp.id));
      expect(after).toEqual({ settled: 1, placed: 0 });
      expect(originated(w)).toBe(sent + 1);
      expect(await entryOf(camp.id, String(firstCall.contact))).toMatchObject({ status: 'done', last_outcome: 'answered' });
      expect(await entryOf(camp.id, other.id)).toMatchObject({ status: 'skipped', skip_reason: 'dnc' });
      const final = ok(await w.c.get(`${D}/campaigns/${String(camp.id)}`));
      expect(final).toMatchObject({ status: 'finished', stats: { done: 1, answered: 1, contactRate: 100 } });
    } finally {
      await w.sim.close();
    }
  });

  it('nothing is called while the dialer is off; a call the PBX never reports again is recovered as failed', async () => {
    const w = await setup();
    try {
      await allDay(w);
      const k = await customer(w, 'Kaan');
      const list = ok(await w.c.post(`${D}/lists`, { name: 'Tek kişi', segment: 'b2c', tags: ['kampanya'], teamId: w.team }), 201);
      const camp = ok(await w.c.post(`${D}/campaigns`, { name: 'Kapalı modül', listId: list.id, mode: 'progressive', agentIds: [w.agent.userId], maxAttempts: 2, retry: { busy: 1, noAnswer: 1, failed: 1 } }), 201);
      ok(await w.c.post(`${D}/campaigns/${String(camp.id)}/start`));
      ok(await w.agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));
      const pace = h.app.get(DialerCampaignsService);
      ok(await w.c.post('/v1/modules/dialer/disable'));
      expect((await pace.tickCampaign(w.tenantId, String(camp.id))).placed).toBe(0);
      expect(originated(w)).toBe(0);
      ok(await w.c.post('/v1/modules/dialer/enable'));
      expect((await pace.tickCampaign(w.tenantId, String(camp.id))).placed).toBe(1);
      // The PBX took the command but never sent an event: still ringing after 15 minutes → a failed attempt.
      const out = await entryOf(camp.id, k.id);
      expect(out).toMatchObject({ status: 'calling', attempts: 1 });
      await sql(`UPDATE calls SET ringing_at = now() - interval '20 minutes', created_at = now() - interval '20 minutes' WHERE id = $1`, [out.call]);
      expect((await pace.tickCampaign(w.tenantId, String(camp.id))).settled).toBe(1);
      expect(await entryOf(camp.id, k.id)).toMatchObject({ status: 'pending', attempts: 1, last_outcome: 'failed' });
    } finally {
      await w.sim.close();
    }
  });
});
