import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql as dsql } from '@flexa/db';
import { superQuery } from '@flexa/db/testing';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness } from '../harness';

// DS-02 (docs/p10-plan.md §18): the Data Service lookup answers with p95 < 150 ms. 100 000 contacts with a phone
// each (a tenth with an open task, owners with extensions), measured in-process (Fastify inject: client key, rate
// limit, RLS under the client's segments, cache, field policy, access log) against PostgreSQL 18 and Redis in
// containers. Cold requests ask a different number every time (no cache). Written to docs/perf/p10-dataservice-lookup.md.
const N = 100_000;
const REQUESTS = 300;
const P95_BUDGET_MS = 150;

let h: Harness;
let key = '';
let tenantId = '';
const SUPER = () => process.env.TEST_SUPER_DATABASE_URL!;
const phoneOf = (g: number) => `+90533${String(g).padStart(7, '0')}`;

function pct(sorted: number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)] ?? 0;
}

beforeAll(async () => {
  h = await startHarness();
  const a = await signupAndLogin(h);
  tenantId = a.tenantId;
  for (const m of ['crm', 'call_center', 'data_service']) await a.c.post(`/v1/modules/${m}/enable`);
  const email = `${uniq('agent')}@firma.test`;
  await a.c.post('/v1/invitations', { email, roleKey: 'call_agent' });
  const agent = new Client(h.app);
  await agent.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: 'Temsilci' });
  const agentId = ((await agent.post('/v1/auth/login', { email, password: PASSWORD })).body.user as { id: string }).id;
  const provider = (await a.c.post('/v1/telephony/providers', { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: 'perf' })).body.provider as { id: string };
  await a.c.req('PUT', '/v1/telephony/extensions', { providerId: provider.id, extension: '101', userId: agentId });
  const client = await a.c.post('/v1/dataservice-clients', { name: 'IVR', scopes: ['lookup', 'routing'], segments: ['b2b', 'b2c'], rateLimitPerMinute: 100_000 });
  key = String(client.body.key);
  // 100 000 contacts (every other one B2C), one phone each; owners alternate between the agent and the Admin.
  const [adminRow] = await superQuery<{ id: string }>(SUPER(), `SELECT user_id AS id FROM memberships m JOIN user_roles ur USING (tenant_id, user_id) JOIN roles r ON r.id = ur.role_id WHERE m.tenant_id = $1 AND r.key = 'admin'`, [tenantId]);
  await superQuery(SUPER(), `
    INSERT INTO contacts (tenant_id, first_name, last_name, segments, owner_user_id, created_by)
    SELECT $1, 'Müşteri', g::text, CASE WHEN g % 2 = 0 THEN '{b2c}'::segment[] ELSE '{b2b}'::segment[] END, CASE WHEN g % 2 = 0 THEN $2::uuid ELSE $3::uuid END, $3::uuid
    FROM generate_series(1, ${N}) g`, [tenantId, agentId, adminRow!.id]);
  await superQuery(SUPER(), `
    INSERT INTO contact_points (tenant_id, owner_type, owner_id, kind, value, e164, is_primary)
    SELECT $1, 'contact', c.id, 'phone', '+90533' || lpad(c.last_name, 7, '0'), '+90533' || lpad(c.last_name, 7, '0'), true FROM contacts c WHERE c.tenant_id = $1`, [tenantId]);
  // An open task on every tenth contact.
  const [status] = await superQuery<{ id: string; workflow_id: string }>(SUPER(), `SELECT id, workflow_id FROM statuses WHERE tenant_id = $1 AND is_initial LIMIT 1`, [tenantId]);
  await superQuery(SUPER(), `
    INSERT INTO tasks (tenant_id, title, workflow_id, status_id, priority, owner_type, owner_id, owner_user_id, position, related_type, related_id, created_by)
    SELECT $1, 'Talep ' || c.last_name, $2, $3, (c.last_name::int % 5), 'user', $4, $4, 'a' || lpad(c.last_name, 7, '0'), 'contact', c.id, $4
    FROM contacts c WHERE c.tenant_id = $1 AND c.last_name::int % 10 = 0`, [tenantId, status!.workflow_id, status!.id, adminRow!.id]);
  await superQuery(SUPER(), 'ANALYZE contacts; ANALYZE contact_points; ANALYZE tasks; ANALYZE record_registry');
}, 600_000);

