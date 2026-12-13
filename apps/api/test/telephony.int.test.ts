import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Simulator } from '@flexa/telephony';
import { CallsService } from '../src/modules/telephony/calls.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P10a (docs/p10-plan.md §1–7): provider configuration, signed ingest with DID routing (AC-G7-3), duplicate and
// out-of-order events (AC-G7-2), permission-aware screen pop (AC-G7-4, SCN-03/04), click-to-call checks (AC-G7-5, SCN-19).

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
const T = '/v1/telephony';
let didSeq = 0;
const newDid = () => `+90212${String(3_000_000 + process.pid % 1000 * 1000 + (didSeq += 1)).padStart(7, '0')}`;

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId };
}

/** A workspace with a provider on the simulator, one DID, an agent on extension 101. */
async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'call_center']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const agent = await member(admin.c, 'call_agent');
  const credentials = { accountId: 'AC1', apiToken: uniq('tok') };
  const hook = new Client(h.app);
  let providerId = '';
  const sim = new Simulator({
    secret: '', credentials,
    post: async (body, headers) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status,
  });
  const baseUrl = await sim.listen();
  const created = ok(await admin.c.post(`${T}/providers`, { kind: 'webhook_ccaas', name: 'Bulut santral', baseUrl, ...credentials }), 201);
  providerId = String((created.provider as Json).id);
  const secret = String(created.webhookSecret);
  const signed = new Simulator({ secret, credentials, post: async (body, headers) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status });
  const did = newDid();
  ok(await admin.c.post(`${T}/numbers`, { providerId, number: did, label: 'Ana hat' }), 201);
  ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '101', userId: agent.userId }));
  return { ...admin, agent, sim: signed, rawSim: sim, providerId, secret, did, hook };
}
type W = Awaited<ReturnType<typeof setup>>;
const calls = (w: W) => sql(`SELECT id::text, status, cause, direction, talk_sec, held_sec, agent_user_id::text AS agent, related_id::text AS related FROM calls WHERE tenant_id = $1 ORDER BY created_at`, [w.tenantId]);

