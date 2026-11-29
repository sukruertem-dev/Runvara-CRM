import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { AriSimulator } from '@flexa/telephony';
import { AriGatewayService } from '../src/modules/telephony/ari-gateway.service';
import { CallsService } from '../src/modules/telephony/calls.service';
import { TelephonyService } from '../src/modules/telephony/telephony.service';
import { DB, REDIS } from '../src/infra/tokens';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P10c (docs/p10-plan.md §22, CC-02, ADR-0027): Asterisk over ARI with the fake Asterisk. The gateway holds the event
// WebSocket (one process per provider, by lease); an inbound call pops the agent's screen, is recorded through the
// bridge, ends on the timeline and its recording is stored; click-to-call originates through ARI; a dropped
// connection is opened again; a second process does not connect while the first holds the lease.

let h: Harness;
let sim: AriSimulator;
beforeAll(async () => {
  h = await startHarness();
  sim = new AriSimulator();
  await sim.start();
});
afterAll(async () => {
  await h.app.get(AriGatewayService).onApplicationShutdown();
  await sim.stop();
  await h.close();
});

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const T = '/v1/telephony';
const DID = `+90216${String(5_000_000 + (process.pid % 900) * 1000).padStart(7, '0')}`;
async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId };
}

describe('Asterisk ARI (CC-02)', () => {
  it('inbound call: screen pop, hold, recording through the bridge, timeline; click-to-call; reconnect; one connection per provider', async () => {
    const admin = await signupAndLogin(h);
    for (const m of ['crm', 'call_center']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
    const agent = await member(admin.c, 'call_agent');
    const created = ok(await admin.c.post(`${T}/providers`, {
      kind: 'asterisk_ari', name: 'Asterisk', baseUrl: sim.url, accountId: sim.user, apiToken: sim.password,
      options: { appName: 'flexa', trunkPrefix: 'PJSIP/trunk', outboundContext: 'from-flexa', agentTech: 'PJSIP' },
    }), 201);
    const provider = created.provider as Json;
    const providerId = String(provider.id);
    expect(provider).toMatchObject({ kind: 'asterisk_ari', options: { appName: 'flexa', trunkPrefix: 'PJSIP/trunk' }, capabilities: { agentStateSync: false, cdrPull: false, recording: true } });
    expect(ok(await admin.c.post(`${T}/providers/${providerId}/test`))).toEqual({ ok: true, error: null });
    ok(await admin.c.post(`${T}/numbers`, { providerId, number: DID, label: 'Ana hat' }), 201);
    ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '101', userId: agent.userId }));
    ok(await admin.c.req('PUT', '/v1/config/call_center.recording_policy?scope=tenant', { value: { record: true, announce: true, retentionDays: 30, listenTeam: true, listenOwn: true } }, { 'if-match': '0' }));
    const contact = ok(await admin.c.post('/v1/contacts', { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], ownerUserId: agent.userId, contactPoints: [{ kind: 'phone', value: '+905321119988' }] }), 201);

    const gateway = h.app.get(AriGatewayService);
    await gateway.tick();
    await sim.waitForClients(1);
    expect(gateway.status()).toEqual([{ providerId, open: true }]);

    // Inbound: trunk → agent 101.
    // As Asterisk usually sends them: national forms (caller and DID).
    const call = sim.inbound('05321119988', `0${DID.slice(3)}`);
    call.ringAgent('101');
    const callRow = await until('the call ringing at the agent', async () => (await sql(`SELECT id::text, status FROM calls WHERE tenant_id = $1 AND provider_call_id = $2 AND agent_user_id = $3`, [admin.tenantId, call.linkedid, agent.userId]))[0]);
    const pop = ok(await agent.c.get(`/v1/calls/${String(callRow.id)}/screen-pop`));
    expect(pop).toMatchObject({ known: true, matches: [{ type: 'contact', id: contact.id, name: 'Deniz Kara' }] });
    call.answer('101');
    await until('answered', async () => (await sql(`SELECT 1 FROM calls WHERE id = $1 AND status = 'answered' AND agent_user_id = $2`, [callRow.id, agent.userId]))[0]);
    // The bridge is recorded under the call's name (policy `record`).
    await until('bridge recording', () => Promise.resolve(sim.recordings.get(`flexa-${call.linkedid}`)));
    call.hold();
    call.unhold();
    call.hangup(16);
    call.recorded(Buffer.from('RIFF-wav-audio'), 42);
    const ended = await until('ended', async () => (await sql(`SELECT status, cause, logged_at FROM calls WHERE id = $1 AND status = 'ended' AND logged_at IS NOT NULL`, [callRow.id]))[0]);
    expect(ended).toMatchObject({ status: 'ended', cause: 'completed' });
    const log = (ok(await admin.c.get(`/v1/contacts/${String(contact.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'call_log');
    expect(log).toHaveLength(1);
    const rec = await until('stored recording', async () => (await sql(`SELECT status, duration_sec FROM call_recordings WHERE tenant_id = $1 AND call_id = $2 AND status = 'stored'`, [admin.tenantId, callRow.id]))[0]);
    expect(rec).toMatchObject({ status: 'stored', duration_sec: 42 });

    // Click-to-call: ARI originates from the agent's phone; our call id is the channel id.
    ok(await admin.c.req('PUT', '/v1/config/call_center.calling_hours?scope=tenant', { value: { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' } }, { 'if-match': '0' }));
    const point = String(((contact.contactPoints as Json[])[0] as Json).id);
    const dialed = ok(await agent.c.post('/v1/calls', { related: { type: 'contact', id: contact.id }, contactPointId: point }), 201);
    const outId = String(dialed.id);
    const originate = sim.requests.find((r) => r.method === 'POST' && r.path === '/ari/channels' && r.query.channelId === outId);
    expect(originate?.query).toMatchObject({ endpoint: 'PJSIP/101', extension: '+905321119988', context: 'from-flexa', callerId: DID });
    const out = sim.callOf(outId);
    out?.answer('101');
    out?.hangup(16);
    await until('outbound ended', async () => (await sql(`SELECT 1 FROM calls WHERE id = $1 AND status = 'ended' AND answered_at IS NOT NULL`, [outId]))[0]);

    // A dropped connection is opened again.
    const before = sim.connects;
    sim.dropConnections();
    await until('reconnect', () => Promise.resolve(sim.connects > before && sim.clients === 1), 10_000);

    // A second process does not connect while this one holds the lease; it takes over once the lease is free.
    const second = new AriGatewayService(h.app.get(DB), h.app.get(REDIS), h.app.get(TelephonyService), h.app.get(CallsService));
    await second.tick();
    expect(second.status()).toEqual([]);
    expect(sim.clients).toBe(1);
    await gateway.onApplicationShutdown();
    await until('first closed', () => Promise.resolve(sim.clients === 0));
    await second.tick();
    await until('second connected', () => Promise.resolve(sim.clients === 1));
    expect(second.status()).toEqual([{ providerId, open: true }]);

    // A disabled provider is let go.
    ok(await admin.c.req('PATCH', `${T}/providers/${providerId}`, { status: 'disabled' }));
    await second.tick();
    await until('released', () => Promise.resolve(sim.clients === 0));
    expect(await h.redis.get(`ari:lease:${providerId}`)).toBeNull();
    await second.onApplicationShutdown();
  });
});
