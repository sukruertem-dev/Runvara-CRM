import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11d (docs/p11-plan.md §26, CC-17): call quality. Versioned forms; random samples of a Manager's team's calls; weighted
// scores where a failed critical criterion makes the result 0; a coaching note whose mentions reach only people who may
// read the evaluation; the agent sees the result once scored, acknowledges and answers. A35 scope throughout.

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const code = (r: Res): unknown => r.body.code;
const Q = '/v1/qa';
const note = (text: string, mention?: string) => ({
  type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }, ...(mention ? [{ type: 'mention', attrs: { kind: 'user', id: mention } }] : [])] }],
});

async function member(admin: Client, role: string, teamId?: string, teamRole: 'member' | 'manager' = 'member') {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  if (teamId) ok(await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: teamRole }));
  return { c, userId };
}

async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'call_center', 'call_qa']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const team = String(ok(await admin.c.post('/v1/teams', { name: uniq('Destek ') }), 201).id);
  const mgr = await member(admin.c, 'manager', team, 'manager');
  const agent = await member(admin.c, 'call_agent', team);
  const outsider = await member(admin.c, 'call_agent');
  const analyst = await member(admin.c, 'analyst');
  const provider = String((ok(await admin.c.post('/v1/telephony/providers', { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: uniq('tok') }), 201).provider as Json).id);
  // Yesterday: three answered calls of the agent (one 10 s long), two of the outsider, one unanswered of the agent.
  const calls: [string, number, boolean][] = [[agent.userId, 120, true], [agent.userId, 90, true], [agent.userId, 10, true], [outsider.userId, 60, true], [outsider.userId, 80, true], [agent.userId, 0, false]];
  for (const [who, talk, answered] of calls) {
    await sql(`
      INSERT INTO calls (tenant_id, provider_id, provider_call_id, direction, from_e164, to_e164, status, cause, ringing_at, answered_at, ended_at, talk_sec, agent_user_id, source)
      SELECT $1, $2, $3, 'in', '+905321119900', '+902161110000', 'ended', CASE WHEN $6 THEN 'completed' ELSE 'no_answer' END, t0, CASE WHEN $6 THEN t0 + interval '5 seconds' END, t0 + interval '3 minutes',
        CASE WHEN $6 THEN $5::int END, $4, 'webhook'
      FROM (SELECT now() - interval '1 day' AS t0) x`, [admin.tenantId, provider, uniq('c'), who, talk, answered]);
  }
  return { ...admin, team, mgr, agent, outsider, analyst };
}

const FORM = {
  name: 'Görüşme kalitesi',
  sections: [
    { title: 'Açılış', criteria: [{ key: 'greeting', label: 'Selamlama', weight: 2, type: 'scale', max: 5 }] },
    { title: 'Çözüm', criteria: [{ key: 'solved', label: 'Sorun çözüldü', weight: 3, type: 'yes_no', critical: true }] },
  ],
};

