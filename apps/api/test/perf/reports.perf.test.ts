import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { ReportSummaryService } from '../../src/modules/reports/summary.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness } from '../harness';

// P11b (docs/p11-plan.md §12, ADR-0028; AC-F7-1, AC-G8-6): report queries over 100 000 tasks and 30 000 B2B
// opportunities, and what they do to an operational list while they run. The cache is off (every request computes).
// Written to docs/perf/p11-reports.md.
const TASKS = 100_000;
const OPPS = 30_000;
const REQUESTS = 40;
const LIST_REQUESTS = 200;
const REPORT_P95_MS = 1_500;
const SUMMARY_P95_MS = 300;

let h: Harness;
let tenantId = '';
let users: { admin: Client; mgr: Client; rep: Client; emails: Record<string, string> };
const SUPER = () => process.env.TEST_SUPER_DATABASE_URL!;
const pct = (s: number[], p: number) => s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] ?? 0;

async function member(admin: Client, role: string, teamId?: string, teamRole: 'member' | 'manager' = 'member') {
  const email = `${uniq(role)}@firma.test`;
  await admin.post('/v1/invitations', { email, roleKey: role });
  const c = new Client(h.app);
  await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: role });
  const userId = ((await c.post('/v1/auth/login', { email, password: PASSWORD })).body.user as { id: string }).id;
  if (teamId) await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: teamRole });
  return { c, userId, email };
}

beforeAll(async () => {
  h = await startHarness({ REPORT_CACHE_SECONDS: '0', REPORT_TENANT_CONCURRENCY: '3' });
  const a = await signupAndLogin(h);
  tenantId = a.tenantId;
  for (const m of ['crm', 'sales_b2b', 'reporting_advanced']) await a.c.post(`/v1/modules/${m}/enable`);
  const team = String((await a.c.post('/v1/teams', { name: uniq('Ekip ') })).body.id);
  const mgr = await member(a.c, 'manager', team, 'manager');
  const rep = await member(a.c, 'sales_rep', team);
  const other = await member(a.c, 'sales_rep');
  users = { admin: a.c, mgr: mgr.c, rep: rep.c, emails: { admin: a.email, mgr: mgr.email, rep: rep.email } };
  const adminId = ((await a.c.get('/v1/me')).body.user as { id: string }).id;
  // The trial's record quota would stop the API calls after the bulk insert.
  await superQuery(SUPER(), `UPDATE tenant_plans SET limit_overrides = limit_overrides || '{"records": 1000000}'::jsonb WHERE tenant_id = $1`, [tenantId]);
  // Tasks over 120 days: four owners, 60 % closed a few hours to days after they were opened.
  const [status] = await superQuery<{ id: string; workflow_id: string }>(SUPER(), `
    SELECT s.id, s.workflow_id FROM statuses s JOIN workflows w ON w.id = s.workflow_id WHERE s.tenant_id = $1 AND s.is_initial AND w.resource_type = 'task' AND w.is_default LIMIT 1`, [tenantId]);
  await superQuery(SUPER(), `
    INSERT INTO tasks (tenant_id, title, workflow_id, status_id, priority, owner_type, owner_id, owner_user_id, assignee_user_id, position, created_by, created_at, closed_at, due_at, updated_at)
    SELECT $1, 'Görev ' || g, $2, $3, g % 5, 'user', o, o, o, 'a' || lpad(g::text, 7, '0'), o, c, CASE WHEN g % 5 < 3 THEN c + ((g % 72) || ' hours')::interval END, c + interval '3 days', c
    FROM generate_series(1, ${TASKS}) g,
      LATERAL (SELECT (ARRAY[$4, $5, $6, $7]::uuid[])[1 + g % 4] AS o, now() - ((g % 120) || ' days')::interval - ((g % 23) || ' hours')::interval AS c) x`,
  [tenantId, status!.workflow_id, status!.id, adminId, mgr.userId, rep.userId, other.userId]);
  // Opportunities: a template made through the API gives pipeline and workflow; 40 % won, 20 % lost, the rest open.
  const tpl = (await a.c.post('/v1/opportunities', { name: 'Şablon', segment: 'b2b', currency: 'TRY', amount: '1000' })).body;
  const st = await superQuery<{ id: string; category: string; won: boolean }>(SUPER(), `
    SELECT s.id, s.category, EXISTS (SELECT 1 FROM pipeline_stages ps WHERE ps.status_id = s.id AND ps.probability > 0) AS won
    FROM statuses s WHERE s.workflow_id = (SELECT workflow_id FROM opportunities WHERE id = $1)`, [tpl.id]);
  const won = st.find((s) => s.category === 'closed' && s.won)?.id;
  const lost = st.find((s) => s.category === 'closed' && !s.won)?.id;
  if (!won || !lost) throw new Error(`no won/lost stage: ${JSON.stringify({ tpl, st })}`);
  await superQuery(SUPER(), `
    INSERT INTO opportunities (tenant_id, name, pipeline_id, workflow_id, status_id, segment, amount, currency, probability, owner_user_id, created_by, created_at, closed_at, won_lost_reason, updated_at)
    SELECT t.tenant_id, 'Fırsat ' || g, t.pipeline_id, t.workflow_id, CASE WHEN g % 5 < 2 THEN $3::uuid WHEN g % 5 = 2 THEN $4::uuid ELSE t.status_id END, 'b2b', 1000 + g % 9000, 'TRY', 30,
      o, o, c, CASE WHEN g % 5 < 3 THEN c + ((g % 40) || ' days')::interval END, CASE WHEN g % 5 = 2 THEN 'Fiyat' END, c
    FROM opportunities t, generate_series(1, ${OPPS}) g,
      LATERAL (SELECT (ARRAY[$5, $6, $7, $8]::uuid[])[1 + g % 4] AS o, now() - ((g % 120) || ' days')::interval AS c) x
    WHERE t.tenant_id = $1 AND t.id = $2`, [tenantId, tpl.id, won, lost, adminId, mgr.userId, rep.userId, other.userId]);
  await superQuery(SUPER(), 'ANALYZE tasks; ANALYZE opportunities; ANALYZE record_registry');
}, 900_000);

