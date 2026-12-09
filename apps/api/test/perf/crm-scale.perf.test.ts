import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql as dsql, type Db, type SQL } from '@flexa/db';
import { superQuery } from '@flexa/db/testing';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness } from '../harness';

// P13b (docs/p13-plan.md §10, G10 and Faz 8): a workspace at scale — 500 people in 20 teams, 20 000 accounts,
// 20 000 B2B opportunities and 100 000 tasks owned across all of them. The list APIs answer with p95 < 200 ms for
// the Admin (everything), a manager (own team: the team predicate) and a sales rep (own records); the manager board
// with p95 < 1 s. Measured in-process (Fastify inject) against PostgreSQL 18; written to docs/perf/p13-crm-scale.md.
const USERS = 500;
const TEAMS = 20;
const ACCOUNTS = 20_000;
const OPPS = 20_000;
const TASKS = 100_000;
const REQUESTS = 150;
const LIST_P95_MS = 200;
const BOARD_P95_MS = 1_000;
const BOARD_REQUESTS = 40;

let h: Harness;
let tenantId = '';
let admin: Client;
let mgr: Client;
let rep: Client;
/** A sales rep whose team has a sharing rule that matches every task (the worst case for the list's id union). */
let wide: Client;
let mgrId = '';
let repId = '';
const SUPER = () => process.env.TEST_SUPER_DATABASE_URL!;
const pct = (s: number[], p: number) => s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] ?? 0;

/** Runs one request and explains every statement it sends (EXPLAIN ANALYZE in a savepoint, then the statement
 *  itself), keeping the plan of the slowest: the query the app really runs, not a hand-written copy of it. */
/** The statement's literal text (its parameters left out), enough to recognise it. */
function textOf(q: unknown): string {
  const chunks = (q as { queryChunks?: unknown[] }).queryChunks ?? [];
  return chunks.map((c) => {
    const v = (c as { value?: unknown }).value;
    if (Array.isArray(v)) return v.join('');
    return (c as { queryChunks?: unknown }).queryChunks ? textOf(c) : ' ';
  }).join('');
}