describe('call quality (CC-17)', () => {
  it('forms, sampling within scope, weighted and critical scores, coaching mentions, the agent’s acknowledgement', async () => {
    const w = await setup();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);

    // Forms: the Admin's; keys unique.
    expect(code(await w.mgr.c.post(`${Q}/forms`, FORM))).toBe('FORBIDDEN');
    expect(code(await w.c.post(`${Q}/forms`, { ...FORM, sections: [FORM.sections[0], { title: 'X', criteria: [{ key: 'greeting', label: 'Yine', weight: 1, type: 'yes_no' }] }] }))).toBe('VALIDATION_FAILED');
    const form = ok(await w.c.post(`${Q}/forms`, FORM), 201);
    expect(form).toMatchObject({ version: 1, active: true });

    // A Manager samples their team's answered calls (at least 30 s), never the outsider's.
    const s = ok(await w.mgr.c.post(`${Q}/samples`, { formId: form.id, from: yesterday, until: today, perAgent: 5, minTalkSec: 30 }), 201);
    expect(s.created).toBe(2);
    expect(code(await w.mgr.c.post(`${Q}/samples`, { formId: form.id, agentIds: [w.outsider.userId], from: yesterday, until: today, perAgent: 1 }))).toBe('FORBIDDEN');
    // Sampling again finds nothing new for the same form.
    expect(ok(await w.mgr.c.post(`${Q}/samples`, { formId: form.id, from: yesterday, until: today, perAgent: 5, minTalkSec: 30 }), 201).created).toBe(0);
    const todo = ok(await w.mgr.c.get(`${Q}/evaluations?box=todo`)).data as Json[];
    expect(todo).toHaveLength(2);
    expect(todo.every((e) => (e.agent as Json).id === w.agent.userId && e.canScore === true)).toBe(true);
    const [e1, e2] = todo.map((e) => e.id as string) as [string, string];

    // The agent does not see an evaluation still being scored.
    expect(ok(await w.agent.c.get(`${Q}/evaluations?box=mine`)).data).toEqual([]);
    expect((await w.agent.c.get(`${Q}/evaluations/${e1}`)).status).toBe(404);

    // Scoring: every criterion; weights; a mention only of someone who may read it.
    const v1 = String(todo.find((e) => e.id === e1)?.version);
    expect(code(await w.mgr.c.req('PUT', `${Q}/evaluations/${e1}`, { answers: { greeting: 4 } }, { 'if-match': v1 }))).toBe('VALIDATION_FAILED');
    expect(code(await w.mgr.c.req('PUT', `${Q}/evaluations/${e1}`, { answers: { greeting: 6, solved: 1 } }, { 'if-match': v1 }))).toBe('VALIDATION_FAILED');
    expect(code(await w.mgr.c.req('PUT', `${Q}/evaluations/${e1}`, { answers: { greeting: 4, solved: 1 }, coachingNote: note('Dış temsilci ', w.outsider.userId) }, { 'if-match': v1 }))).toBe('MENTION_TARGET_NO_ACCESS');
    expect((await w.analyst.c.req('PUT', `${Q}/evaluations/${e1}`, { answers: { greeting: 4, solved: 1 } }, { 'if-match': v1 })).status).toBe(403);
    const scored = ok(await w.mgr.c.req('PUT', `${Q}/evaluations/${e1}`, { answers: { greeting: 4, solved: 1 }, coachingNote: note('Güzel açılış, bakınız ', w.analyst.userId) }, { 'if-match': v1 }));
    // (2 × 4/5 + 3 × 1) / 5 = 92 %
    expect(scored).toMatchObject({ status: 'completed', score: 92, criticalFailed: false });
    expect(String(scored.coachingHtml)).toContain('data-kind="user"');
    expect(code(await w.mgr.c.req('PUT', `${Q}/evaluations/${e1}`, { answers: { greeting: 4, solved: 1 } }, { 'if-match': String(scored.version) }))).toBe('CONFLICT');
    // A critical "no" makes it 0.
    const v2 = String(todo.find((e) => e.id === e2)?.version);
    expect(ok(await w.mgr.c.req('PUT', `${Q}/evaluations/${e2}`, { answers: { greeting: 5, solved: 0 } }, { 'if-match': v2 }))).toMatchObject({ score: 0, criticalFailed: true });

    // Notices: the agent learns the result, the mentioned analyst can open it.
    const mention = await sql(`SELECT kind, record_type FROM notifications WHERE tenant_id = $1 AND user_id = $2`, [w.tenantId, w.analyst.userId]);
    expect(mention).toEqual([{ kind: 'mention', record_type: 'qa_evaluation' }]);
    const notices = ok(await w.analyst.c.get('/v1/notifications')).data as Json[];
    expect(notices[0]).toMatchObject({ accessible: true, link: `/qa/evaluations/${e1}` });

    // The agent: their results, acknowledgement with a response (the evaluator is told); nobody else's.
    const mine = ok(await w.agent.c.get(`${Q}/evaluations?box=mine`)).data as Json[];
    expect(mine.map((e) => e.score).sort()).toEqual([0, 92]);
    expect(mine.every((e) => e.canAcknowledge === true && e.canScore === false)).toBe(true);
    const ack = ok(await w.agent.c.post(`${Q}/evaluations/${e1}/acknowledge`, { response: 'Teşekkürler, not aldım.' }));
    expect(ack).toMatchObject({ status: 'acknowledged', agentResponse: 'Teşekkürler, not aldım.' });
    expect(code(await w.agent.c.post(`${Q}/evaluations/${e1}/acknowledge`, {}))).toBe('CONFLICT');
    expect(code(await w.mgr.c.post(`${Q}/evaluations/${e2}/acknowledge`, {}))).toBe('FORBIDDEN');
    expect(await sql(`SELECT 1 FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND source_type = 'qa_evaluation'`, [w.tenantId, w.mgr.userId])).toHaveLength(1);
    expect((await w.outsider.c.get(`${Q}/evaluations/${e1}`)).status).toBe(404);
    expect(ok(await w.outsider.c.get(`${Q}/evaluations?box=all`)).data).toEqual([]);
    expect((ok(await w.analyst.c.get(`${Q}/evaluations?box=done`)).data as Json[]).length).toBe(2);

    // A new form version; the scored evaluations keep theirs.
    const v = ok(await w.c.req('PUT', `${Q}/forms/${String(form.id)}`, { ...FORM, name: 'Görüşme kalitesi v2' }, { 'if-match': '1' }));
    expect(v).toMatchObject({ version: 2 });
    expect((ok(await w.mgr.c.get(`${Q}/evaluations/${e1}`)).form as Json).version).toBe(1);

    // Summary in scope.
    expect(ok(await w.mgr.c.get(`${Q}/summary`)).data).toEqual([{ agent: { id: w.agent.userId, displayName: expect.any(String) }, evaluations: 2, avgScore: 46, criticalFails: 1 }]);
    expect(await sql(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'qa.%'`, [w.tenantId])).toHaveLength(7);
    ok(await w.c.post('/v1/modules/call_qa/disable'));
    expect(code(await w.mgr.c.get(`${Q}/evaluations`))).toBe('MODULE_DISABLED');
  });
});
