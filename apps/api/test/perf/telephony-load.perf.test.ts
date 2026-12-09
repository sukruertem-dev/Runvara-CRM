import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Simulator, type SimulatedCall } from '@flexa/telephony';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from '../harness';

// P13b (docs/p13-plan.md §10, G10): call event load. Workspace A pours signed call events in with many calls at once
// while workspace B keeps sending its own; B's acceptance latency is measured alone and under A's load (the noisy
// neighbour), every accepted event must end up processed on its call, and duplicates stay single. Measured
// in-process (Fastify inject: signature, DID routing, RLS, screen pop) against PostgreSQL 18 and Redis.
// Written to docs/perf/p13-telephony-load.md.
const A_CALLS = 250;
const A_CONCURRENCY = 20;
const A_DUPLICATES = 100;
const B_CALLS = 30;
const EVENTS_PER_CALL = 4;
const ACCEPT_P95_MS = 250;

let h: Harness;
type Json = Record<string, unknown>;
const T = '/v1/telephony';
const SUPER = () => process.env.TEST_SUPER_DATABASE_URL!;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(SUPER(), text, values);
const pct = (s: number[], p: number) => s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] ?? 0;
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
let didSeq = 0;
const newDid = () => `+90216${String(4_000_000 + (process.pid % 1000) * 1000 + (didSeq += 1)).padStart(7, '0')}`;

async function workspace() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'call_center']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const email = `${uniq('agent')}@firma.test`;
  ok(await admin.c.post('/v1/invitations', { email, roleKey: 'call_agent' }), 201);
  const agent = new Client(h.app);
  ok(await agent.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: 'Temsilci' }));
  const agentId = (ok(await agent.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  const credentials = { accountId: 'AC1', apiToken: uniq('tok') };
  const hook = new Client(h.app);
  let providerId = '';
  const raw = new Simulator({ secret: '', credentials, post: async (body, headers) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status });
  const baseUrl = await raw.listen();
  const created = ok(await admin.c.post(`${T}/providers`, { kind: 'webhook_ccaas', name: 'Bulut santral', baseUrl, ...credentials }), 201);
  providerId = String((created.provider as Json).id);
  const sim = new Simulator({ secret: String(created.webhookSecret), credentials, post: async (body, headers) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status });
  const did = newDid();
  ok(await admin.c.post(`${T}/numbers`, { providerId, number: did, label: 'Ana hat' }), 201);
  ok(await admin.c.req('PUT', `${T}/extensions`, { providerId, extension: '101', userId: agentId }));
  // A few known callers (screen pop finds them), the rest unknown numbers.
  for (let i = 0; i < 10; i++) {
    ok(await admin.c.post('/v1/contacts', { firstName: 'Arayan', lastName: String(i), segments: ['b2c'], contactPoints: [{ kind: 'phone', value: `+90532${String(7_000_000 + i)}` }] }), 201);
  }
  return { tenantId: admin.tenantId, sim, raw, did };
}
type W = Awaited<ReturnType<typeof workspace>>;
let a: W;
let b: W;

beforeAll(async () => {
  h = await startHarness();
  a = await workspace();
  b = await workspace();
}, 300_000);

afterAll(async () => {
  await a.raw.close();
  await b.raw.close();
  await h.close();
});

/** One call's lifecycle, each event's acceptance timed. */
async function playCall(w: W, i: number, times?: number[]): Promise<SimulatedCall> {
  const call = w.sim.incoming({ from: `+90532${String(7_000_000 + (i % 40))}`, did: w.did, agent: '101', queue: 'satis' });
  for (const e of [call.event('ringing', 0), call.event('in-progress', 4), call.event('on-hold', 30), call.event('completed', 40)]) {
    const t0 = performance.now();
    const status = await w.sim.deliver(e);
    times?.push(performance.now() - t0);
    expect(status).toBe(202);
    call.sent.push(e);
  }
  return call;
}

async function pool<T>(n: number, concurrency: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < n) {
      const i = next++;
      out[i] = await fn(i);
    }
  }));
  return out;
}

