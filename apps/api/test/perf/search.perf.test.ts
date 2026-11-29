import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness } from '../harness';

// P11a (docs/p11-plan.md §1): global search answers with p95 < 300 ms over 100 000 contacts and 100 000 tasks, for
// the Admin (everything) and a sales rep (own records: the read predicate in every type). Measured in-process
// (Fastify inject) against PostgreSQL 18; written to docs/perf/p11-search.md.
const N = 100_000;
const REQUESTS = 150;
/** Measured alone: the other perf files share the machine otherwise (B145 on why the margin is thin). */
const P95_BUDGET_MS = 300;

let h: Harness;
let admin: Client;
let rep: Client;
let adminEmail = '';
let repEmail = '';
const SUPER = () => process.env.TEST_SUPER_DATABASE_URL!;
const pct = (s: number[], p: number) => s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] ?? 0;
const WORDS = ['Şükrü', 'Işıl', 'Çağrı', 'Gökhan', 'Özlem', 'Ümit', 'Deniz', 'Ayşe', 'Mert', 'Elif', 'Kaya', 'Yılmaz', 'Demir', 'Şahin', 'Çelik', 'Öztürk', 'Aydın', 'Arslan'];

beforeAll(async () => {
  h = await startHarness();
  const a = await signupAndLogin(h);
  admin = a.c;
  adminEmail = a.email;
  await admin.post('/v1/modules/crm/enable');
  const email = `${uniq('rep')}@firma.test`;
  repEmail = email;
  await admin.post('/v1/invitations', { email, roleKey: 'sales_rep' });
  rep = new Client(h.app);
  await rep.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: 'Satış' });
  const repId = ((await rep.post('/v1/auth/login', { email, password: PASSWORD })).body.user as { id: string }).id;
  const [adminRow] = await superQuery<{ id: string }>(SUPER(), `SELECT user_id AS id FROM memberships WHERE tenant_id = $1 AND user_id <> $2 LIMIT 1`, [a.tenantId, repId]);
  const words = `ARRAY[${WORDS.map((w) => `'${w}'`).join(',')}]`;
  await superQuery(SUPER(), `
    INSERT INTO contacts (tenant_id, first_name, last_name, segments, owner_user_id, created_by, description_text)
    SELECT $1, (${words})[1 + g % 18], (${words})[1 + (g / 18) % 18] || ' ' || g, '{b2b}', CASE WHEN g % 10 = 0 THEN $3::uuid ELSE $2::uuid END, $2,
      'Lojistik ve yazılım projeleri ' || g
    FROM generate_series(1, ${N}) g`, [a.tenantId, adminRow!.id, repId]);
  const [status] = await superQuery<{ id: string; workflow_id: string }>(SUPER(), `SELECT id, workflow_id FROM statuses WHERE tenant_id = $1 AND is_initial LIMIT 1`, [a.tenantId]);
  await superQuery(SUPER(), `
    INSERT INTO tasks (tenant_id, title, workflow_id, status_id, priority, owner_type, owner_id, owner_user_id, position, created_by)
    SELECT $1, 'Teklif hazırla ' || (${words})[1 + g % 18] || ' ' || g, $2, $3, 2, 'user', o, o, 'a' || lpad(g::text, 7, '0'), o
    FROM generate_series(1, ${N}) g, LATERAL (SELECT CASE WHEN g % 10 = 0 THEN $5::uuid ELSE $4::uuid END AS o) x`, [a.tenantId, status!.workflow_id, status!.id, adminRow!.id, repId]);
  await superQuery(SUPER(), 'ANALYZE contacts; ANALYZE tasks; ANALYZE record_registry');
}, 900_000);

afterAll(async () => { await h.close(); });

