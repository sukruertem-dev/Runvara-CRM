import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlmServer } from '@flexa/ai-gateway';
import { superQuery } from '@flexa/db/testing';
import { AiJobsService } from '../src/modules/ai/ai-jobs.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P12b (docs/p12-plan.md §12, G12 acceptance): the daily summary and the person report over a deterministic fake model.
// Figures are the report engine's; a report is gathered with the requester's rights and narrowed to its subject;
// someone else's report is logged for them; private notes stay out of others' reports; sources the requester can no
// longer open are removed when a stored report is opened; the scheduled summary runs once, in the person's own morning.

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
const A = '/v1/ai';

async function member(admin: Client, role: string, teamId?: string, teamRole: 'member' | 'manager' = 'member') {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  if (teamId) ok(await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: teamRole }));
  return { c, userId, email };
}

/** A Manager with two reps in the team, a rep outside it; CRM, B2B sales, reports and the assistant on. */
async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'sales_b2b', 'sales_tracking', 'reporting_advanced', 'ai_assistant']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const team = String(ok(await admin.c.post('/v1/teams', { name: uniq('Kurumsal ') }), 201).id);
  const mgr = await member(admin.c, 'manager', team, 'manager');
  const rep = await member(admin.c, 'sales_rep', team);
  const rep2 = await member(admin.c, 'sales_rep', team);
  const other = await member(admin.c, 'sales_rep');
  return { ...admin, team, mgr, rep, rep2, other };
}
type W = Awaited<ReturnType<typeof setup>>;
const setConfig = async (c: Client, key: string, scope: 'tenant' | 'user', value: Json) => {
  const cur = ok(await c.get(`/v1/config/${key}?scope=${scope}`));
  return ok(await c.req('PUT', `/v1/config/${key}?scope=${scope}`, { value: { ...(cur.effective as Json), ...value } }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const setAi = (w: W, value: Json) => setConfig(w.c, 'ai_assistant.settings', 'tenant', value);
const metric = (r: Json, key: string) => ((r.packet as Json).metrics as Json[]).find((m) => m.key === key)?.value;
const items = (r: Json) => (r.packet as Json).items as Json[];
const narrative = (r: Json) => ((r.narrative as Json | null)?.sections as Json[] | undefined ?? []).flatMap((s) => s.items as Json[]);
const task = async (c: Client, title: string, extra: Json = {}) => ok(await c.post('/v1/tasks', { title, ...extra }), 201);
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date());

describe('the daily summary (AIS-01…10)', () => {
  it('the role’s template with the engine’s figures, once a day under the same rights, made again when they change', async () => {
    const w = await setup();
    await setAi(w, { enabled: true });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    await task(w.rep.c, 'Teklifi gönder', { dueAt: yesterday });
    await task(w.rep.c, 'Müşteriyi ara');
    await task(w.other.c, 'Başkasının işi', { dueAt: yesterday });

    // None yet; making one: the sales template, the engine's figures, a checked narrative labelled as AI.
    expect((await w.rep.c.get(`${A}/summary`)).status).toBe(404);
    const s = ok(await w.rep.c.post(`${A}/summary`, {}));
    expect(s).toMatchObject({ template: 'sales', day: today(), result: { feature: 'summary', fallback: null, aiGenerated: true } });
    const r = s.result as Json;
    expect(metric(r, 'open_tasks')).toBe(2);
    expect(metric(r, 'overdue_tasks')).toBe(1);
    expect(metric(r, 'stale_opps')).toBe(0);
    expect(items(r).map((i) => i.title)).not.toContain('Başkasının işi');
    expect(narrative(r).every((i) => (i.sources as string[]).length > 0)).toBe(true);
    // The sections offered to the model are the fixed four (AIS-08).
    expect(fake.received.at(-1)?.messages[0]?.content).toContain('["priorities","risks","wins","next"]');

    // Once a day (AIS-10): asked again, the same one; no new model call.
    const calls = fake.received.length;
    expect(ok(await w.rep.c.get(`${A}/summary`)).id).toBe(s.id);
    expect(ok(await w.rep.c.post(`${A}/summary`, {}))).toMatchObject({ id: s.id, updatedAt: s.updatedAt });
    expect(fake.received.length).toBe(calls);
    // Refresh asks the model again (no cached answer).
    ok(await w.rep.c.post(`${A}/summary`, { refresh: true }));
    expect(fake.received.length).toBe(calls + 1);
    // Rights changed: the stored one is not shown; making it again gives a summary under the new rights.
    await sql(`UPDATE memberships SET authz_version = authz_version + 1 WHERE user_id = $1`, [w.rep.userId]);
    expect((await w.rep.c.get(`${A}/summary`)).status).toBe(404);
    const again = ok(await w.rep.c.post(`${A}/summary`, {}));
    expect(again.id).toBe(s.id);
    expect(again.updatedAt).not.toBe(s.updatedAt);

    // The model gone: the packet alone, with its reason.
    fake.mode = 'down';
    const down = ok(await w.rep2.c.post(`${A}/summary`, {}));
    fake.mode = 'ok';
    expect(down.result).toMatchObject({ narrative: null, fallback: 'unavailable', aiGenerated: false });
    expect(metric(down.result as Json, 'open_tasks')).toBe(0);
  });

  it('a Manager’s summary is the team board with their scope; an Admin’s the whole workspace', async () => {
    const w = await setup();
    await setAi(w, { enabled: true });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    await task(w.rep.c, 'Geciken', { dueAt: yesterday });
    await task(w.rep2.c, 'Açık');
    await task(w.other.c, 'Dışarıda', { dueAt: yesterday });

    const m = ok(await w.mgr.c.post(`${A}/summary`, {}));
    expect(m.template).toBe('manager');
    const board = ok(await w.mgr.c.get('/v1/manager/board?period=today'));
    const totals = (board.totals as Json).tasks as Json;
    expect(metric(m.result as Json, 'team_open_tasks')).toBe(totals.open);
    expect(metric(m.result as Json, 'team_overdue_tasks')).toBe(totals.overdue);
    expect(metric(m.result as Json, 'team_overdue_tasks')).toBe(1);
    // The people who need attention: the rep with an overdue task, not the one outside the team.
    const people = items(m.result as Json).filter((i) => i.type === 'person').map((i) => i.recordId);
    expect(people).toContain(w.rep.userId);
    expect(people).not.toContain(w.other.userId);

    const a = ok(await w.c.post(`${A}/summary`, {}));
    expect(a.template).toBe('admin');
    expect(metric(a.result as Json, 'team_overdue_tasks')).toBe(2);
  });

  it('the scheduled summary: due in the person’s own morning, delivered once through their channels, theirs alone', async () => {
    const w = await setup();
    // Not due while the assistant is off for the workspace.
    await setConfig(w.rep.c, 'ai_assistant.summary', 'user', { enabled: true, time: '00:00', email: true });
    const due = async () => (await sql(`SELECT user_id::text, to_char(day, 'YYYY-MM-DD') AS day FROM app.ai_summaries_due(100000) WHERE tenant_id = $1`, [w.tenantId]));
    expect(await due()).toEqual([]);
    await setAi(w, { enabled: true });
    // Turned off for one person, not due for them; the morning time not reached is not due either.
    await setConfig(w.rep2.c, 'ai_assistant.summary', 'user', { enabled: false });
    await setConfig(w.c, 'ai_assistant.summary', 'user', { time: '23:59' });
    const list = await due();
    expect(list).toContainEqual({ user_id: w.rep.userId, day: today() });
    expect(list.map((d) => d.user_id)).not.toContain(w.rep2.userId);
    if (new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Istanbul', hour12: false }) < '23:59') {
      expect(list.map((d) => d.user_id)).not.toContain(await sql(`SELECT id::text FROM users WHERE email = $1`, [w.email]).then((r) => r[0]?.id));
    }

    // The job (ids only) makes and delivers it; a second run delivers nothing more.
    await task(w.rep.c, 'Sabah işi');
    const jobs = h.app.get(AiJobsService);
    const run = () => jobs.process({ tenantId: w.tenantId, userId: w.rep.userId, feature: 'summary', jobId: uniq('j'), date: today() });
    // Queued, then turned off (by the person, or AI by the Admin) before it ran: nothing is made or delivered.
    await setConfig(w.rep.c, 'ai_assistant.summary', 'user', { enabled: false });
    await run();
    await setConfig(w.rep.c, 'ai_assistant.summary', 'user', { enabled: true });
    await setAi(w, { enabled: false });
    await run();
    expect(await sql(`SELECT 1 FROM ai_summaries WHERE tenant_id = $1 AND user_id = $2`, [w.tenantId, w.rep.userId])).toEqual([]);
    await setAi(w, { enabled: true });
    await run();
    await run();
    const [row] = await sql(`SELECT id::text, scheduled_at FROM ai_summaries WHERE tenant_id = $1 AND user_id = $2`, [w.tenantId, w.rep.userId]);
    expect(row?.scheduled_at).not.toBeNull();
    expect((await due()).map((d) => d.user_id)).not.toContain(w.rep.userId);
    const notices = ((ok(await w.rep.c.get('/v1/notifications'))).data as Json[]).filter((n) => n.kind === 'ai_summary');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ accessible: true, link: '/ai', record: { type: 'ai_summary', id: row?.id } });
    const mails = h.mailer.jobs.filter((j) => j.template === 'ai_summary' && j.to === w.rep.email);
    expect(mails).toHaveLength(1);
    expect(JSON.stringify(mails[0]?.vars)).toContain('Açık görevler');
    // Another person cannot open it, through the notification or otherwise.
    expect((await w.rep2.c.get(`/v1/notifications/${String(notices[0]?.id)}`)).status).toBe(404);
    expect((await w.rep2.c.get(`${A}/summary`)).status).toBe(404);
    // A job for a day that is not the person's today delivers nothing.
    await jobs.process({ tenantId: w.tenantId, userId: w.rep2.userId, feature: 'summary', jobId: uniq('j'), date: '2000-01-01' });
    expect(await sql(`SELECT 1 FROM ai_summaries WHERE tenant_id = $1 AND user_id = $2`, [w.tenantId, w.rep2.userId])).toEqual([]);
  });
});

