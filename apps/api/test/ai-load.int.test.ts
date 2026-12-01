import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlmServer } from '@flexa/ai-gateway';
import { superQuery } from '@flexa/db/testing';
import { AiJobsService, SUMMARY_SPREAD_MS, spreadDelay } from '../src/modules/ai/ai-jobs.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// Morning load (P12d, docs/p12-plan.md §21): many people's scheduled summaries run against a slow model while another
// module is used. The AI queue is its own, tenant-fair and limited in concurrency; the other module's latency must stay
// within bounds. The figures are written to docs/ai/load-run.json for docs/ai/load.md. In production the worker runs in
// the automation process, apart from the API; here both share one process, so this is the harder case.

const PEOPLE = 30;
const MODEL_MS = 400;
let h: Harness;
const fake = new FakeLlmServer();
beforeAll(async () => {
  const url = await fake.listen();
  h = await startHarness({ AI_BASE_URL: url, AI_TIMEOUT_MS: '5000', AI_USER_RPM: '600', AI_TENANT_CONCURRENCY: '4' });
});
afterAll(async () => { fake.mode = 'ok'; await h.close(); await fake.close(); });

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const p95 = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] ?? 0; };
async function timed(c: Client, n: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    ok(await c.get('/v1/tasks?limit=50'));
    out.push(performance.now() - t0);
  }
  return out;
}

describe('morning summary load (G13)', () => {
  it('spreads the morning, runs every summary once, and leaves the task list fast', async () => {
    // The spread: fixed per person, inside the window, and not everyone at the same moment.
    const offsets = Array.from({ length: 200 }, (_, i) => spreadDelay(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, SUMMARY_SPREAD_MS));
    expect(Math.max(...offsets)).toBeLessThan(SUMMARY_SPREAD_MS);
    expect(new Set(offsets.map((o) => Math.floor(o / 60_000))).size).toBeGreaterThanOrEqual(8);

    const admin = await signupAndLogin(h);
    ok(await admin.c.post('/v1/modules/ai_assistant/enable'));
    // More people than the trial plan allows (the plan's user limit is not what is measured here).
    await sql(`UPDATE tenant_plans SET limit_overrides = '{"users": 100}' WHERE tenant_id = $1`, [admin.tenantId]);
    const cur = ok(await admin.c.get('/v1/config/ai_assistant.settings?scope=tenant'));
    ok(await admin.c.req('PUT', '/v1/config/ai_assistant.settings?scope=tenant', { value: { ...(cur.effective as Json), enabled: true } }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
    ok(await admin.c.req('PUT', '/v1/config/ai_assistant.summary?scope=tenant', { value: { enabled: true, time: '00:00', email: false } }, { 'if-match': '0' }));
    const ids: string[] = [];
    for (let i = 0; i < PEOPLE; i++) {
      const email = `${uniq('load')}@firma.test`;
      ok(await admin.c.post('/v1/invitations', { email, roleKey: 'sales_rep' }), 201);
      const c = new Client(h.app);
      ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: `Kişi ${String(i)}` }));
      const id = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
      ok(await c.post('/v1/tasks', { title: `İş ${String(i)}` }), 201);
      ids.push(id);
    }
    for (let i = 0; i < 20; i++) ok(await admin.c.post('/v1/tasks', { title: `Yönetici işi ${String(i)}` }), 201);

    const baseline = await timed(admin.c, 40);
    fake.mode = 'slow';
    fake.slowMs = MODEL_MS;
    const jobs = h.app.get(AiJobsService);
    jobs.startWorker();
    const started = performance.now();
    // The burst: everyone due at once, no spread (the worst case the spread exists to avoid).
    expect(await jobs.scheduleDue(0)).toBeGreaterThanOrEqual(PEOPLE);
    const underLoad = await timed(admin.c, 40);
    const done = async () => Number((await sql(`SELECT count(*)::int AS n FROM ai_summaries WHERE tenant_id = $1 AND scheduled_at IS NOT NULL`, [admin.tenantId]))[0]?.n);
    // Everyone in the workspace is due: the people and the Admin.
    for (let i = 0; i < 600 && (await done()) < PEOPLE + 1; i++) await new Promise((r) => setTimeout(r, 200));
    const drained = performance.now() - started;
    expect(await done()).toBe(PEOPLE + 1);
    // Once each: a second pass queues nobody of this workspace.
    const again = await sql(`SELECT count(*)::int AS n FROM app.ai_summaries_due(100000) WHERE tenant_id = $1`, [admin.tenantId]);
    expect(again[0]?.n).toBe(0);

    const result = {
      measuredAt: new Date().toISOString(), people: PEOPLE, modelMs: MODEL_MS, tenantConcurrency: 4,
      taskListP95Ms: { baseline: Math.round(p95(baseline)), underLoad: Math.round(p95(underLoad)) },
      drainMs: Math.round(drained),
    };
    writeFileSync(resolve(__dirname, '../../../docs/ai/load-run.json'), `${JSON.stringify(result, null, 2)}\n`);
    // The other module stays fast: within 3× its own baseline, and never above 750 ms at p95.
    expect(result.taskListP95Ms.underLoad).toBeLessThanOrEqual(Math.max(3 * result.taskListP95Ms.baseline, 250));
    expect(result.taskListP95Ms.underLoad).toBeLessThan(750);
  });
});