describe(`global search performance (${N} contacts + ${N} tasks)`, () => {
  it(`p95 < ${P95_BUDGET_MS} ms`, async () => {
    const scenarios: { name: string; c: () => Client; q: () => string }[] = [
      { name: 'Admin, a name (folded: "sukru")', c: () => admin, q: () => 'sukru' },
      { name: 'Admin, two words with Turkish letters', c: () => admin, q: () => 'Işıl Öztürk' },
      { name: 'Admin, a typo ("Ozturkk")', c: () => admin, q: () => 'Ozturkk' },
      { name: 'Admin, a stem in the body ("projeleri" → proje)', c: () => admin, q: () => 'proje' },
      { name: 'Sales rep (own records), a name', c: () => rep, q: () => 'cagri' },
      { name: 'Sales rep, a task title', c: () => rep, q: () => 'teklif mert' },
    ];
    // Seeding takes minutes: fresh sessions for the measurement.
    await admin.post('/v1/auth/login', { email: adminEmail, password: PASSWORD });
    await rep.post('/v1/auth/login', { email: repEmail, password: PASSWORD });
    const rows: string[] = [];
    for (const s of scenarios) {
      const c = s.c();
      for (let i = 0; i < 5; i++) await c.get(`/v1/search?q=${encodeURIComponent(s.q())}`);
      const times: number[] = [];
      for (let i = 0; i < REQUESTS; i++) {
        const t0 = performance.now();
        const r = await c.get(`/v1/search?q=${encodeURIComponent(s.q())}`);
        times.push(performance.now() - t0);
        expect(r.status).toBe(200);
      }
      times.sort((x, y) => x - y);
      const p95 = pct(times, 95);
      rows.push(`| ${s.name} | ${REQUESTS} | ${pct(times, 50).toFixed(1)} | ${p95.toFixed(1)} | ${pct(times, 99).toFixed(1)} | ${p95 < P95_BUDGET_MS ? '✅' : '❌'} |`);
      expect.soft(p95, s.name).toBeLessThan(P95_BUDGET_MS);
    }
    const out = resolve(__dirname, '../../../../docs/perf');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'p11-search.md'), [
      '# Global arama performansı (P11a)',
      '',
      `> Üretildi: ${new Date().toISOString()} · \`pnpm --filter @flexa/api test:perf\` · ${N} kişi ve ${N} görev (onda biri satış temsilcisinin), senaryo başına ${REQUESTS} ardışık istek (5 ısınma isteği hariç).`,
      '> Ölçüm süreç içi (Fastify inject): kimlik doğrulama, tenant guard, her türde okuma predicate’i (RLS dahil), tam metin + trigram eşleşme ve vurgulama dahil; ağ gecikmesi hariç. PostgreSQL 18 kapsayıcıda.',
      '',
      '| Senaryo | İstek | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 < 300 ms |',
      '|---|---|---|---|---|---|',
      ...rows,
      '',
      '## Pay neden dar (B145)',
      '',
      '- Arama tabloları RLS altındadır. PostgreSQL, sızıntı güvenli (LEAKPROOF) olmayan işleçleri (`@@`, `<%`) satır güvenliği koşullarından önce çalıştırmaz. Bu yüzden `fts` ve trigram GIN dizinleri aday seçmek için kullanılamaz: tenant ve segment koşuluyla gelen her satır sırayla süzülür.',
      '- Alınan önlemler:',
      '  - Sorgu sabitleri plana gömülür.',
      '  - Puanlama önce en çok 500 aday üzerinde yapılır.',
      '  - Türler paralel aranır.',
      '  - Yazım toleransı (trigram) ikinci aşamadır: kelime eşleşmesi yetersiz kaldığında çalışır.',
      '- Kalıcı çözüm, süper kullanıcıyla çalışan kurulum adımında (`packages/db/sql/roles.sql`) sızıntı güvenli sarmalayıcı işleçler tanımlamaktır; böylece GIN dizinleri RLS ile birlikte kullanılabilir. Bu karar ADR ile P13 sertleştirmesinde ele alınacak.',
      '',
    ].join('\n'));
  }, 900_000);
});
