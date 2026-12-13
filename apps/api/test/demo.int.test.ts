import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { superQuery } from '@flexa/db/testing';
import { parse } from 'yaml';
import { TelephonyService } from '../src/modules/telephony/telephony.service';
import { DemoPbx } from '../src/seed/demo-pbx';
import { DEMO_CALLERS, MATRIX_B, seedShowcase, type ShowcaseWorkspace } from '../src/seed/showcase';
import { Client, PASSWORD, startHarness, uniq, type Harness, type Res } from './harness';

// P13d (docs/p13-plan.md §25): the showcase seeds three workspaces that differ in modules; the people of the mixed one
// are Matrix B and see what it says; the fake PBX plays a live call through the API's signed webhook.

type Json = Record<string, unknown>;
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const rows = (r: Res) => ok(r).data as Json[];

let h: Harness;
let suffix: string;
let seeded: ShowcaseWorkspace[];
const tail = String(Date.now() % 1_000_000).padStart(6, '0');
const opts = () => ({ suffix, dids: { karma: `+902125${tail}`, magaza: `+902165${tail}` } });
beforeAll(async () => {
  h = await startHarness();
  suffix = `-${uniq('t').toLowerCase().replace(/[^a-z0-9]/g, '').slice(-10)}`;
  seeded = await seedShowcase(h.app, h.mailer, PASSWORD, opts());
}, 240_000);
afterAll(async () => {
  await h.close();
});

const as = async (who: string, workspace = 'karma'): Promise<Client> => {
  const c = new Client(h.app);
  ok(await c.post('/v1/auth/login', { email: `${who}@${workspace}${suffix}.demo.flexa.test`, password: PASSWORD }));
  return c;
};

describe('showcase', () => {
  it('creates the three workspaces once', async () => {
    expect(seeded.map((w) => [w.created, w.slug, w.emails.length])).toEqual([[true, `flexa-karma${suffix}`, 10], [true, `flexa-kurumsal${suffix}`, 3], [true, `flexa-magaza${suffix}`, 4]]);
    const again = await seedShowcase(h.app, h.mailer, PASSWORD, opts());
    expect(again.map((w) => w.created)).toEqual([false, false, false]);
    // Not a trial: ten people fit and nothing ends in two weeks.
    const usage = ok(await (await as('ayse')).get('/v1/usage'));
    expect(usage).toMatchObject({ plan: { id: 'enterprise', trialEndsAt: null } });
  });

  it('the people are those of Matrix B', async () => {
    const matrix = parse(readFileSync(resolve(__dirname, '../../../docs/enterprise/permission-matrix.yaml'), 'utf8')) as { users: Record<string, { name: string; role: string; b2b: boolean; b2c: boolean; teams: string[] }> };
    const expected = Object.entries(matrix.users).filter(([key]) => key !== 'ayse').map(([key, u]) => ({ key, role: u.role, name: u.name, segments: [...(u.b2b ? ['b2b'] : []), ...(u.b2c ? ['b2c'] : [])], teams: u.teams }));
    expect(MATRIX_B).toEqual(expected);
    const users = rows(await (await as('ayse')).get('/v1/users'));
    expect(users).toHaveLength(10);
  });

  it('a module that is off does not exist; each workspace sells in its own segment', async () => {
    const [karma, corporate, shop] = await Promise.all([as('ayse'), as('ayse', 'kurumsal'), as('ayse', 'magaza')]);
    ok(await karma.get('/v1/sales/b2b/quotes'));
    ok(await karma.get('/v1/sales/b2c/orders'));
    ok(await karma.get('/v1/calls'));
    ok(await corporate.get('/v1/sales/b2b/quotes'));
    for (const url of ['/v1/sales/b2c/orders', '/v1/calls']) expect((await corporate.get(url)).body).toMatchObject({ status: 404, code: 'MODULE_DISABLED' });
    expect((await shop.get('/v1/sales/b2b/quotes')).body).toMatchObject({ status: 404, code: 'MODULE_DISABLED' });
    ok(await shop.get('/v1/calls'));
  });

  it('orders are in every stage, a quote waits to be sent, and segments hide the other side', async () => {
    const [ayse, can, zeynep, elif, mert] = await Promise.all(['ayse', 'can', 'zeynep', 'elif', 'mert'].map((w) => as(w)));
    if (!ayse || !can || !zeynep || !elif || !mert) throw new Error('no client');
    expect(rows(await ayse.get('/v1/sales/b2c/orders')).map((o) => o.status).sort()).toEqual(['confirmed', 'delivered', 'new', 'preparing', 'shipped']);
    expect(rows(await elif.get('/v1/sales/b2c/orders'))).toHaveLength(5);
    expect(rows(await ayse.get('/v1/sales/b2b/quotes'))).toHaveLength(1);
    // SCN-01 and SCN-06: a B2B rep and a B2B Manager do not see B2C orders.
    const order = String(rows(await zeynep.get('/v1/sales/b2c/orders'))[0]?.id);
    expect((await can.get(`/v1/sales/b2c/orders/${order}`)).status).toBe(404);
    expect((await mert.get(`/v1/sales/b2c/orders/${order}`)).status).toBe(404);
    expect(rows(await zeynep.get('/v1/opportunities'))).toEqual([]);
    expect(rows(await can.get('/v1/opportunities')).length).toBeGreaterThan(0);
  });

  it('cases run on an SLA policy and a weekly task series is set up', async () => {
    const [ayse, burak] = await Promise.all([as('ayse'), as('burak')]);
    // The clocks themselves start from the case's event (worker); here the policy that starts them.
    expect(rows(await ayse.get('/v1/sla/policies')).map((p) => [p.resourceType, p.enabled])).toEqual([['case', true]]);
    const series = rows(await burak.get('/v1/tasks?limit=100')).filter((x) => x.seriesId && x.title === 'Haftalık ekip değerlendirmesi');
    expect(series).toHaveLength(1);
  });
});