describe('the person report (AIR-01…11)', () => {
  it('opportunity fields hidden from the requester stay out of the packet and the sources', async () => {
    const w = await setup();
    await setAi(w, { enabled: true });
    ok(await w.rep.c.post('/v1/opportunities', { name: 'Gizli fırsat', segment: 'b2b', currency: 'TRY', expectedClose: '2026-12-20' }), 201);
    const period = { from: today(), until: today() };
    const make = async () => ok(await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.rep.userId, ...period, scope: ['sales'] }), 201);
    const opps = (r: Json) => items(r.result as Json).filter((i) => i.type === 'opportunity');
    const first = await make();
    expect(opps(first)).toHaveLength(1);
    expect(metric(first.result as Json, 'open_opps')).toBe(1);
    const roles = ok(await w.c.get('/v1/roles')).data as Json[];
    const mgrRole = String(roles.find((x) => x.key === 'manager')?.id);
    ok(await w.c.put('/v1/field-policies', { roleId: mgrRole, resourceType: 'opportunity', field: 'name', access: 'hidden' }));
    const hidden = await make();
    expect(opps(hidden)).toEqual([]);
    expect(JSON.stringify(hidden)).not.toContain('Gizli fırsat');
    expect(fake.received.at(-1)?.messages.map((m) => m.content).join(' ')).not.toContain('Gizli fırsat');
    // The count is not a field: it stays.
    expect(metric(hidden.result as Json, 'open_opps')).toBe(1);
  });

  it('own and team reports with the requester’s rights, refusals, private notes, mentions, transparency, versions and sources', async () => {
    const w = await setup();
    await setAi(w, { enabled: true });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const t1 = await task(w.rep.c, 'Teklif hazırla', { dueAt: yesterday });
    const t2 = await task(w.rep.c, 'Sözleşmeyi kapat');
    ok(await w.rep.c.post(`/v1/tasks/${String(t2.id)}/transition`, { transitionKey: 'finish' }));
    ok(await w.rep.c.post('/v1/notes', { related: { type: 'task', id: t1.id }, bodyText: 'Müşteri fiyatı yüksek buldu, @Ayşe ile konuşulacak. Tel: +90 532 111 22 33' }), 201);
    ok(await w.rep.c.post('/v1/notes', { related: { type: 'task', id: t1.id }, bodyText: 'Özel düşüncem: bu iş zor', visibility: 'private' }), 201);
    const period = { from: today(), until: today() };

    // Who may be reported on: a rep only themself, the Manager their team, the Admin everyone.
    expect(ok(await w.rep.c.get(`${A}/reports/subjects`))).toMatchObject({ others: false, data: [{ id: w.rep.userId }], maxDays: 92 });
    const mgrSubjects = (ok(await w.mgr.c.get(`${A}/reports/subjects`)).data as Json[]).map((p) => p.id);
    expect(mgrSubjects).toEqual(expect.arrayContaining([w.mgr.userId, w.rep.userId, w.rep2.userId]));
    expect(mgrSubjects).not.toContain(w.other.userId);

    // The rep's own report: the private note is theirs to see; quoted short and masked.
    const own = ok(await w.rep.c.post(`${A}/reports`, { subjectUserId: w.rep.userId, ...period, scope: ['tasks', 'notes'] }), 201);
    const ownNotes = items(own.result as Json).filter((i) => i.type === 'note').map((i) => String(i.title));
    expect(ownNotes).toHaveLength(2);
    expect(ownNotes.join(' ')).not.toContain('532 111');
    expect(metric(own.result as Json, 'closed_tasks')).toBe(1);
    expect(metric(own.result as Json, 'open_tasks')).toBe(1);

    // The Manager's report on a team member: no private note (AIR-05); no notification from the mention (AIN-04).
    const notifBefore = await sql(`SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1`, [w.tenantId]);
    const rep = ok(await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.rep.userId, ...period, scope: ['tasks', 'notes', 'sales'], detail: 'detailed' }), 201);
    expect(rep).toMatchObject({ version: 1, subject: { id: w.rep.userId }, hidden: 0, result: { feature: 'report', fallback: null, aiGenerated: true } });
    const notes = items(rep.result as Json).filter((i) => i.type === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ link: { type: 'task', id: t1.id } });
    expect(JSON.stringify(rep)).not.toContain('Özel düşüncem');
    expect(fake.received.at(-1)?.messages.map((m) => m.content).join('\n')).not.toContain('Özel düşüncem');
    expect(metric(rep.result as Json, 'closed_tasks')).toBe(1);
    expect(metric(rep.result as Json, 'notes_written')).toBe(1);
    expect(fake.received.at(-1)?.messages[0]?.content).toContain('"suggestions"');
    expect(await sql(`SELECT count(*)::int AS n FROM notifications WHERE tenant_id = $1`, [w.tenantId])).toEqual(notifBefore);

    // Transparency (AIR-09): the rep sees who made a report about them, never its content; their own does not count.
    const about = ok(await w.rep.c.get(`${A}/about-me`)).data as Json[];
    expect(about).toHaveLength(1);
    expect(about[0]).toMatchObject({ requestedBy: { id: w.mgr.userId }, period, scope: ['tasks', 'notes', 'sales'] });
    expect(JSON.stringify(about)).not.toContain('Teklif hazırla');
    expect(ok(await w.mgr.c.get(`${A}/about-me`)).data).toEqual([]);
    // The run is the Manager's alone.
    expect((await w.rep.c.get(`${A}/reports/${String(rep.id)}`)).status).toBe(404);
    expect((await w.c.get(`${A}/reports/${String(rep.id)}`)).status).toBe(404);

    // Refusals: outside the team → not found; a rep about a colleague → forbidden; a period or scope over the policy.
    expect((await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.other.userId, ...period, scope: ['tasks'] })).status).toBe(404);
    expect((await w.rep.c.post(`${A}/reports`, { subjectUserId: w.rep2.userId, ...period, scope: ['tasks'] })).status).toBe(403);
    expect((await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.rep.userId, from: '2026-01-01', until: '2026-12-31', scope: ['tasks'] })).status).toBe(400);
    await setAi(w, { personReportScopes: ['tasks'] });
    expect((await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.rep.userId, ...period, scope: ['notes'] })).status).toBe(400);
    // The person-report policy off (AIR-10): others' reports refused, one's own still made.
    await setAi(w, { personReportsEnabled: false, personReportScopes: ['tasks', 'notes', 'sales', 'calls'] });
    expect((await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.rep.userId, ...period, scope: ['tasks'] })).status).toBe(403);
    ok(await w.mgr.c.post(`${A}/reports`, { subjectUserId: w.mgr.userId, ...period, scope: ['tasks'] }), 201);
    // The Admin reports on anyone, the person outside every team included.
    await setAi(w, { personReportsEnabled: true });
    ok(await w.c.post(`${A}/reports`, { subjectUserId: w.other.userId, ...period, scope: ['tasks'] }), 201);

    // Versions (AIR-11): the same parameters again, a new version; the list shows the latest.
    const v2 = ok(await w.mgr.c.post(`${A}/reports/${String(rep.id)}/regenerate`), 201);
    expect(v2).toMatchObject({ reportId: rep.reportId, version: 2 });
    expect((v2.versions as Json[]).map((v) => v.version)).toEqual([2, 1]);
    const list = ok(await w.mgr.c.get(`${A}/reports`)).data as Json[];
    expect(list.filter((x) => x.reportId === rep.reportId)).toEqual([expect.objectContaining({ version: 2 })]);
    expect(await sql(`SELECT count(*)::int AS n FROM ai_transparency_log WHERE tenant_id = $1 AND subject_user_id = $2`, [w.tenantId, w.rep.userId])).toEqual([{ n: 2 }]);

    // A source the Manager can no longer open is taken out of the stored version, with what rests on it alone.
    await sql(`UPDATE tasks SET deleted_at = now() WHERE id = $1`, [t1.id]);
    const reopened = ok(await w.mgr.c.get(`${A}/reports/${String(rep.id)}`));
    expect(reopened.hidden).toBeGreaterThanOrEqual(1);
    expect(items(reopened.result as Json).map((i) => i.id)).not.toContain(`task:${String(t1.id)}`);
    expect(narrative(reopened.result as Json).some((i) => (i.sources as string[]).includes(`task:${String(t1.id)}`))).toBe(false);
    // The note on the deleted task goes with it.
    expect(items(reopened.result as Json).filter((i) => i.type === 'note')).toEqual([]);
  });
});
