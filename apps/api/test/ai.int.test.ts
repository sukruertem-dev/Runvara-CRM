import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlmServer } from '@flexa/ai-gateway';
import { superQuery } from '@flexa/db/testing';
import { generateTotpCode } from '@flexa/security';
import { AiJobsService } from '../src/modules/ai/ai-jobs.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P12a (docs/p12-plan.md §8, G11 acceptance): the AI hat over a deterministic fake model server. The packet comes from
// the report engine with the caller's rights; the narrative is checked against it; without a model (off, kill switch,
// unreachable, slow, rejected, quota) the packet alone is the answer; the model can be swapped without code changes;
// jobs carry ids only and are the asker's.

let h: Harness;
const fake = new FakeLlmServer();
beforeAll(async () => {
  const url = await fake.listen();
  h = await startHarness({ AI_BASE_URL: url, AI_TIMEOUT_MS: '1500' });
});
afterAll(async () => { await h.close(); await fake.close(); });

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const code = (r: Res): unknown => r.body.code;
const A = '/v1/ai';

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId };
}
async function operator(): Promise<Client> {
  const { c, email } = await signupAndLogin(h);
  const setup = ok(await c.post('/v1/me/mfa/totp/setup'));
  const confirm = ok(await c.post('/v1/me/mfa/totp/confirm', { code: generateTotpCode(setup.secret as string) }));
  const [u] = await sql('SELECT id FROM users WHERE email = $1', [email]);
  await sql('INSERT INTO platform_operators (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u!.id]);
  const op = new Client(h.app);
  const step = ok(await op.post('/v1/auth/login', { email, password: PASSWORD }));
  ok(await op.post('/v1/auth/mfa/verify', { mfaToken: step.mfaToken, recoveryCode: (confirm.recoveryCodes as string[])[0] }));
  return op;
}
async function setup() {
  const admin = await signupAndLogin(h);
  ok(await admin.c.post('/v1/modules/ai_assistant/enable'));
  const rep = await member(admin.c, 'sales_rep');
  const other = await member(admin.c, 'sales_rep');
  return { ...admin, rep, other };
}
type W = Awaited<ReturnType<typeof setup>>;
const setAi = async (w: W, value: Json) => {
  const cur = ok(await w.c.get('/v1/config/ai_assistant.settings?scope=tenant'));
  return ok(await w.c.req('PUT', '/v1/config/ai_assistant.settings?scope=tenant', { value: { ...(cur.effective as Json), ...value } }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const metric = (r: Json, key: string) => ((r.packet as Json).metrics as Json[]).find((m) => m.key === key)?.value;
const preview = async (c: Client) => ok(await c.post(`${A}/preview`, {}));

describe('the AI hat (G11)', () => {
  it('module gate, off by default, a checked narrative from the engine’s numbers, fallbacks for every failure, scope', async () => {
    const w = await setup();
    // Module off → 404.
    ok(await w.c.post('/v1/modules/ai_assistant/disable'));
    expect(code(await w.rep.c.get(`${A}/status`))).toBe('MODULE_DISABLED');
    ok(await w.c.post('/v1/modules/ai_assistant/enable'));

    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    for (const title of ['Teklifi gönder', 'Müşteriyi ara']) ok(await w.rep.c.post('/v1/tasks', { title, dueAt: yesterday }), 201);
    ok(await w.rep.c.post('/v1/tasks', { title: 'Sözleşme taslağı' }), 201);
    ok(await w.other.c.post('/v1/tasks', { title: 'Başkasının işi' }), 201);

    // Off by default: the packet alone, said why.
    const off = await preview(w.rep.c);
    expect(off).toMatchObject({ feature: 'day', fallback: 'disabled', narrative: null, aiGenerated: false });
    expect(metric(off, 'open_tasks')).toBe(3);
    expect(metric(off, 'overdue_tasks')).toBe(2);
    // Only the caller's own records, within their rights, attributed like the report engine (assignee, else owner):
    // a task the rep owns but assigned to someone else is that person's, not in the rep's list or counts.
    const titles = ((off.packet as Json).items as Json[]).map((i) => i.title);
    expect(titles).toEqual(expect.arrayContaining(['Teklifi gönder', 'Müşteriyi ara', 'Sözleşme taslağı']));
    expect(titles).not.toContain('Başkasının işi');
    expect(fake.received).toHaveLength(0);

    // On: the narrative, with the engine's values in place of the model's placeholders, each item with its source.
    await setAi(w, { enabled: true });
    const on = await preview(w.rep.c);
    expect(on).toMatchObject({ fallback: null, aiGenerated: true, model: { key: 'qwen3-1.7b' }, cached: false });
    const items = ((on.narrative as Json).sections as Json[]).flatMap((s) => s.items as Json[]);
    expect(items.find((i) => (i.sources as string[]).includes('metric:open_tasks'))?.text).toBe('Açık görevler: 3');
    expect(items.every((i) => (i.sources as string[]).length > 0)).toBe(true);
    // What the model saw: the data block, no other person's record, no figure (placeholders only).
    const sent = fake.received.at(-1)?.messages.map((m) => m.content).join('\n') ?? '';
    expect(sent).toContain('<data>');
    expect(sent).toContain('{{metric:open_tasks}}');
    expect(sent).not.toContain('Başkasının işi');
    expect(sent).not.toMatch(/"value"/);
    expect(fake.received.at(-1)?.model).toBe('qwen3:1.7b');
    // The same data again: from the cache. New data: a new narrative.
    expect((await preview(w.rep.c)).cached).toBe(true);
    ok(await w.rep.c.post('/v1/tasks', { title: 'Yeni iş' }), 201);
    const fresh = await preview(w.rep.c);
    expect(fresh.cached).toBe(false);
    expect(metric(fresh, 'open_tasks')).toBe(4);

    // Every failure is a fallback with its reason, never an error.
    const reasonOf = async (mode: typeof fake.mode) => {
      fake.mode = mode;
      ok(await w.rep.c.post('/v1/tasks', { title: uniq('İş ') }), 201); // new data: no cache
      const r = await preview(w.rep.c);
      fake.mode = 'ok';
      expect(r.narrative).toBeNull();
      expect(((r.packet as Json).metrics as Json[]).length).toBeGreaterThan(0);
      return r.fallback;
    };
    expect(await reasonOf('free_number')).toBe('rejected');
    expect(await reasonOf('unknown_source')).toBe('rejected');
    expect(await reasonOf('not_json')).toBe('rejected');
    expect(await reasonOf('down')).toBe('unavailable');
    fake.slowMs = 3_000;
    expect(await reasonOf('slow')).toBe('timeout');

    // Metadata only, every request: no prompt or answer column anywhere.
    const reqs = await sql(`SELECT status, reason, prompt_tokens, source_count FROM ai_requests WHERE tenant_id = $1 ORDER BY created_at`, [w.tenantId]);
    expect(reqs.map((r) => r.status)).toEqual(expect.arrayContaining(['fallback', 'ok', 'rejected']));
    expect(reqs.find((r) => r.status === 'ok')?.prompt_tokens).toBeGreaterThan(0);
    const usage = ok(await w.c.get(`${A}/usage`));
    expect((usage.totals as Json).ok).toBeGreaterThanOrEqual(2);
    expect((await w.rep.c.get(`${A}/usage`)).status).toBe(403);

    // A task the rep owns but that is assigned to someone else is that person's: neither in the rep's list nor counts.
    await sql(`UPDATE tasks SET assignee_user_id = $1 WHERE tenant_id = $2 AND title = 'Sözleşme taslağı'`, [w.other.userId, w.tenantId]);
    const after = await preview(w.rep.c);
    const listed = ((after.packet as Json).items as Json[]);
    expect(listed.map((i) => i.title)).not.toContain('Sözleşme taslağı');
    expect(metric(after, 'open_tasks')).toBe(listed.length + Number((after.packet as Json).truncated));
  });

  it('kill switches (workspace and platform), glossary in the prompt, model swap without code, quota', async () => {
    const w = await setup();
    await setAi(w, { enabled: true });
    ok(await w.rep.c.post('/v1/tasks', { title: 'Hazırlık' }), 201);

    // The workspace switch: the Admin's; at once.
    expect((await w.rep.c.post(`${A}/kill-switch`, { enabled: false })).status).toBe(403);
    expect(ok(await w.c.post(`${A}/kill-switch`, { enabled: false }))).toMatchObject({ tenantEnabled: false });
    expect((await preview(w.rep.c)).fallback).toBe('disabled');
    ok(await w.c.post(`${A}/kill-switch`, { enabled: true }));
    expect(await sql(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action IN ('ai.kill_switch', 'ai.enabled')`, [w.tenantId])).toHaveLength(2);

    // Glossary: the Admin's; it reaches the prompt.
    expect((await w.rep.c.req('PUT', `${A}/glossary`, { entries: [{ term: 'Sıcak', meaning: 'x' }] })).status).toBe(403);
    ok(await w.c.req('PUT', `${A}/glossary`, { entries: [{ term: 'Sıcak fırsat', meaning: 'Bu ay kapanması beklenen fırsat' }] }));
    await preview(w.rep.c);
    expect(fake.received.at(-1)?.messages[0]?.content).toContain('Sıcak fırsat: Bu ay kapanması beklenen fırsat');

    // The platform switch and the model registry: the operator's.
    const op = await operator();
    expect((await w.c.get('/v1/operator/ai/models')).status).toBe(403);
    ok(await op.post('/v1/operator/ai/kill-switch', { enabled: false }));
    ok(await w.rep.c.post('/v1/tasks', { title: uniq('İş ') }), 201);
    expect((await preview(w.rep.c)).fallback).toBe('platform_off');
    expect(ok(await w.rep.c.get(`${A}/status`))).toMatchObject({ platformEnabled: false });
    ok(await op.post('/v1/operator/ai/kill-switch', { enabled: true }));

    // A model without a confirmed licence is refused; a new default model is used without any code change.
    expect(code(await op.req('PUT', '/v1/operator/ai/models', { key: 'unlicensed', name: 'X', serverModel: 'x', version: '1', license: 'Custom', licenseUrl: 'https://example.org', commercialOk: false, languages: ['tr'], contextTokens: 8192 })))
      .toBe('VALIDATION_FAILED');
    ok(await op.req('PUT', '/v1/operator/ai/models', { key: 'fake-next', name: 'Sonraki', serverModel: 'fake:next', version: 'v2', license: 'Apache-2.0', licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0', commercialOk: true, languages: ['tr', 'en'], contextTokens: 32768, isDefault: true }));
    try {
      ok(await w.rep.c.post('/v1/tasks', { title: uniq('İş ') }), 201);
      expect((await preview(w.rep.c)).model).toEqual({ key: 'fake-next', version: 'v2' });
      expect(fake.received.at(-1)?.model).toBe('fake:next');
    } finally {
      ok(await op.req('PUT', '/v1/operator/ai/models', { key: 'qwen3-1.7b', name: 'Qwen3 1.7B', serverModel: 'qwen3:1.7b', version: 'qwen3:1.7b', license: 'Apache-2.0', licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0', commercialOk: true, languages: ['tr', 'en'], contextTokens: 32768, isDefault: true }));
    }
    expect(await sql(`SELECT action FROM operator_actions WHERE action LIKE 'ai.%'`)).not.toHaveLength(0);

    // A monthly cap below the plan: once used, the packet alone.
    await setAi(w, { monthlyTokenLimit: 1 });
    ok(await w.rep.c.post('/v1/tasks', { title: uniq('İş ') }), 201);
    expect((await preview(w.rep.c)).fallback).toBe('quota');
    expect(ok(await w.c.get(`${A}/status`))).toMatchObject({ usage: { limit: 1 } });
  });

  it('jobs carry ids only, run with the asker’s rights again, and are theirs alone', async () => {
    const w = await setup();
    await setAi(w, { enabled: true });
    ok(await w.rep.c.post('/v1/tasks', { title: 'Kuyruk işi' }), 201);
    const jobs = h.app.get(AiJobsService);
    const job = ok(await w.rep.c.post(`${A}/jobs`, {}), 202);
    expect(job).toMatchObject({ status: 'queued', result: null });
    jobs.startWorker();
    let view: Json = job;
    for (let i = 0; i < 50 && view.status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      view = ok(await w.rep.c.get(`${A}/jobs/${String(job.id)}`));
    }
    expect(view).toMatchObject({ status: 'done', result: { feature: 'day', fallback: null } });
    expect(((view.result as Json).packet as Json).items).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Kuyruk işi' })]));
    expect((await w.other.c.get(`${A}/jobs/${String(job.id)}`)).status).toBe(404);
    expect((await w.rep.c.get(`${A}/jobs/not-a-job`)).status).toBe(404);
    // The rights change after the job ran (a field policy here bumps the rights version): the stored result is gone.
    await sql(`UPDATE memberships SET authz_version = authz_version + 1 WHERE user_id = $1`, [w.rep.userId]);
    expect((await w.rep.c.get(`${A}/jobs/${String(job.id)}`)).status).toBe(404);
  });
});
