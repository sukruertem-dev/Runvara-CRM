import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11c (docs/p11-plan.md §15–21): the manager's board (MGR-02), reassignment and hand-over (MGR-03), team activity
// (MGR-08) and the leaderboard (TRK-06). Everything is the caller's scope: a Manager sees and moves their team only.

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
const M = '/v1/manager';

async function member(admin: Client, role: string, teamId?: string, teamRole: 'member' | 'manager' = 'member') {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  if (teamId) ok(await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: teamRole }));
  return { c, userId, email, name: email.split('@')[0] ?? '' };
}

/** A Manager with two reps in the team, a rep outside it, an Analyst; CRM, B2B sales and targets on. */
async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'sales_b2b', 'sales_tracking', 'reporting_advanced']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const adminId = String((ok(await admin.c.get('/v1/me')).user as Json).id);
  const team = String(ok(await admin.c.post('/v1/teams', { name: uniq('Kurumsal ') }), 201).id);
  const mgr = await member(admin.c, 'manager', team, 'manager');
  const rep = await member(admin.c, 'sales_rep', team);
  const rep2 = await member(admin.c, 'sales_rep', team);
  const other = await member(admin.c, 'sales_rep');
  const analyst = await member(admin.c, 'analyst');
  return { ...admin, adminId, team, mgr, rep, rep2, other, analyst };
}
type W = Awaited<ReturnType<typeof setup>>;
const setConfig = async (w: W, key: string, value: Json) => {
  const cur = ok(await w.c.get(`/v1/config/${key}?scope=tenant`));
  return ok(await w.c.req('PUT', `/v1/config/${key}?scope=tenant`, { value }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const opp = async (c: Client, body: Json) => ok(await c.post('/v1/opportunities', { segment: 'b2b', currency: 'TRY', ...body }), 201);
const win = async (c: Client, id: unknown) => ok(await c.post(`/v1/opportunities/${String(id)}/transition`, { transitionKey: 'win' }));
const task = async (c: Client, title: string, extra: Json = {}) => ok(await c.post('/v1/tasks', { title, ...extra }), 201);
const person = (b: Json, id: string) => (b.people as Json[]).find((p) => (p.user as Json).id === id);

describe('the manager board (MGR-02)', () => {
  it('a Manager sees the team, an Admin and Analyst everyone, a rep has no board; figures follow the report scope', async () => {
    const w = await setup();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    await task(w.rep.c, 'Geciken', { dueAt: yesterday });
    await task(w.rep.c, 'Açık');
    await task(w.other.c, 'Dışarıda', { dueAt: yesterday });
    const a = await opp(w.rep.c, { name: 'Ekipte', amount: '1000' });
    await opp(w.rep.c, { name: 'Açık fırsat', amount: '400' });
    await win(w.rep.c, a.id);
    await opp(w.other.c, { name: 'Dışarıda', amount: '9000' });
    ok(await w.c.post('/v1/targets', { subject: { type: 'user', id: w.rep.userId }, period: 'month', periodStart: `${new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date()).slice(0, 7)}-01`, metric: 'won_amount', targetValue: '100000' }), 201);

    const b = ok(await w.mgr.c.get(`${M}/board?period=month`));
    expect(b.scope).toBe('team');
    expect((b.people as Json[]).map((p) => (p.user as Json).id).sort()).toEqual([w.mgr.userId, w.rep.userId, w.rep2.userId].sort());
    const r = person(b, w.rep.userId);
    expect(r?.tasks).toEqual({ open: 2, overdue: 1, closed: 0 });
    expect(r?.b2b).toMatchObject({ open: 1, pipelineValue: '400.00', wonCount: 1, wonAmount: '1000.00' });
    expect((r?.targets as Json[])[0]).toMatchObject({ metric: 'won_amount', actual: '1000' });
    expect(r?.alerts).toContain('overdue');
    expect(b.totals).toMatchObject({ tasks: { open: 2, overdue: 1 }, b2b: { open: 1, wonAmount: '1000.00' } });
    expect(b.sections).toEqual({ tasks: true, b2b: true, b2c: false, calls: false, targets: true });
    expect(b.b2c ?? null).toBeNull();

    for (const c of [w.c, w.analyst.c]) {
      const all = ok(await c.get(`${M}/board?period=month`));
      expect(all.scope).toBe('all');
      expect(all.totals).toMatchObject({ tasks: { open: 3, overdue: 2 }, b2b: { open: 2, wonAmount: '1000.00' } });
      expect(person(all, w.other.userId)).toBeTruthy();
    }

    // The board is a team board: a rep (own scope only) has none, nor a menu entry (B152).
    expect(code(await w.rep.c.get(`${M}/board`))).toBe('FORBIDDEN');
    const repNav = ok(await w.rep.c.get('/v1/me/navigation'));
    expect((repNav.menu as Json[]).map((x) => x.id)).not.toContain('manager');
    expect(repNav.capabilities).not.toContain('manager.cockpit.view');
    const mgrNav = ok(await w.mgr.c.get('/v1/me/navigation'));
    expect((mgrNav.menu as Json[]).map((x) => x.id)).toContain('manager');
    expect(mgrNav.capabilities).toEqual(expect.arrayContaining(['manager.cockpit.view', 'audit.read', 'task.reassign']));

    // A hidden amount leaves the amounts out, the counts stay.
    const roles = ok(await w.c.get('/v1/roles')).data as Json[];
    const mgrRole = String(roles.find((x) => x.key === 'manager')?.id);
    ok(await w.c.put('/v1/field-policies', { roleId: mgrRole, resourceType: 'opportunity', field: 'amount', access: 'hidden' }));
    const hidden = ok(await w.mgr.c.get(`${M}/board?period=week`));
    expect(person(hidden, w.rep.userId)?.b2b).toMatchObject({ open: 1, pipelineValue: null, wonCount: 1, wonAmount: null });
    // A hidden date a part needs leaves that part out, never the whole board.
    ok(await w.c.put('/v1/field-policies', { roleId: mgrRole, resourceType: 'opportunity', field: 'closedAt', access: 'hidden' }));
    const noClose = ok(await w.mgr.c.get(`${M}/board?period=week`));
    expect(noClose.sections).toMatchObject({ tasks: true, b2b: false });
    expect(person(noClose, w.rep.userId)).toMatchObject({ tasks: { open: 2, overdue: 1 }, b2b: null });
    expect(code(await w.mgr.c.get(`${M}/board?period=year`))).toBe('VALIDATION_FAILED');
  });
});

describe('reassignment and hand-over (MGR-03)', () => {
  it('moves only what the Manager may move, to people they may give it to; audited, on the timeline, notified', async () => {
    const w = await setup();
    const t1 = await task(w.rep.c, 'Birinci');
    const t2 = await task(w.rep.c, 'İkinci');
    const done = await task(w.rep.c, 'Bitti');
    ok(await w.rep.c.post(`/v1/tasks/${String(done.id)}/transition`, { transitionKey: 'finish' }));
    const o = await opp(w.rep.c, { name: 'Devredilecek', amount: '700' });
    const lead = ok(await w.rep.c.post('/v1/leads', { firstName: 'Aday', lastName: 'Kişi', segment: 'b2b' }), 201);

    const p = ok(await w.mgr.c.get(`${M}/reassignments/preview?from=${w.rep.userId}`));
    expect(p.types).toEqual(expect.arrayContaining([{ type: 'task', open: 2, closed: 1 }, { type: 'opportunity', open: 1, closed: 0 }, { type: 'lead', open: 1, closed: 0 }]));
    const cands = (p.candidates as Json[]).map((x) => x.id);
    expect(cands).toEqual(expect.arrayContaining([w.mgr.userId, w.rep2.userId]));
    expect(cands).not.toContain(w.other.userId);
    expect(cands).not.toContain(w.rep.userId);
    // Someone outside the team is unknown to the Manager; nor may they receive the team's records.
    expect((await w.mgr.c.get(`${M}/reassignments/preview?from=${w.other.userId}`)).status).toBe(404);
    expect(code(await w.mgr.c.post(`${M}/reassignments`, { from: w.rep.userId, to: w.other.userId, types: ['task'] }))).toBe('FORBIDDEN');
    expect(code(await w.mgr.c.post(`${M}/reassignments`, { from: w.rep.userId, to: w.rep.userId, types: ['task'] }))).toBe('VALIDATION_FAILED');
    // A rep may not reassign (A13 is a request for them).
    expect((await w.rep.c.post(`${M}/reassignments`, { from: w.rep.userId, to: w.rep2.userId, types: ['task'] })).status).toBe(403);

    const moved = ok(await w.mgr.c.post(`${M}/reassignments`, { from: w.rep.userId, to: w.rep2.userId, types: ['task', 'opportunity'] }));
    expect(moved).toEqual({ moved: { task: 2, opportunity: 1 }, total: 3 });
    const ownerOf = async (id: unknown) => String((await sql(`SELECT owner_user_id::text AS o FROM tasks WHERE id = $1`, [id]))[0]?.o);
    // Open tasks moved; the closed one stays (openOnly is the default).
    expect([await ownerOf(t1.id), await ownerOf(t2.id), await ownerOf(done.id)]).toEqual([w.rep2.userId, w.rep2.userId, w.rep.userId]);
    expect(String((await sql(`SELECT owner_user_id::text AS o FROM opportunities WHERE id = $1`, [o.id]))[0]?.o)).toBe(w.rep2.userId);
    expect(String((await sql(`SELECT owner_user_id::text AS o FROM leads WHERE id = $1`, [lead.id]))[0]?.o)).toBe(w.rep.userId);
    // Timeline, events, notification, one audit entry.
    const tl = (ok(await w.rep2.c.get(`/v1/tasks/${String(t1.id)}/timeline`)).data as Json[]).filter((e) => e.kind === 'assigned');
    expect(tl).toHaveLength(1);
    expect(await sql(`SELECT type FROM outbox_events WHERE tenant_id = $1 AND resource_id = $2 AND type = 'opportunity.assigned'`, [w.tenantId, o.id])).toHaveLength(1);
    expect((await sql(`SELECT kind FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND kind = 'assigned'`, [w.tenantId, w.rep2.userId])).length).toBe(2);
    const au = await sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'records.reassigned_bulk'`, [w.tenantId]);
    expect(au).toHaveLength(1);
    expect((au[0]?.details as Json).moved).toEqual({ task: 2, opportunity: 1 });
    // The Manager sees the team's audit entries; the rep2 now owns what moved.
    expect(ok(await w.rep2.c.get(`/v1/tasks/${String(t2.id)}`)).id).toBe(t2.id);
  });

  it('an Admin hands over a leaving member: records, shared views and reports; memberships removed, membership suspended', async () => {
    const w = await setup();
    await task(w.rep.c, 'Devir işi');
    const o = await opp(w.rep.c, { name: 'Devir fırsatı', amount: '300' });
    await sql(`INSERT INTO saved_views (tenant_id, owner_user_id, resource_type, name, visibility, view_type) VALUES ($1, $2, 'task', 'Ortak', 'workspace', 'table'), ($1, $2, 'task', 'Kişisel', 'private', 'table')`, [w.tenantId, w.rep.userId]);
    ok(await w.rep.c.post('/v1/reports/saved', { name: 'Paylaşılan', visibility: 'shared', definition: { kind: 'ready', key: 'team_workload', period: { preset: 'last30' } } }), 201);

    // A Manager may hand over records but not suspend (users.manage is the Admin's).
    expect(code(await w.mgr.c.post(`${M}/handovers`, { userId: w.rep.userId, to: { default: w.rep2.userId }, suspend: true }))).toBe('FORBIDDEN');
    expect(code(await w.c.post(`${M}/handovers`, { userId: w.rep.userId, to: { default: w.rep.userId } }))).toBe('VALIDATION_FAILED');
    expect(code(await w.c.post(`${M}/handovers`, { userId: w.adminId, to: { default: w.rep.userId } }))).toBe('VALIDATION_FAILED');

    const hv = ok(await w.c.post(`${M}/handovers`, { userId: w.rep.userId, to: { default: w.rep2.userId, opportunity: w.mgr.userId }, removeMemberships: true, suspend: true }), 201);
    expect(hv).toMatchObject({ user: { id: w.rep.userId }, moved: { task: 1, opportunity: 1 }, shared: { views: 1, reports: 1 }, removedMemberships: true, suspended: true });
    expect(String((await sql(`SELECT owner_user_id::text AS o FROM opportunities WHERE id = $1`, [o.id]))[0]?.o)).toBe(w.mgr.userId);
    const views = await sql(`SELECT name, owner_user_id::text AS o FROM saved_views WHERE tenant_id = $1 ORDER BY name`, [w.tenantId]);
    expect(views).toEqual([{ name: 'Kişisel', o: w.rep.userId }, { name: 'Ortak', o: w.rep2.userId }]);
    expect(await sql(`SELECT 1 FROM team_members WHERE user_id = $1`, [w.rep.userId])).toHaveLength(0);
    expect(String((await sql(`SELECT status FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [w.tenantId, w.rep.userId]))[0]?.status)).toBe('suspended');
    // Their session in the workspace is over.
    expect((await w.rep.c.get('/v1/tasks')).status).toBe(401);
    const list = ok(await w.c.get(`${M}/handovers?userId=${w.rep.userId}`)).data as Json[];
    expect(list).toHaveLength(1);
    expect(await sql(`SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action = 'user.handover'`, [w.tenantId])).toHaveLength(1);
    // Nothing is left to transfer: erasing them now only anonymizes.
    const erased = ok(await w.c.post(`/v1/users/${w.rep.userId}/erase`, { transferTo: w.rep2.userId }));
    expect(erased.transferred).toEqual({});
  });
});

