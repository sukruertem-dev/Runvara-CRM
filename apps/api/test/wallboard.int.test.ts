import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Simulator } from '@flexa/telephony';
import { ReconcileService } from '../src/modules/telephony/reconcile.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11c (docs/p11-plan.md §20, CC-14): wallboard queue figures. They agree with the PBX (calls whose events were lost are
// counted once the reconciliation job completes them from the CDR) and with the call report (same definitions and the
// same tenant thresholds); a viewer sees the queues of their teams only.

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

type Json = Record<string, unknown>;
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const T = '/v1/telephony';
let didSeq = 0;
const newDid = () => `+90216${String(5_000_000 + process.pid % 1000 * 1000 + (didSeq += 1)).padStart(7, '0')}`;

async function member(admin: Client, role: string, teamId?: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  if (teamId) ok(await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: 'member' }));
  return { c, userId };
}

describe('wallboard queues (CC-14)', () => {
  it('waiting, offered, answered, abandoned, service level and ASA agree with the PBX and the call report', async () => {
    const admin = await signupAndLogin(h);
    for (const m of ['crm', 'call_center', 'reporting_advanced']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
    const team = String(ok(await admin.c.post('/v1/teams', { name: uniq('Destek ') }), 201).id);
    const agent = await member(admin.c, 'call_agent', team);
    const outsider = await member(admin.c, 'call_agent');
    const rep = await member(admin.c, 'sales_rep', team);
    const credentials = { accountId: 'AC1', apiToken: uniq('tok') };
    const hook = new Client(h.app);
    let providerId = '';
    const post = async (body: string, headers: Record<string, string>) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status;
    const created = ok(await admin.c.post(`${T}/providers`, { kind: 'webhook_ccaas', name: 'Bulut santral', baseUrl: 'http://127.0.0.1:9/', ...credentials }), 201);
    providerId = String((created.provider as Json).id);
    const sim = new Simulator({ secret: String(created.webhookSecret), credentials, post });
    const baseUrl = await sim.listen();
    const reconcile = h.app.get(ReconcileService);
    try {
      ok(await admin.c.req('PATCH', `${T}/providers/${providerId}`, { baseUrl }));
      const did = newDid();
      ok(await admin.c.post(`${T}/numbers`, { providerId, number: did, label: 'Destek hattı' }), 201);
      ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '101', userId: agent.userId }));
      ok(await admin.c.post(`${T}/queues`, { providerId, queueRef: 'destek', name: 'Destek', teamId: team }), 201);
      const queueId = String(((ok(await admin.c.get(`${T}/config`)).queues as Json[]).find((q) => q.queueRef === 'destek') as Json).id);
      ok(await agent.c.req('PUT', '/v1/me/agent-state', { state: 'ready' }));
      await reconcile.check(admin.tenantId, providerId);

      const inQueue = (from: string, withAgent = true) => sim.incoming({ from, did, queue: 'destek', ...(withAgent ? { agent: '101' } : {}) });
      // 1: answered in 5 s; 2: answered in 40 s; 3: abandoned after 15 s; 4: ringing now.
      const c1 = inQueue('+905321230001');
      await c1.ring(); await c1.answer(5); await c1.end(60);
      const c2 = inQueue('+905321230002');
      await c2.ring(); await c2.answer(40); await c2.end(30);
      const c3 = inQueue('+905321230003', false);
      await c3.ring(); await c3.end(15, 'no-answer');
      const c4 = inQueue('+905321230004', false);
      await c4.ring();
      // 5: the connection drops after the ring; answered in 10 s and ended while nobody heard. The CDR completes it.
      const c5 = inQueue('+905321230005');
      await c5.ring();
      sim.offline = true;
      await c5.answer(10); await c5.end(20);
      await reconcile.check(admin.tenantId, providerId);
      sim.offline = false;
      await reconcile.check(admin.tenantId, providerId);

      const board = ok(await admin.c.get('/v1/wallboard/queues'));
      expect(board.thresholdSeconds).toBe(20);
      const q = (board.data as Json[]).find((x) => x.id === queueId);
      expect(q).toMatchObject({ name: 'Destek', team: { id: team }, waiting: 1, offered: 5, answered: 3, abandoned: 1, abandonRate: 25, serviceLevel: 50, asaSec: 18.3 });
      expect(Number(q?.longestWaitSec)).toBeGreaterThanOrEqual(0);
      expect(q?.agents).toMatchObject({ ready: 0, onCall: 0 });

      // The call report says the same (same definitions, same day).
      const day = String(board.day);
      const report = async () => {
        const r = ok(await admin.c.post('/v1/reports/run', {
          dataset: 'calls', measures: ['inbound', 'answered', 'abandoned', 'abandonRate', 'serviceLevel', 'asaSec'], groupBy: [{ field: 'queue' }], period: { from: day, until: day },
        }));
        const rows = ((r.sections as Json[])[0] as Json).rows as { keys: string[]; values: unknown[] }[];
        return rows.find((x) => x.keys[0] === queueId)?.values;
      };
      expect(await report()).toEqual([5, 3, 1, 25, 50, 18.33]);

      // One threshold for both (call_center.service_level): 45 s puts the second call within it.
      const cur = ok(await admin.c.get('/v1/config/call_center.service_level?scope=tenant'));
      ok(await admin.c.req('PUT', '/v1/config/call_center.service_level?scope=tenant', { value: { thresholdSeconds: 45, fcrHours: 72, attributionDays: 7 } }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
      const after = ok(await admin.c.get('/v1/wallboard/queues'));
      expect(((after.data as Json[]).find((x) => x.id === queueId) as Json).serviceLevel).toBe(75);
      expect(after.thresholdSeconds).toBe(45);
      expect((await report())?.[4]).toBe(75);

      // Scope: the team's agent sees their queue; an agent of no team sees none; a sales rep has no wallboard.
      expect(((ok(await agent.c.get('/v1/wallboard/queues')).data as Json[]).map((x) => x.id))).toEqual([queueId]);
      expect(ok(await outsider.c.get('/v1/wallboard/queues')).data).toEqual([]);
      expect((await rep.c.get('/v1/wallboard/queues')).status).toBe(403);
    } finally {
      await sim.close();
    }
  });
});