afterAll(async () => { await h.close(); });

const QUERIES = {
  trend: { dataset: 'tasks', measures: ['count', 'open', 'closed', 'avgResolutionHours'], groupBy: [{ field: 'created', interval: 'week' }, { field: 'person' }], period: { preset: 'last90' } },
  trendLive: { dataset: 'tasks', measures: ['count', 'open', 'closed', 'avgResolutionHours'], groupBy: [{ field: 'created', interval: 'week' }, { field: 'person' }], period: { preset: 'last90' }, filter: 'priority >= 0' },
  overdue: { dataset: 'tasks', measures: ['open', 'overdue', 'slaCompliance'], groupBy: [{ field: 'person' }], period: { preset: 'last90' } },
  winRate: { dataset: 'opportunities', measures: ['winRate', 'wonCount', 'wonAmount', 'avgCycleDays'], groupBy: [{ field: 'owner' }], dateField: 'closed', period: { preset: 'last90' } },
  funnel: { dataset: 'opportunities', measures: ['count', 'pipelineValue', 'weightedValue'], groupBy: [{ field: 'stage' }], period: { preset: 'thisYear' } },
} as const;

async function login(): Promise<void> {
  // Seeding takes minutes: fresh sessions for the measurement.
  await users.admin.post('/v1/auth/login', { email: users.emails.admin, password: PASSWORD });
  await users.mgr.post('/v1/auth/login', { email: users.emails.mgr, password: PASSWORD });
  await users.rep.post('/v1/auth/login', { email: users.emails.rep, password: PASSWORD });
}

async function measure(c: Client, body: unknown, n: number): Promise<{ times: number[]; source: string }> {
  for (let i = 0; i < 3; i++) await c.post('/v1/reports/run', body);
  const times: number[] = [];
  let source = '';
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await c.post('/v1/reports/run', body);
    times.push(performance.now() - t0);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    source = String(((r.body.sections as { source: string }[])[0])?.source);
  }
  return { times: times.sort((x, y) => x - y), source };
}

async function listP95(c: Client, n: number): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await c.get('/v1/tasks?limit=50&sort=-created');
    times.push(performance.now() - t0);
    expect(r.status).toBe(200);
  }
  return times.sort((x, y) => x - y);
}