describe('team activity (MGR-08)', () => {
  it('a Manager sees what the team did, nobody else; a record they cannot read is listed without its name', async () => {
    const w = await setup();
    const own = await task(w.rep.c, 'Görünen iş');
    await task(w.other.c, 'Dış iş');
    const priv = await task(w.rep.c, 'Gizli iş');
    // A task the rep created and that now belongs to someone outside the team: the Manager cannot read it.
    await sql(`UPDATE tasks SET owner_id = $2, owner_user_id = $2 WHERE id = $1`, [priv.id, w.other.userId]);

    const a = ok(await w.mgr.c.get(`${M}/activity?period=today`));
    const ids = (a.people as Json[]).map((p) => (p.user as Json).id);
    expect(ids).toEqual(expect.arrayContaining([w.rep.userId, w.rep2.userId]));
    expect(ids).not.toContain(w.other.userId);
    const r = (a.people as Json[]).find((p) => (p.user as Json).id === w.rep.userId);
    expect((r?.events as Json).created).toBe(2);
    expect(r?.signIns).toBeGreaterThanOrEqual(1);
    expect(r?.lastActiveAt).toBeTruthy();
    expect(a.feed).toBeNull();

    const f = ok(await w.mgr.c.get(`${M}/activity?period=today&userId=${w.rep.userId}`));
    const feed = f.feed as Json[];
    expect(feed.find((e) => e.recordId === own.id)).toMatchObject({ readable: true, recordName: 'Görünen iş' });
    expect(feed.find((e) => e.recordId === priv.id)).toMatchObject({ readable: false, recordName: null });
    expect((await w.mgr.c.get(`${M}/activity?userId=${w.other.userId}`)).status).toBe(404);
    // A hidden name field hides the name too: the record is readable, its name is not shown.
    const o = await opp(w.rep.c, { name: 'Gizli adlı fırsat', amount: '10' });
    const roles = ok(await w.c.get('/v1/roles')).data as Json[];
    const seen = (ok(await w.mgr.c.get(`${M}/activity?period=today&userId=${w.rep.userId}`)).feed as Json[]).find((e) => e.recordId === o.id);
    expect(seen).toMatchObject({ readable: true, recordName: 'Gizli adlı fırsat' });
    ok(await w.c.put('/v1/field-policies', { roleId: String(roles.find((x) => x.key === 'manager')?.id), resourceType: 'opportunity', field: 'name', access: 'hidden' }));
    const masked = (ok(await w.mgr.c.get(`${M}/activity?period=today&userId=${w.rep.userId}`)).feed as Json[]).find((e) => e.recordId === o.id);
    expect(masked).toMatchObject({ readable: true, recordName: null });
    // Admin: everyone; a rep: no audit right.
    expect(((ok(await w.c.get(`${M}/activity`))).people as Json[]).map((p) => (p.user as Json).id)).toContain(w.other.userId);
    expect((await w.rep.c.get(`${M}/activity`)).status).toBe(403);
  });
});