describe('Matrix C menu', () => {
  it('shows a member only the sales screens of their segments', async () => {
    const sales = async (who: string) => (ok(await (await as(who)).get('/v1/me/navigation')).menu as Json[]).map((m) => m.id).filter((id) => ['pipeline', 'b2c_customers', 'orders'].includes(String(id)));
    expect(await sales('can')).toEqual(['pipeline']);
    expect(await sales('mert')).toEqual(['pipeline']);
    expect(await sales('zeynep')).toEqual(['b2c_customers', 'orders']);
    expect(await sales('deniz')).toEqual(['pipeline', 'b2c_customers', 'orders']);
    expect(await sales('ayse')).toEqual(['pipeline', 'b2c_customers', 'orders']);
  });
});

describe('the fake PBX', () => {
  it('plays a live call: the agent sees the caller, the call ends on their list; an unknown workspace has none', async () => {
    const api = await h.app.listen(0, '127.0.0.1').then(() => h.app.getUrl());
    const pbx = new DemoPbx({ db: h.db, telephony: h.app.get(TelephonyService), apiUrl: api, secondMs: 1 });
    const port = await pbx.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${String(port)}`;
    const ask = (body: Json) => fetch(`${base}/demo/incoming`, { method: 'POST', body: JSON.stringify(body) });
    try {
      const workspace = `flexa-karma${suffix}`;
      const started = await ask({ workspace, ringSeconds: 3, talkSeconds: 20 });
      expect(started.status).toBe(201);
      expect(await started.json()).toMatchObject({ from: DEMO_CALLERS.tuba, extension: '201' });
      await pbx.idle();
      const tuba = await as('tuba');
      const [call] = rows(await tuba.get('/v1/calls'));
      expect(call).toMatchObject({ status: 'ended', direction: 'in' });
      const pop = ok(await tuba.get(`/v1/calls/${String(call?.id)}/screen-pop`));
      expect(pop).toMatchObject({ known: true, matches: [{ name: 'Nalan Güler' }] });

      // Okan reads the caller in both segments (SCN-04).
      expect((await ask({ workspace, to: 'okan', ringSeconds: 0, talkSeconds: 1 })).status).toBe(201);
      await pbx.idle();
      const okan = await as('okan');
      const [second] = rows(await okan.get('/v1/calls'));
      expect(ok(await okan.get(`/v1/calls/${String(second?.id)}/screen-pop`)).matches).toMatchObject([{ name: 'Cem Aslan', segments: ['b2b', 'b2c'] }]);

      // A hang-up from Flexa ends the call with the time really talked, not the planned 600 seconds.
      const long = (await (await ask({ workspace, ringSeconds: 0, talkSeconds: 600 })).json()) as { callSid: string };
      const basic = { authorization: `Basic ${Buffer.from(`${workspace}:x`).toString('base64')}` };
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await fetch(`${base}/Calls/${long.callSid}`, { method: 'DELETE', headers: basic })).status).toBe(204);
      await pbx.idle();
      const cdrs = ((await (await fetch(`${base}/Calls`, { headers: basic })).json()) as { calls: { CallSid: string; Status: string; Duration: number }[] }).calls;
      const cut = cdrs.find((c) => c.CallSid === long.callSid);
      expect(cut?.Status).toBe('completed');
      expect(cut?.Duration).toBeLessThan(600);

      expect((await ask({ workspace: `flexa-kurumsal${suffix}` })).status).toBe(404);
      expect((await ask({ to: 'ayse' })).status).toBe(400);
      expect((await fetch(`${base}/Health`)).status).toBe(401);
      expect((await fetch(`${base}/Health`, { headers: { authorization: `Basic ${Buffer.from(`${workspace}:x`).toString('base64')}` } })).status).toBe(200);
    } finally {
      await pbx.close();
    }
  });

  it('never plays a provider that is not the demo PBX', async () => {
    const pbx = new DemoPbx({ db: h.db, telephony: h.app.get(TelephonyService), apiUrl: 'http://127.0.0.1:9', secondMs: 1 });
    const workspace = `flexa-magaza${suffix}`;
    await superQuery(process.env.TEST_SUPER_DATABASE_URL!, `UPDATE telephony_providers SET base_url = 'https://pbx.example.com/' WHERE account_id = $1`, [workspace]);
    expect(await pbx.incoming({ workspace })).toBeNull();
  });
});