describe(`report engine under load (${TASKS} tasks, ${OPPS} opportunities)`, () => {
  it('reports answer within budget; the summary carries the wide ones; an operational list keeps its pace while reports run', async () => {
    await login();
    // Rows written by the API while seeding (the template opportunity) are a day old, like everything else.
    await superQuery(SUPER(), `UPDATE opportunities SET updated_at = now() - interval '1 day' WHERE tenant_id = $1 AND updated_at > now() - interval '1 hour'`, [tenantId]);
    const summary = h.app.get(ReportSummaryService);
    const t0 = performance.now();
    const built = await summary.refreshTenant(tenantId);
    const full = performance.now() - t0;
    await users.admin.post('/v1/tasks', { title: 'Yeni iş' });
    const t1 = performance.now();
    await summary.refreshTenant(tenantId);
    const incremental = performance.now() - t1;

    const scenarios: { name: string; c: Client; body: unknown; budget: number }[] = [
      { name: 'Admin: tasks per week × person, 90 days (summary)', c: users.admin, body: QUERIES.trend, budget: SUMMARY_P95_MS },
      { name: 'Admin: the same with a filter (live, every row)', c: users.admin, body: QUERIES.trendLive, budget: REPORT_P95_MS },
      { name: 'Admin: open, overdue, SLA by person (live)', c: users.admin, body: QUERIES.overdue, budget: REPORT_P95_MS },
      { name: 'Manager (team): open, overdue, SLA by person', c: users.mgr, body: QUERIES.overdue, budget: REPORT_P95_MS },
      { name: 'Sales rep (own): tasks per week × person', c: users.rep, body: QUERIES.trend, budget: REPORT_P95_MS },
      { name: 'Admin: win rate by owner, by closing date, 90 days (live)', c: users.admin, body: QUERIES.winRate, budget: REPORT_P95_MS },
      { name: 'Manager: funnel by stage, this year (live)', c: users.mgr, body: QUERIES.funnel, budget: REPORT_P95_MS },
    ];
    const rows: string[] = [];
    for (const s of scenarios) {
      const { times, source } = await measure(s.c, s.body, REQUESTS);
      const p95 = pct(times, 95);
      rows.push(`| ${s.name} | ${source} | ${REQUESTS} | ${pct(times, 50).toFixed(1)} | ${p95.toFixed(1)} | ${s.budget} | ${p95 < s.budget ? '✅' : '❌'} |`);
      expect.soft(p95, s.name).toBeLessThan(s.budget);
    }

    // The operational list alone, then while three report loops (the tenant's concurrency limit) run without pause.
    const alone = await listP95(users.rep, LIST_REQUESTS);
    let running = true;
    let reportsDone = 0;
    let busy = 0;
    const loop = async (c: Client, body: unknown) => {
      while (running) {
        const r = await c.post('/v1/reports/run', body);
        if (r.status === 429) busy += 1;
        else reportsDone += 1;
      }
    };
    const loops = [loop(users.admin, QUERIES.trendLive), loop(users.mgr, QUERIES.overdue), loop(users.admin, QUERIES.funnel), loop(users.admin, QUERIES.winRate)];
    const t2 = performance.now();
    const loaded = await listP95(users.rep, LIST_REQUESTS);
    const window = (performance.now() - t2) / 1000;
    running = false;
    await Promise.all(loops);
    const [a50, a95, l50, l95] = [pct(alone, 50), pct(alone, 95), pct(loaded, 50), pct(loaded, 95)];
    // Budget: under report load the list's p95 is at most twice its unloaded p95 plus 50 ms (one database, one machine:
    // the CPU is shared; a read replica takes it apart, ADR-0028 §4).
    const listBudget = a95 * 2 + 50;
    expect.soft(l95, 'task list p95 while reports run').toBeLessThan(listBudget);

    const out = resolve(__dirname, '../../../../docs/perf');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'p11-reports.md'), [
      '# Rapor motoru performansı (P11b)',
      '',
      `> Üretildi: ${new Date().toISOString()} · \`pnpm --filter @flexa/api test:perf\` · ${TASKS} görev (120 güne yayılmış, %60'ı kapalı, dört sahip), ${OPPS} B2B fırsat (%40 kazanılmış, %20 kaybedilmiş). Senaryo başına ${REQUESTS} ardışık istek (3 ısınma isteği hariç). Önbellek kapalı: her istek hesaplanır.`,
      '> Ölçüm süreç içi (Fastify inject): kimlik doğrulama, tenant guard, okuma predicate’i ve rapor kapsamı (RLS dahil), rapor havuzu, salt okunur işlem ve tenant semaforu dahil. PostgreSQL 18 kapsayıcıda; rapor havuzu birincil veritabanında ayrı bir havuz (okuma kopyası yok).',
      '',
      '## Rapor sorguları',
      '',
      '| Senaryo | Kaynak | İstek | p50 (ms) | p95 (ms) | Hedef p95 (ms) | Sonuç |',
      '|---|---|---|---|---|---|---|',
      ...rows,
      '',
      '## Özet tablo',
      '',
      `- İlk kurulum (görev ve fırsat, bütün geçmiş): ${full.toFixed(0)} ms, ${String(built)} satır.`,
      `- Artımlı yenileme (yalnızca değişen gün): ${incremental.toFixed(0)} ms.`,
      '',
      '## Operasyonel liste, rapor yükü altında',
      '',
      `Satış temsilcisinin görev listesi (\`GET /v1/tasks?limit=50\`), ${LIST_REQUESTS} ardışık istek. Yük: dört rapor döngüsü (Admin ve Yönetici; canlı ve özet sorgular) beklemeden çalışır. Tenant başına en çok üç rapor aynı anda hesaplanır, fazlası 429 alır.`,
      '',
      '| Durum | p50 (ms) | p95 (ms) |',
      '|---|---|---|',
      `| Yüksüz | ${a50.toFixed(1)} | ${a95.toFixed(1)} |`,
      `| Rapor yükü altında | ${l50.toFixed(1)} | ${l95.toFixed(1)} |`,
      '',
      `- Ölçüm penceresinde ${String(reportsDone)} rapor hesaplandı (${(reportsDone / window).toFixed(1)} rapor/sn); ${String(busy)} istek eşzamanlılık sınırına takıldı (429 \`REPORT_BUSY\`).`,
      `- Hedef: yük altında liste p95'i yüksüz p95'in 2 katı + 50 ms'nin altında kalır (${listBudget.toFixed(0)} ms): ${l95 < listBudget ? '✅' : '❌'}. Veritabanı ve makine ortaktır; okuma kopyası CPU'yu da ayırır.`,
      '- Neden yormuyor:',
      '  - Geniş kapsamlı geniş raporlar özet tablodan okunur; özet tablo gün, segment ve sahip başına satır tutar.',
      '  - Canlı sorgular tenant semaforuyla sınırlanır ve rapor havuzunda çalışır; operasyonel havuzun bağlantılarını almaz.',
      '  - Zaman aşımı (`REPORT_STATEMENT_TIMEOUT_MS`) kontrolden çıkan sorguyu keser.',
      '- Okuma kopyası (`REPORT_DATABASE_URL`) verildiğinde canlı sorguların CPU ve G/Ç yükü de birincilden çıkar (ADR-0028 §4).',
      '',
      '## JIT',
      '',
      '- Rapor işlemlerinde PostgreSQL JIT kapalıdır (`jit = off`, ADR-0028 §4).',
      '- Kayıt predicate’inin alt planları maliyet tahminini JIT eşiğinin üstüne çıkarıyordu. Derleme tek başına ~3,2 sn sürüyordu, sorgunun kendisi 77 ms.',
      '- İlk ölçümde temsilcinin görev raporu p95 3 535 ms, Yöneticininki 4 340 ms idi. JIT kapatılınca yukarıdaki değerlere indi.',
      '- Operasyonel liste (temsilcinin görev listesi, yüksüz p50 ~260 ms) aynı predicate’i kullanır ve aynı nedenden etkileniyor olabilir. Bu, rapor motorunun dışında ayrı bir iş olarak ölçülecek.',
      '',
    ].join('\n'));
  }, 1_800_000);
});
