import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlmServer } from '@flexa/ai-gateway';
import { superQuery } from '@flexa/db/testing';
import { Queue } from 'bullmq';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AI_QUEUE } from '../src/modules/ai/ai-jobs.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P12a (G11 acceptance, AIG-01, AIG-05): tenant A's data never reaches tenant B's prompt, cache or queue — however the
// requests interleave — and no prompt or model answer is stored anywhere (schema and code scanned).

let h: Harness;
const fake = new FakeLlmServer();
beforeAll(async () => {
  const url = await fake.listen();
  h = await startHarness({ AI_BASE_URL: url, AI_TIMEOUT_MS: '3000', AI_USER_RPM: '600' });
});
afterAll(async () => { await h.close(); await fake.close(); });

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};

async function tenant(marker: string) {
  const admin = await signupAndLogin(h);
  ok(await admin.c.post('/v1/modules/ai_assistant/enable'));
  const cur = ok(await admin.c.get('/v1/config/ai_assistant.settings?scope=tenant'));
  ok(await admin.c.req('PUT', '/v1/config/ai_assistant.settings?scope=tenant', { value: { ...(cur.effective as Json), enabled: true } }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
  const email = `${uniq('rep')}@firma.test`;
  ok(await admin.c.post('/v1/invitations', { email, roleKey: 'sales_rep' }), 201);
  const rep = new Client(h.app);
  ok(await rep.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: `Temsilci ${marker}` }));
  ok(await rep.post('/v1/auth/login', { email, password: PASSWORD }));
  for (let i = 0; i < 3; i++) ok(await rep.post('/v1/tasks', { title: `${marker} görevi ${String(i)}` }), 201);
  ok(await admin.c.req('PUT', '/v1/ai/glossary', { entries: [{ term: `${marker} terimi`, meaning: `${marker} anlamı` }] }));
  return { ...admin, rep, marker };
}

describe('tenant isolation of the AI hat (AIG-01) and no stored prompts (AIG-05)', () => {
  it('interleaved and concurrent requests of two tenants never carry the other’s data in prompt, cache or queue', async () => {
    const a = await tenant('ALFA7');
    const b = await tenant('BETA9');
    fake.received.length = 0;
    // Sequential, alternating, then all at once (the gateway and its circuit breaker are shared).
    for (let i = 0; i < 3; i++) {
      ok(await a.rep.post('/v1/ai/preview', {}));
      ok(await b.rep.post('/v1/ai/preview', {}));
      ok(await a.rep.post('/v1/tasks', { title: `ALFA7 ek ${String(i)}` }), 201);
      ok(await b.rep.post('/v1/tasks', { title: `BETA9 ek ${String(i)}` }), 201);
    }
    const all = await Promise.all([...Array.from({ length: 4 }, () => a.rep.post('/v1/ai/preview', {})), ...Array.from({ length: 4 }, () => b.rep.post('/v1/ai/preview', {}))]);
    for (const r of all) expect(r.status).toBe(200);
    // Answers: each tenant's packet holds its own records only.
    for (const r of all.slice(0, 4)) expect(JSON.stringify(r.body)).not.toContain('BETA9');
    for (const r of all.slice(4)) expect(JSON.stringify(r.body)).not.toContain('ALFA7');

    // Prompts: every prompt is one tenant's, never both.
    const prompts = fake.received.map((x) => x.messages.map((m) => m.content).join('\n'));
    expect(prompts.length).toBeGreaterThanOrEqual(6);
    for (const p of prompts) expect(p.includes('ALFA7') && p.includes('BETA9')).toBe(false);
    expect(prompts.some((p) => p.includes('ALFA7'))).toBe(true);
    expect(prompts.some((p) => p.includes('BETA9'))).toBe(true);

    // Cache: every AI key (the queue's own `bull:ai:*` keys aside) is under its tenant, with only that tenant's data.
    const keys = (await h.redis.keys('*:ai:*')).filter((k) => !k.startsWith('bull:'));
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(k.startsWith(`tenant:${a.tenantId}:`) || k.startsWith(`tenant:${b.tenantId}:`)).toBe(true);
      const v = (await h.redis.type(k)) === 'string' ? (await h.redis.get(k)) ?? '' : '';
      if (k.startsWith(`tenant:${a.tenantId}:`)) expect(v).not.toContain('BETA9');
      else expect(v).not.toContain('ALFA7');
    }

    // Queue: a job carries ids only, no data of anyone.
    ok(await a.rep.post('/v1/ai/jobs', {}), 202);
    const q = new Queue(AI_QUEUE, { connection: h.redis.duplicate() });
    try {
      const jobs = await q.getJobs(['waiting', 'prioritized', 'delayed', 'active', 'completed']);
      expect(jobs.length).toBeGreaterThan(0);
      for (const j of jobs) {
        expect(Object.keys(j.data as Json).sort()).toEqual(['feature', 'jobId', 'tenantId', 'userId']);
        expect(JSON.stringify(j.data)).not.toMatch(/ALFA7|BETA9/);
      }
    } finally {
      await q.close();
    }
  });

  it('no table holds a prompt or a raw model answer; only the two output tables keep the checked result', async () => {
    // B164: the daily summary and the person report are what the person asked for and are kept — as the checked
    // result (the engine's packet and the validated narrative), in one `content` column each. Nothing else.
    const cols = await sql(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name LIKE 'ai\\_%' AND column_name ~ '(^|_)(prompt|response|answer|messages?|content|completion|text|body)(_|$)'
        AND column_name NOT IN ('prompt_tokens', 'completion_tokens') ORDER BY table_name`);
    expect(cols.map((c) => `${String(c.table_name)}.${String(c.column_name)}`)).toEqual(['ai_report_runs.content', 'ai_summaries.content']);
    // The API's AI code: no INSERT or UPDATE writes the model's raw text or the messages; a narrative is stored only
    // into those two tables, and only as the checked result.
    const dir = join(__dirname, '../src/modules/ai');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const stmt of src.match(/(INSERT INTO|UPDATE)\s+[a-z_]+[^`]*/g) ?? []) {
        expect(stmt, `${f}: ${stmt.slice(0, 80)}`).not.toMatch(/\b(r\.text|messages)\b/);
        if (/\b(narrative|content)\b/.test(stmt)) {
          expect(stmt, `${f}: ${stmt.slice(0, 80)}`).toMatch(/^(INSERT INTO|UPDATE) (ai_summaries|ai_report_runs)\b/);
          expect(stmt, `${f}: ${stmt.slice(0, 120)}`).toContain('JSON.stringify(result)');
        }
      }
    }
  });
});