describe('leaderboard (TRK-06)', () => {
  it('is off until the workspace turns it on; then ranks the team (or everyone) by one total', async () => {
    const w = await setup();
    expect(code(await w.rep.c.get('/v1/leaderboard'))).toBe('LEADERBOARD_DISABLED');
    const a = await opp(w.rep.c, { name: 'A', amount: '500' });
    const b = await opp(w.rep2.c, { name: 'B', amount: '900' });
    const c = await opp(w.other.c, { name: 'C', amount: '5000' });
    for (const [cl, x] of [[w.rep.c, a], [w.rep2.c, b], [w.other.c, c]] as const) await win(cl, x.id);
    await setConfig(w, 'sales_tracking.leaderboard', { enabled: true, audience: 'team', metrics: ['wonAmount', 'tasksClosed'] });

    const team = ok(await w.rep.c.get('/v1/leaderboard?period=month'));
    expect(team).toMatchObject({ metric: 'wonAmount', metrics: ['wonAmount', 'tasksClosed'], audience: 'team' });
    const rows = team.rows as Json[];
    expect(rows.slice(0, 2).map((x) => [x.rank, (x.user as Json).id, x.value])).toEqual([[1, w.rep2.userId, '900.00'], [2, w.rep.userId, '500.00']]);
    expect(rows.find((x) => x.me)).toMatchObject({ user: { id: w.rep.userId } });
    expect(rows.map((x) => (x.user as Json).id)).not.toContain(w.other.userId);
    // The rep sees the team's totals, though not the records themselves.
    expect((await w.rep.c.get(`/v1/opportunities/${String(b.id)}`)).status).toBe(404);
    expect(code(await w.rep.c.get('/v1/leaderboard?metric=revenue'))).toBe('NOT_FOUND');

    await setConfig(w, 'sales_tracking.leaderboard', { enabled: true, audience: 'all', metrics: ['wonAmount'] });
    const all = ok(await w.rep.c.get('/v1/leaderboard?period=month'));
    expect(((all.rows as Json[])[0]?.user as Json).id).toBe(w.other.userId);
    ok(await w.c.post('/v1/modules/sales_tracking/disable'));
    expect(code(await w.rep.c.get('/v1/leaderboard'))).toBe('MODULE_DISABLED');
  });
});