describe('call event load (G10)', () => {
  it(`B's events are accepted with p95 < ${ACCEPT_P95_MS} ms while A pours ${A_CALLS * EVENTS_PER_CALL} events in; nothing is lost or doubled`, async () => {
    // Warm up both paths (signature check, DID routing, prepared statements).
    for (let i = 0; i < 3; i++) { await playCall(a, 100 + i); await playCall(b, 100 + i); }

    const alone: number[] = [];
    for (let i = 0; i < B_CALLS; i++) await playCall(b, i, alone);

    const underLoad: number[] = [];
    const aTimes: number[] = [];
    const started = performance.now();
    const state = { aDone: false };
    const load = pool(A_CALLS, A_CONCURRENCY, (i) => playCall(a, i, aTimes)).finally(() => { state.aDone = true; });
    // B keeps calling for as long as A's load lasts (and at least B_CALLS times).
    let bCalls = 0;
    while (!state.aDone || bCalls < B_CALLS) {
      await playCall(b, 1000 + bCalls, underLoad);
      bCalls += 1;
    }
    const aCalls = await load;
    const loadMs = performance.now() - started;

    // The provider retries: some events arrive again. Still one event row, one call.
    const again = aCalls.slice(0, A_DUPLICATES).map((c) => c.sent[c.sent.length - 1]!);
    const dupStatus = await pool(again.length, A_CONCURRENCY, (i) => a.sim.deliver(again[i]!));
    expect(new Set(dupStatus)).toEqual(new Set([202]));

    const [aState] = await sql(`
      SELECT count(*)::int AS calls, count(*) FILTER (WHERE status = 'ended' AND cause = 'completed')::int AS ended,
        (SELECT count(*)::int FROM call_events WHERE tenant_id = $1) AS events,
        (SELECT count(*)::int FROM call_events WHERE tenant_id = $1 AND processed_at IS NULL) AS unprocessed,
        (SELECT count(*)::int FROM call_events WHERE tenant_id = $1 AND error IS NOT NULL) AS failed
      FROM calls WHERE tenant_id = $1`, [a.tenantId]);
    const aTotal = A_CALLS + 3;
    expect(aState).toEqual({ calls: aTotal, ended: aTotal, events: aTotal * EVENTS_PER_CALL, unprocessed: 0, failed: 0 });
    const [bState] = await sql(`SELECT count(*)::int AS calls, count(*) FILTER (WHERE status = 'ended')::int AS ended FROM calls WHERE tenant_id = $1`, [b.tenantId]);
    expect(bState).toEqual({ calls: 3 + B_CALLS + bCalls, ended: 3 + B_CALLS + bCalls });
    // Neither workspace sees the other's calls.
    const [cross] = await sql(`SELECT count(*)::int AS n FROM call_events e JOIN calls c ON c.id = e.call_id WHERE e.tenant_id <> c.tenant_id`);
    expect(cross?.n).toBe(0);

    for (const t of [alone, underLoad, aTimes]) t.sort((x, y) => x - y);
    const row = (name: string, t: number[], budget: number | null) =>
      `| ${name} | ${t.length} | ${pct(t, 50).toFixed(1)} | ${pct(t, 95).toFixed(1)} | ${pct(t, 99).toFixed(1)} | ${budget ?? '—'} | ${budget === null ? '—' : pct(t, 95) < budget ? '✅' : '❌'} |`;
    const throughput = (aTimes.length / (loadMs / 1000)).toFixed(0);
    const out = resolve(__dirname, '../../../../docs/perf');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'p13-telephony-load.md'), [
      '# Çağrı olay yükü (P13b, G10)',
      '',
      `> Üretildi: ${new Date().toISOString()} · \`pnpm --filter @flexa/api test:perf\` · A: ${A_CALLS} çağrı × ${EVENTS_PER_CALL} olay, ${A_CONCURRENCY} çağrı aynı anda; B: ardışık çağrılar.`,
      '> Ölçüm süreç içi (Fastify inject): imza, DID yönlendirme, RLS, çağrı durumu, ekran açma ve outbox dahil; ağ gecikmesi hariç. PostgreSQL 18 ve Redis kapsayıcıda.',
      '',
      '| Akış | Olay | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 (ms) | Sonuç |',
      '|---|---|---|---|---|---|---|',
      row('B tek başına', alone, ACCEPT_P95_MS),
      row('B, A yük altındayken', underLoad, ACCEPT_P95_MS),
      row(`A (${A_CONCURRENCY} eşzamanlı çağrı)`, aTimes, null),
      '',
      `- A'nın yükü ${(loadMs / 1000).toFixed(1)} sn sürdü, ${throughput} olay/sn kabul edildi (tek API süreci).`,
      `- A'nın ${aTotal} çağrısının hepsi bitti; ${aTotal * EVENTS_PER_CALL} olayın hepsi işlendi, hata yok.`,
      `- ${A_DUPLICATES} olay ikinci kez gönderildi: 202 ile kabul edildi, yeni olay veya çağrı oluşmadı.`,
      '- Kiracılar arası olay-çağrı eşleşmesi: 0.',
      '- Bir API süreci aynı kiracının olaylarından en çok `TELEPHONY_TENANT_CONCURRENCY` (varsayılan 4) tanesini aynı anda işler, fazlası süreç içinde sırayla bekler; ölçümde havuz 5 bağlantıdır, üretimde 20. Sağlayıcının `last_event_at` alanı en çok 5 saniyede bir yazılır.',
      '- Sağlayıcı başına sınır dakikada 1200 olaydır; aşan istekler 429 alır ve sağlayıcı yeniden dener.',
      '',
    ].join('\n'));
    expect.soft(pct(alone, 95), 'B alone').toBeLessThan(ACCEPT_P95_MS);
    expect.soft(pct(underLoad, 95), 'B under load').toBeLessThan(ACCEPT_P95_MS);
  }, 900_000);
});