async function planOf(client: Client, url: string, table: RegExp): Promise<string[]> {
  const original = h.db.withTenant.bind(h.db);
  const plans: { ms: number; lines: string[] }[] = [];
  const explaining = (tx: Db): Db => new Proxy(tx, {
    get(target, prop) {
      if (prop !== 'execute') {
        const v: unknown = Reflect.get(target, prop);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      }
      return async (q: SQL) => {
        // Only the list's own read (the guard's and the context's statements are left alone).
        if (!table.test(textOf(q))) return target.execute(q);
        try {
          const lines = await target.transaction(async (sp) => (await sp.execute<{ 'QUERY PLAN': string }>(dsql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${q}`)).rows.map((r) => r['QUERY PLAN']));
          const ms = Number(/Execution Time: ([\d.]+)/.exec(lines.join('\n'))?.[1] ?? 0);
          plans.push({ ms, lines });
        } catch {
          // Not explainable (SET, a function call): run it as it is.
        }
        return target.execute(q);
      };
    },
  });
  h.db.withTenant = (ctx, fn) => original(ctx, (tx) => fn(explaining(tx)));
  try {
    const r = await client.get(url);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  } finally {
    h.db.withTenant = original;
  }
  // Literal id lists (team members, queues) are shortened: the plan's shape is what the report is for.
  const short = (line: string) => line.replace(/'\{(?:[0-9a-f-]{36},)+[0-9a-f-]{36}\}'/g, (m) => `'{${String(m.split(',').length)} kimlik}'`);
  const noise = /^\s*(Buffers:|Index Searches:|Heap Fetches:|Planning:$)/;
  return (plans.sort((x, y) => y.ms - x.ms)[0]?.lines ?? ['(no statement)']).filter((l) => !noise.test(l)).map(short);
}

async function member(role: string) {
  const email = `${uniq(role)}@firma.test`;
  await admin.post('/v1/invitations', { email, roleKey: role });
  const c = new Client(h.app);
  await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: role });
  const userId = ((await c.post('/v1/auth/login', { email, password: PASSWORD })).body.user as { id: string }).id;
  return { c, userId };
}

beforeAll(async () => {
  h = await startHarness();
  const a = await signupAndLogin(h);
  admin = a.c;
  tenantId = a.tenantId;
  for (const m of ['crm', 'sales_b2b']) await admin.post(`/v1/modules/${m}/enable`);
  const m = await member('manager');
  const r = await member('sales_rep');
  mgr = m.c; mgrId = m.userId; rep = r.c; repId = r.userId;
  const team = String((await admin.post('/v1/teams', { name: 'Ekip 01' })).body.id);
  await admin.put(`/v1/teams/${team}/members/${mgrId}`, { role: 'manager' });
  await admin.put(`/v1/teams/${team}/members/${repId}`, { role: 'member' });
  const w = await member('sales_rep');
  wide = w.c;
  const open = String((await admin.post('/v1/teams', { name: 'Ekip 00 (paylaşım)' })).body.id);
  await admin.put(`/v1/teams/${open}/members/${w.userId}`, { role: 'member' });
  const rule = await admin.post('/v1/sharing/rules', { resourceType: 'task', name: 'Tüm görevler', criteria: 'priority >= 0', granteeTeamId: open });
  if (rule.status !== 201) throw new Error(`sharing rule: ${JSON.stringify(rule.body)}`);
  await superQuery(SUPER(), `UPDATE tenant_plans SET limit_overrides = limit_overrides || '{"records": 1000000, "users": 1000}'::jsonb WHERE tenant_id = $1`, [tenantId]);

  // The other 19 teams and the rest of the 500 people (sales reps, 25 to a team; they never sign in).
  await superQuery(SUPER(), `INSERT INTO teams (tenant_id, name) SELECT $1, 'Ekip ' || lpad(g::text, 2, '0') FROM generate_series(2, ${TEAMS}) g`, [tenantId]);
  const others = USERS - 4;
  await superQuery(SUPER(), `
    WITH u AS (
      INSERT INTO users (email, display_name, email_verified_at)
      SELECT 'perf-' || $2 || '-' || g || '@firma.test', 'Temsilci ' || g, now() FROM generate_series(1, ${others}) g RETURNING id),
    mb AS (INSERT INTO memberships (tenant_id, user_id) SELECT $1, id FROM u RETURNING user_id),
    ur AS (INSERT INTO user_roles (tenant_id, user_id, role_id) SELECT $1, user_id, (SELECT id FROM roles WHERE tenant_id = $1 AND key = 'sales_rep') FROM mb RETURNING user_id)
    SELECT count(*) FROM ur`, [tenantId, uniq('t')]);
  await superQuery(SUPER(), `
    INSERT INTO team_members (tenant_id, team_id, user_id)
    SELECT $1, t.id, p.user_id
    FROM (SELECT user_id, row_number() OVER (ORDER BY user_id) AS n FROM memberships m
          WHERE tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM team_members tm WHERE tm.tenant_id = $1 AND tm.user_id = m.user_id)
            AND NOT EXISTS (SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ur.tenant_id = $1 AND ur.user_id = m.user_id AND ro.key = 'admin')) p
    JOIN (SELECT id, row_number() OVER (ORDER BY name) AS n FROM teams WHERE tenant_id = $1 AND name ~ '^Ekip [0-9]{2}$') t ON t.n = 1 + (p.n - 1) % ${TEAMS}`, [tenantId]);

  // Owners: everyone but the Admin, in a fixed order (the manager's team gets its share like every other).
  const owners = `(SELECT array_agg(user_id ORDER BY user_id) FROM team_members WHERE tenant_id = $1)`;
  await superQuery(SUPER(), `
    INSERT INTO accounts (tenant_id, name, industry, segments, owner_user_id, created_by, created_at)
    SELECT $1, 'Firma ' || g, (ARRAY['Enerji', 'Lojistik', 'Perakende', 'Sağlık', 'Yazılım'])[1 + g % 5], '{b2b}', o.a[1 + g % cardinality(o.a)], o.a[1 + g % cardinality(o.a)], now() - g * interval '7 minutes'
    FROM generate_series(1, ${ACCOUNTS}) g, LATERAL (SELECT ${owners} AS a) o`, [tenantId]);
  const tpl = (await admin.post('/v1/opportunities', { name: 'Şablon', segment: 'b2b', currency: 'TRY', amount: '1000' })).body;
  if (!tpl.id) throw new Error(`template opportunity: ${JSON.stringify(tpl)}`);
  await superQuery(SUPER(), `
    INSERT INTO opportunities (tenant_id, name, pipeline_id, workflow_id, status_id, segment, amount, currency, probability, account_id, owner_user_id, created_by, created_at, updated_at)
    SELECT t.tenant_id, 'Fırsat ' || g, t.pipeline_id, t.workflow_id, t.status_id, 'b2b', 1000 + g % 9000, 'TRY', 30, ac.id, ac.owner_user_id, ac.owner_user_id, now() - g * interval '7 minutes', now()
    FROM opportunities t, generate_series(1, ${OPPS}) g
    JOIN (SELECT id, owner_user_id, row_number() OVER (ORDER BY id) AS n FROM accounts WHERE tenant_id = $1) ac ON ac.n = g
    WHERE t.tenant_id = $1 AND t.id = $2`, [tenantId, tpl.id]);
  const [status] = await superQuery<{ id: string; workflow_id: string }>(SUPER(), `
    SELECT s.id, s.workflow_id FROM statuses s JOIN workflows w ON w.id = s.workflow_id WHERE s.tenant_id = $1 AND s.is_initial AND w.resource_type = 'task' AND w.is_default LIMIT 1`, [tenantId]);
  await superQuery(SUPER(), `
    INSERT INTO tasks (tenant_id, title, workflow_id, status_id, priority, owner_type, owner_id, owner_user_id, assignee_user_id, position, created_by, created_at, due_at, updated_at)
    SELECT $1, 'Görev ' || g, $2, $3, g % 5, 'user', x.u, x.u, x.u, 'a' || lpad(g::text, 7, '0'), x.u, now() - g * interval '1 minute', now() + ((g % 30) - 10) * interval '1 day', now()
    FROM generate_series(1, ${TASKS}) g, LATERAL (SELECT ${owners} AS a) o, LATERAL (SELECT o.a[1 + g % cardinality(o.a)] AS u) x`,
  [tenantId, status!.workflow_id, status!.id]);
  await superQuery(SUPER(), 'ANALYZE users; ANALYZE memberships; ANALYZE team_members; ANALYZE accounts; ANALYZE opportunities; ANALYZE tasks; ANALYZE record_registry');
}, 900_000);

afterAll(async () => { await h.close(); });

describe(`CRM at scale (${USERS} people, ${ACCOUNTS} accounts, ${OPPS} opportunities, ${TASKS} tasks)`, () => {
  it(`lists answer with p95 < ${LIST_P95_MS} ms and the manager board with p95 < ${BOARD_P95_MS} ms`, async () => {
    const counts = await superQuery<{ who: string; n: string }>(SUPER(), `
      SELECT 'people' AS who, count(*)::text AS n FROM memberships WHERE tenant_id = $1
      UNION ALL SELECT 'team', count(*)::text FROM tasks WHERE tenant_id = $1 AND owner_user_id IN (SELECT user_id FROM team_members WHERE team_id = (SELECT team_id FROM team_members WHERE tenant_id = $1 AND user_id = $2))
      UNION ALL SELECT 'rep', count(*)::text FROM tasks WHERE tenant_id = $1 AND owner_user_id = $3`, [tenantId, mgrId, repId]);
    const n = Object.fromEntries(counts.map((c) => [c.who, Number(c.n)]));
    expect(n.people).toBe(USERS);
    expect(n.rep).toBeGreaterThan(0);

    const scenarios: { name: string; who: string; client: Client; url: string; budget: number; requests: number }[] = [];
    const lists: [string, string][] = [
      ['Görevler, en yeni', '/v1/tasks?limit=50'],
      ['Görevler, öncelik ≥ 3', `/v1/tasks?limit=50&q=${encodeURIComponent('priority >= 3')}`],
      ['Firmalar, en yeni', '/v1/accounts?limit=50'],
      ['Firmalar, sektör = Enerji, ada göre', `/v1/accounts?limit=50&sort=name&q=${encodeURIComponent('industry = "Enerji"')}`],
      ['Fırsatlar, en yeni', '/v1/opportunities?limit=50'],
      ['Fırsatlar, tutar > 5000', `/v1/opportunities?limit=50&q=${encodeURIComponent('amount > 5000')}`],
    ];
    for (const [who, client] of [['Admin', admin], ['Yönetici (ekip)', mgr], ['Temsilci (kendi)', rep], ['Temsilci (kural: tüm görevler)', wide]] as const) {
      for (const [name, url] of lists) {
        if (client === wide && !url.startsWith('/v1/tasks')) continue;
        scenarios.push({ name, who, client, url, budget: LIST_P95_MS, requests: REQUESTS });
      }
    }
    scenarios.push({ name: 'Yönetici paneli, bugün', who: 'Yönetici (ekip)', client: mgr, url: '/v1/manager/board?period=today', budget: BOARD_P95_MS, requests: BOARD_REQUESTS });
    scenarios.push({ name: 'Yönetici paneli, ay', who: 'Yönetici (ekip)', client: mgr, url: '/v1/manager/board?period=month', budget: BOARD_P95_MS, requests: BOARD_REQUESTS });

    const only = process.env.PERF_ONLY ? new RegExp(process.env.PERF_ONLY) : null;
    const rows: string[] = [];
    for (const s of scenarios.filter((x) => !only || only.test(`${x.who}: ${x.name}`))) {
      for (let i = 0; i < 5; i++) await s.client.get(s.url);
      const times: number[] = [];
      for (let i = 0; i < s.requests; i++) {
        const t0 = performance.now();
        const r = await s.client.get(s.url);
        times.push(performance.now() - t0);
        expect(r.status, `${s.who} ${s.url}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(200);
        if (Array.isArray(r.body.data)) expect((r.body.data as unknown[]).length, `${s.who} ${s.url}`).toBeGreaterThan(0);
      }
      times.sort((x, y) => x - y);
      const p95 = pct(times, 95);
      rows.push(`| ${s.who} | ${s.name} | ${s.requests} | ${pct(times, 50).toFixed(1)} | ${p95.toFixed(1)} | ${pct(times, 99).toFixed(1)} | ${s.budget} | ${p95 < s.budget ? '✅' : '❌'} |`);
      expect.soft(p95, `${s.who}: ${s.name}`).toBeLessThan(s.budget);
    }

    // What the database does for the scoped lists, as the app sends it (app role, RLS, the authorization predicate).
    const planned: [string, Client, string, RegExp][] = [
      ['Yöneticinin görev listesi', mgr, '/v1/tasks?limit=50', /^\s*(WITH|SELECT)[\s\S]*FROM tasks t JOIN statuses[\s\S]*ORDER BY/],
      ['Kuralla tüm görevleri gören temsilcinin görev listesi', wide, '/v1/tasks?limit=50', /^\s*(WITH|SELECT)[\s\S]*FROM tasks t JOIN statuses[\s\S]*ORDER BY/],
      ['Temsilcinin görev listesi', rep, '/v1/tasks?limit=50', /^\s*(WITH|SELECT)[\s\S]*FROM tasks t JOIN statuses[\s\S]*ORDER BY/],
      ['Yöneticinin tutarı 5000 üstü fırsatları', mgr, `/v1/opportunities?limit=50&q=${encodeURIComponent('amount > 5000')}`, /^\s*(WITH|SELECT)[\s\S]*FROM opportunities t[\s\S]*ORDER BY/],
    ];
    const plans: string[] = [];
    for (const [title, client, url, table] of planned) plans.push(`## ${title} (\`${url}\`)`, '', '```text', ...(await planOf(client, url, table)), '```', '');

    const out = resolve(__dirname, '../../../../docs/perf');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'p13-crm-scale.md'), [
      '# CRM ölçek performansı (P13b, G10)',
      '',
      `> Üretildi: ${new Date().toISOString()} · \`pnpm --filter @flexa/api test:perf\` · ${USERS} kişi (${TEAMS} ekip), ${ACCOUNTS} firma, ${OPPS} B2B fırsat, ${TASKS} görev; sahiplikler herkese dağıtılmış.`,
      `> Yöneticinin ekibi ${n.team} görev, temsilcinin kendisi ${n.rep} görev görür. Ölçüm süreç içi (Fastify inject): kimlik doğrulama, tenant guard, RLS, yetki predicate'i ve JSON serileştirme dahil; ağ gecikmesi hariç. Senaryo başına 5 ısınma isteği hariç ardışık istekler.`,
      '',
      '| Kim | Senaryo | İstek | p50 (ms) | p95 (ms) | p99 (ms) | Hedef p95 (ms) | Sonuç |',
      '|---|---|---|---|---|---|---|---|',
      ...rows,
      '',
      '## Uygulamanın gönderdiği sorguların planları (EXPLAIN ANALYZE, en yavaş deyim)',
      '',
      ...plans,
    ].join('\n'));
  }, 1_800_000);
});