describe('telephony configuration (CC-03)', () => {
  it('only an Admin configures; the secret shows once; a DID belongs to one workspace; the connection test', async () => {
    const w = await setup();
    try {
      expect((await w.agent.c.get(`${T}/config`)).status).toBe(403);
      const cfg = ok(await w.c.get(`${T}/config`));
      expect(cfg).toMatchObject({ numbers: [{ e164: w.did, label: 'Ana hat' }], extensions: [{ extension: '101', user: { id: w.agent.userId } }] });
      expect(JSON.stringify(cfg)).not.toContain(w.secret);
      expect(ok(await w.c.post(`${T}/providers/${w.providerId}/test`))).toEqual({ ok: true, error: null });
      ok(await w.c.req('PATCH', `${T}/providers/${w.providerId}`, { apiToken: 'wrong' }));
      expect(ok(await w.c.post(`${T}/providers/${w.providerId}/test`))).toMatchObject({ ok: false });
      // The same DID in another workspace: taken, without saying whose.
      const other = await setup();
      try {
        const r = await other.c.post(`${T}/numbers`, { providerId: other.providerId, number: w.did });
        expect(r.body.code).toBe('NUMBER_TAKEN');
        expect(JSON.stringify(r.body)).not.toContain(w.tenantId);
      } finally {
        await other.rawSim.close();
      }
      const audits = await sql(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'telephony.%' ORDER BY at`, [w.tenantId]);
      expect(audits.map((a) => a.action)).toEqual(['telephony.provider_created', 'telephony.number_added', 'telephony.extension_set', 'telephony.provider_updated']);
    } finally {
      await w.rawSim.close();
    }
  });
});

describe('ingest (AC-G7-2, AC-G7-3)', () => {
  it('signature, freshness and the IP allow list are required', async () => {
    const w = await setup();
    try {
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      const e = call.event('ringing', 0);
      expect(await w.rawSim.deliver(e)).toBe(401);
      expect(await w.sim.deliver(e, { secret: 'not-the-secret' })).toBe(401);
      expect(await w.sim.deliver(e, { at: Math.floor(Date.now() / 1000) - 600 })).toBe(401);
      expect((await w.hook.req('POST', `${T}/webhooks/00000000-0000-4000-8000-000000000000`, JSON.stringify(e), { 'content-type': 'application/json' })).status).toBe(404);
      ok(await w.c.req('PATCH', `${T}/providers/${w.providerId}`, { ipAllowlist: ['10.0.0.0/8'] }));
      expect(await w.sim.deliver(e)).toBe(403);
      ok(await w.c.req('PATCH', `${T}/providers/${w.providerId}`, { ipAllowlist: [] }));
      expect(await w.sim.deliver(e)).toBe(202);
      expect(await calls(w)).toHaveLength(1);
    } finally {
      await w.rawSim.close();
    }
  });

  it('the DID decides the tenant; a tenant id in the body does nothing (AC-G7-3)', async () => {
    const w = await setup();
    const b = await setup();
    try {
      // Provider of A, a forged tenant id of B in the body: the call is A's.
      const forged = { ...w.sim.incoming({ from: '+905321112233', did: w.did }).event('ringing', 0), tenantId: b.tenantId, tenant_id: b.tenantId };
      expect(await w.sim.deliver(forged)).toBe(202);
      expect(await calls(w)).toHaveLength(1);
      expect(await calls(b)).toHaveLength(0);
      // A's provider announcing a call to B's DID: routed nowhere.
      expect(await w.sim.deliver(w.sim.incoming({ from: '+905321112233', did: b.did }).event('ringing', 0))).toBe(202);
      expect(await w.sim.deliver(w.sim.incoming({ from: '+905321112233', did: '+902129999999' }).event('ringing', 0))).toBe(202);
      expect(await calls(w)).toHaveLength(1);
      expect(await calls(b)).toHaveLength(0);
      const unrouted = await sql(`SELECT reason FROM telephony_unrouted_events WHERE provider_id = $1 ORDER BY received_at`, [w.providerId]);
      expect(unrouted.map((u) => u.reason)).toEqual(['did_of_other_tenant', 'unknown_did']);
    } finally {
      await w.rawSim.close();
      await b.rawSim.close();
    }
  });

  it('duplicates and out-of-order events give one call in the right state; the timeline gets it once', async () => {
    const w = await setup();
    try {
      const contact = ok(await w.c.post('/v1/contacts', { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], contactPoints: [{ kind: 'phone', value: '0532 111 22 33' }] }), 201);
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101', queue: 'satis' });
      const [ring, answer, hold, resume, end] = [call.event('ringing', 0), call.event('in-progress', 5), call.event('on-hold', 20), call.event('resumed', 10), call.event('completed', 30)];
      for (const e of [end, ring, end, hold, answer, ring, resume, answer]) expect(await w.sim.deliver(e)).toBe(202);
      const rows = await calls(w);
      expect(rows).toEqual([{ id: expect.any(String), status: 'ended', cause: 'completed', direction: 'in', talk_sec: 50, held_sec: 10, agent: w.agent.userId, related: contact.id }]);
      const stored = await sql(`SELECT count(*)::int AS n FROM call_events WHERE tenant_id = $1`, [w.tenantId]);
      expect(stored[0]?.n).toBe(5);
      const timeline = (ok(await w.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log');
      expect(timeline).toHaveLength(1);
      expect(timeline[0]?.data).toMatchObject({ direction: 'in', cause: 'completed', talkSec: 50, heldSec: 10 });
      const events = await sql(`SELECT type, payload FROM outbox_events WHERE tenant_id = $1 AND type LIKE 'call.%' ORDER BY id`, [w.tenantId]);
      expect(events.map((e) => e.type)).toEqual(['call.ended']);
      expect((events[0]?.payload as Json).userIds).toEqual([w.agent.userId]);
      // The agent sees their call; another agent does not.
      expect((ok(await w.agent.c.get('/v1/calls')).data as Json[])).toHaveLength(1);
      const other = await member(w.c, 'call_agent');
      expect((ok(await other.c.get('/v1/calls')).data as Json[])).toHaveLength(0);
    } finally {
      await w.rawSim.close();
    }
  });
});

describe('lost events', () => {
  it('a call whose answer never arrives is held back from the timeline, then logged by the sweep', async () => {
    const w = await setup();
    try {
      const contact = ok(await w.c.post('/v1/contacts', { firstName: 'Ece', lastName: 'Yıldız', segments: ['b2b'], contactPoints: [{ kind: 'phone', value: '+905321119999' }] }), 201);
      const call = w.sim.incoming({ from: '+905321119999', did: w.did, agent: '101' });
      const [ring, , end] = [call.event('ringing', 0), call.event('in-progress', 4), call.event('completed', 60)];
      for (const e of [ring, end]) expect(await w.sim.deliver(e)).toBe(202);
      const log = async () => (ok(await w.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log');
      expect(await log()).toHaveLength(0);
      await sql(`UPDATE calls SET ended_at = now() - interval '10 minutes' WHERE tenant_id = $1`, [w.tenantId]);
      await h.app.get(CallsService).retryPending();
      expect(await log()).toHaveLength(1);
      await h.app.get(CallsService).retryPending();
      expect(await log()).toHaveLength(1);
    } finally {
      await w.rawSim.close();
    }
  });

  it('a hold reported after the end changes the timeline entry; it stays one entry', async () => {
    const w = await setup();
    try {
      const contact = ok(await w.c.post('/v1/contacts', { firstName: 'Can', lastName: 'Er', segments: ['b2b'], contactPoints: [{ kind: 'phone', value: '+905321118888' }] }), 201);
      const call = w.sim.incoming({ from: '+905321118888', did: w.did, agent: '101' });
      const [ring, answer, hold, resume, end] = [call.event('ringing', 0), call.event('in-progress', 5), call.event('on-hold', 20), call.event('resumed', 10), call.event('completed', 30)];
      for (const e of [ring, answer, end]) expect(await w.sim.deliver(e)).toBe(202);
      const log = async () => (ok(await w.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log');
      expect((await log())[0]?.data).toMatchObject({ heldSec: 0 });
      for (const e of [hold, resume]) expect(await w.sim.deliver(e)).toBe(202);
      const after = await log();
      expect(after).toHaveLength(1);
      expect(after[0]?.data).toMatchObject({ heldSec: 10, talkSec: 50 });
    } finally {
      await w.rawSim.close();
    }
  });

  it('a call that ended unknown goes on the timeline when the agent links its customer, once', async () => {
    const w = await setup();
    try {
      const call = w.sim.incoming({ from: '+905557776655', did: w.did, agent: '101' });
      await call.ring();
      await call.answer(3);
      await call.end(40);
      const [c] = await calls(w);
      const contact = ok(await w.agent.c.post('/v1/contacts', { firstName: 'Yeni', lastName: 'Arayan', segments: ['b2b'], contactPoints: [{ kind: 'phone', value: '+905557776655' }] }), 201);
      const log = async () => (ok(await w.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log');
      expect(await log()).toHaveLength(0);
      ok(await w.agent.c.put(`/v1/calls/${String(c?.id)}/related`, { type: 'contact', id: contact.id }));
      expect(await log()).toHaveLength(1);
      expect((await log())[0]?.data).toMatchObject({ cause: 'completed', talkSec: 40 });
      ok(await w.agent.c.put(`/v1/calls/${String(c?.id)}/related`, { type: 'contact', id: contact.id }));
      expect(await log()).toHaveLength(1);
    } finally {
      await w.rawSim.close();
    }
  });
});

describe('screen pop (CC-04, CC-05, AC-G7-4)', () => {
  it('an agent without the caller’s segment sees an unknown caller; one with it sees the record and its segments', async () => {
    const w = await setup();
    try {
      // The agent's own customer (call agents read their own records, A08).
      ok(await w.c.post('/v1/contacts', { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], ownerUserId: w.agent.userId, contactPoints: [{ kind: 'phone', value: '+905321112233' }] }), 201);
      ok(await w.c.put(`/v1/users/${w.agent.userId}/segments`, { segments: [{ segment: 'b2c' }] }));
      const call = w.sim.incoming({ from: '+905321112233', did: w.did, agent: '101' });
      await call.ring();
      const [c] = await calls(w);
      const events = await sql(`SELECT type FROM outbox_events WHERE tenant_id = $1 AND type = 'call.ringing'`, [w.tenantId]);
      expect(events).toHaveLength(1);
      // SCN-03: nothing about the B2B record leaks to the B2C agent.
      const pop = ok(await w.agent.c.get(`/v1/calls/${String(c?.id)}/screen-pop`));
      expect(pop).toMatchObject({ known: false, matches: [], call: { related: null } });
      expect(JSON.stringify(pop)).not.toMatch(/Deniz|Kara|b2b/);
      // The call itself is theirs (they took it), its customer is not shown.
      expect((ok(await w.agent.c.get('/v1/calls')).data as Json[]).map((x) => x.related)).toEqual([null]);
      // SCN-04: with both segments the same call opens the customer.
      ok(await w.c.put(`/v1/users/${w.agent.userId}/segments`, { segments: [{ segment: 'b2b' }, { segment: 'b2c' }] }));
      const both = ok(await w.agent.c.get(`/v1/calls/${String(c?.id)}/screen-pop`));
      expect(both).toMatchObject({ known: true, matches: [{ type: 'contact', name: 'Deniz Kara', segments: ['b2b'] }] });
      // An unknown number: unknown, for anyone.
      const stranger = w.sim.incoming({ from: '+905559998877', did: w.did, agent: '101' });
      await stranger.ring();
      const s = (await calls(w)).at(-1);
      expect(ok(await w.agent.c.get(`/v1/calls/${String(s?.id)}/screen-pop`))).toMatchObject({ known: false, matches: [] });
      // The contact's company shows only to whoever may read the account too (here the Admin's own account).
      const contactId = String((await sql(`SELECT id::text FROM contacts WHERE tenant_id = $1 AND first_name = 'Deniz'`, [w.tenantId]))[0]?.id);
      const account = ok(await w.c.post('/v1/accounts', { name: 'Gizli Holding', segments: ['b2b'] }), 201);
      ok(await w.c.put(`/v1/contacts/${contactId}/accounts/${String(account.id)}`, { role: 'decision_maker', isPrimary: true }));
      const hidden = ok(await w.agent.c.get(`/v1/calls/${String(c?.id)}/screen-pop`));
      expect(hidden).toMatchObject({ known: true, matches: [{ name: 'Deniz Kara', accountName: null }] });
      expect(JSON.stringify(hidden)).not.toContain('Gizli Holding');
      expect(ok(await w.c.get(`/v1/calls/${String(c?.id)}/screen-pop`))).toMatchObject({ matches: [{ accountName: 'Gizli Holding' }] });
    } finally {
      await w.rawSim.close();
    }
  });
});

describe('click-to-call (CC-06, AC-G7-5, SCN-19)', () => {
  it('do-not-call, consent and calling hours stop the call with the reason; otherwise the provider dials', async () => {
    const w = await setup();
    try {
      ok(await w.c.post('/v1/modules/sales_b2c/enable'));
      const b2c = ok(await w.agent.c.post('/v1/contacts', { firstName: 'Elif', lastName: 'Demir', segments: ['b2c'], contactPoints: [{ kind: 'phone', value: '0532 444 55 66' }] }), 201);
      const point = String(((b2c.contactPoints as Json[])[0] as Json).id);
      const dial = (c: Client) => c.post('/v1/calls', { related: { type: 'contact', id: b2c.id }, contactPointId: point });
      const allDay = () => w.c.req('PUT', '/v1/config/call_center.calling_hours?scope=tenant', { value: { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' } }, { 'if-match': '0' });
      ok(await allDay());
      // SCN-19: no consent.
      const noConsent = await dial(w.agent.c);
      expect(noConsent.status).toBe(422);
      expect(noConsent.body).toMatchObject({ code: 'CONSENT_REQUIRED', reason: 'no_consent' });
      ok(await w.agent.c.post(`/v1/sales/b2c/customers/${String(b2c.id)}/consents`, { channel: 'phone', status: 'granted', source: 'phone' }));
      ok(await w.c.post(`${T}/dnc`, { number: '0532 444 55 66', reason: 'Müşteri istedi' }), 201);
      expect((await dial(w.agent.c)).body.code).toBe('DNC_LISTED');
      ok(await w.c.req('DELETE', `${T}/dnc/${encodeURIComponent('+905324445566')}`));
      // An empty window is refused; closed means: not today (yesterday only, in the workspace's time zone).
      const empty = await w.c.req('PUT', '/v1/config/call_center.calling_hours?scope=tenant', { value: { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' } }, { 'if-match': '1' });
      expect(empty.body).toMatchObject({ code: 'CONFIG_INVALID' });
      const yesterday = ((new Date(Date.now() + 3 * 3600_000).getUTCDay() + 5) % 7) + 1;
      ok(await w.c.req('PUT', '/v1/config/call_center.calling_hours?scope=tenant', { value: { days: [yesterday], from: '00:00', to: '00:01' } }, { 'if-match': '1' }));
      expect((await dial(w.agent.c)).body.code).toBe('OUTSIDE_CALLING_HOURS');
      ok(await w.c.req('PUT', '/v1/config/call_center.calling_hours?scope=tenant', { value: { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' } }, { 'if-match': '2' }));
      const placed = ok(await dial(w.agent.c), 201);
      expect(placed).toMatchObject({ direction: 'out', status: 'ringing', from: w.did, to: '+905324445566', source: 'click_to_call', agent: { id: w.agent.userId }, related: { type: 'contact', id: b2c.id } });
      const cmd = w.rawSim.commands.find((c) => c.method === 'POST');
      expect(cmd?.body).toMatchObject({ From: '101', CallerId: w.did, To: '+905324445566', Reference: placed.id });
      // A rep may not call unless the workspace allows it (A29 policy); someone without an extension gets the reason.
      const rep = await member(w.c, 'sales_rep');
      expect((await dial(rep.c)).status).toBe(403);
      const second = await member(w.c, 'call_agent');
      ok(await w.c.put(`/v1/users/${second.userId}/segments`, { segments: [{ segment: 'b2c' }] }));
      expect((await dial(second.c)).status).toBe(404);
    } finally {
      await w.rawSim.close();
    }
  });
});