afterAll(async () => {
  await h.close();
});

describe(`Data Service lookup performance (${N} contacts)`, () => {
  it(`p95 < ${P95_BUDGET_MS} ms, cold and cached`, async () => {
    const pbx = new Client(h.app);
    const headers = { authorization: `Bearer ${key}` };
    let next = 1;
    const scenarios: { name: string; url: () => string }[] = [
      { name: 'Lookup, cold (a new number every time)', url: () => `/dataservice/v1/lookup?phone=${encodeURIComponent(phoneOf((next += 37) % N || 1))}` },
      { name: 'Lookup, cached (the same number)', url: () => `/dataservice/v1/lookup?phone=${encodeURIComponent(phoneOf(4242))}` },
      { name: 'Lookup, national format, 3 fields', url: () => `/dataservice/v1/lookup?phone=${encodeURIComponent(`0533${String(7777).padStart(7, '0')}`)}&fields=displayName,priority,ownerExtension` },
      { name: 'Lookup, unknown number (cold)', url: () => `/dataservice/v1/lookup?phone=${encodeURIComponent(`+90542${String((next += 1)).padStart(7, '0')}`)}` },
      { name: 'Routing, cold', url: () => `/dataservice/v1/routing?phone=${encodeURIComponent(phoneOf((next += 53) % N || 2))}` },
    ];
    const rows: string[] = [];
    for (const s of scenarios) {
      for (let i = 0; i < 10; i++) await pbx.req('GET', s.url(), undefined, headers);
      const times: number[] = [];
      for (let i = 0; i < REQUESTS; i++) {
        const url = s.url();
        const t0 = performance.now();
        const r = await pbx.req('GET', url, undefined, headers);
        times.push(performance.now() - t0);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      }
      times.sort((a, b) => a - b);
      const p95 = pct(times, 95);
      rows.push(`| ${s.name} | ${REQUESTS} | ${pct(times, 50).toFixed(1)} | ${p95.toFixed(1)} | ${pct(times, 99).toFixed(1)} | ${p95 < P95_BUDGET_MS ? '✅' : '❌'} |`);
      expect.soft(p95, s.name).toBeLessThan(P95_BUDGET_MS);
    }
    const sample = phoneOf(12_340);
    const plan = (await h.db.withTenant({ tenantId, userId: null, segments: ['b2b', 'b2c'] }, (tx) => tx.execute<{ 'QUERY PLAN': string }>(dsql`
      EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
      SELECT p.owner_type, p.owner_id, c.full_name FROM contact_points p
      LEFT JOIN contacts c ON p.owner_type = 'contact' AND c.id = p.owner_id AND c.deleted_at IS NULL AND c.merged_into IS NULL
      WHERE p.e164 = ${sample} AND p.kind = 'phone' AND c.id IS NOT NULL LIMIT 2`))).rows;
    const out = resolve(__dirname, '../../../../docs/perf');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'p10-dataservice-lookup.md'), [
      '# Data Servisi lookup performansı (P10c, DS-02)',
      '',
      `> Üretildi: ${new Date().toISOString()} · \`pnpm --filter @flexa/api test:perf\` · ${N} kişi (her birinin telefonu var, onda birinin açık görevi var), senaryo başına ${REQUESTS} ardışık istek (10 ısınma isteği hariç).`,
      '> Ölçüm süreç içi (Fastify inject): istemci anahtarı, hız sınırı, istemcinin segmentleriyle RLS, önbellek (Redis), alan politikası ve erişim kaydı dahil; ağ gecikmesi hariç. PostgreSQL 18 ve Redis 7 kapsayıcıda.',
      '> "Soğuk" senaryolarda her istek farklı bir numara sorar; yanıt önbellekten gelmez, veritabanından kurulur.',
      '',
      '| Senaryo | İstek | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 < 150 ms |',
      '|---|---|---|---|---|---|',
      ...rows,
      '',
      '## Eşleşme sorgusunun planı (uygulama rolü, RLS)',
      '',
      '```text',
      ...plan.map((p) => p['QUERY PLAN']),
      '```',
      '',
    ].join('\n'));
  }, 900_000);
});
