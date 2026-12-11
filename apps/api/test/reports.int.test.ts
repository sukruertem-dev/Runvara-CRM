import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { parseCsv, readXlsx } from '@flexa/tabular';
import { TenantSemaphore } from '../src/modules/automation/fairness';
import { SavedReportsService } from '../src/modules/reports/saved.service';
import { ReportSummaryService } from '../src/modules/reports/summary.service';
import { nextRun } from '../src/modules/reports/saved.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11b (docs/p11-plan.md §7–12, ADR-0028): the report engine. Every number is the caller's own (record predicate and
// reports.view scope; totals included), the summary answers like the live query, saved reports run with the viewer's
// rights, schedules with each recipient's, and exports follow the export policy (refusals audited).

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
const R = '/v1/reports';

async function member(admin: Client, role: string, teamId?: string, teamRole: 'member' | 'manager' = 'member') {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  if (teamId) ok(await admin.put(`/v1/teams/${teamId}/members/${userId}`, { role: teamRole }));
  return { c, userId, email, name: email.split('@')[0] ?? '' };
}

/** A Manager with one rep in the team, one rep outside it, an Analyst; B2B sales and reports on. */
async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'sales_b2b', 'reporting_advanced']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const team = String(ok(await admin.c.post('/v1/teams', { name: uniq('Kurumsal ') }), 201).id);
  const mgr = await member(admin.c, 'manager', team, 'manager');
  const rep = await member(admin.c, 'sales_rep', team);
  const other = await member(admin.c, 'sales_rep');
  const analyst = await member(admin.c, 'analyst');
  return { ...admin, team, mgr, rep, other, analyst };
}
type W = Awaited<ReturnType<typeof setup>>;
const setConfig = async (w: Pick<W, 'c'>, key: string, value: Json) => {
  const cur = ok(await w.c.get(`/v1/config/${key}?scope=tenant`));
  return ok(await w.c.req('PUT', `/v1/config/${key}?scope=tenant`, { value }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const opp = async (c: Client, body: Json) => ok(await c.post('/v1/opportunities', { segment: 'b2b', currency: 'TRY', ...body }), 201);
const win = async (c: Client, id: unknown) => ok(await c.post(`/v1/opportunities/${String(id)}/transition`, { transitionKey: 'win' }));
async function lose(c: Client, o: Json) {
  const cur = ok(await c.get(`/v1/opportunities/${String(o.id)}`));
  ok(await c.req('PATCH', `/v1/opportunities/${String(o.id)}`, { wonLostReason: 'Fiyat' }, { 'if-match': String(cur.version) }));
  ok(await c.post(`/v1/opportunities/${String(o.id)}/transition`, { transitionKey: 'lose' }));
}
const run = (c: Client, body: Json) => c.post(`${R}/run`, { period: { preset: 'last30' }, ...body });
const section = (b: Json, i = 0): Json => (b.sections as Json[])[i] as Json;
const rowsOf = (s: Json): [string | null, unknown][] => (s.rows as { keys: (string | null)[]; values: unknown[] }[]).map((r) => [r.keys[0] ?? null, r.values[0]]);
/** Sorted rows (keys and values) of a section, for comparing two answers. */
const flat = (s: Json) => JSON.stringify([...(s.rows as Json[])].map((r) => JSON.stringify([r.keys, r.values])).sort());

describe('report scope (AC-G8-1: own team and segments, totals included)', () => {
  it('Manager sees the team, a rep their own, Admin and Analyst everything; record predicate and segments apply', async () => {
    const w = await setup();
    const a = await opp(w.rep.c, { name: 'Ekipte', amount: '1000' });
    await opp(w.rep.c, { name: 'Ekipte 2', amount: '500' });
    const b = await opp(w.other.c, { name: 'Dışarıda', amount: '2000' });
    await win(w.rep.c, a.id);
    await win(w.other.c, b.id);
    const q = { dataset: 'opportunities', measures: ['count', 'wonCount', 'wonAmount'], groupBy: [{ field: 'owner' }] };

    const m = ok(await run(w.mgr.c, q));
    expect(m.scope).toBe('team');
    expect(rowsOf(section(m))).toEqual([[w.rep.userId, 2]]);
    expect(section(m).totals).toEqual([2, 1, '1000.00']);
    expect((section(m).rows as Json[])[0]).toMatchObject({ labels: [w.rep.name] });

    const r = ok(await run(w.rep.c, q));
    expect(r.scope).toBe('own');
    expect(section(r).totals).toEqual([2, 1, '1000.00']);
    const o = ok(await run(w.other.c, q));
    expect(section(o).totals).toEqual([1, 1, '2000.00']);

    for (const c of [w.c, w.analyst.c]) {
      const all = ok(await run(c, q));
      expect(all.scope).toBe('all');
      expect(section(all).totals).toEqual([3, 2, '3000.00']);
    }

    // A Manager without the B2B segment has no opportunities: the data set is not there (404), nor in the catalogue.
    const b2c = await member(w.c, 'manager', w.team);
    ok(await w.c.put(`/v1/users/${b2c.userId}/segments`, { segments: [{ segment: 'b2c' }] }));
    expect((await run(b2c.c, q)).status).toBe(404);
    const cat = ok(await b2c.c.get(`${R}/catalog`));
    expect((cat.datasets as Json[]).map((d) => d.key)).not.toContain('opportunities');
    expect((cat.ready as Json[]).map((x) => x.key)).not.toContain('win_rate');

    // The record predicate narrows further: a rep sees a shared record of someone else only through a share.
    const t1 = ok(await w.rep.c.post('/v1/tasks', { title: 'Benim' }), 201);
    ok(await w.other.c.post('/v1/tasks', { title: 'Başkasının' }), 201);
    const tasks = ok(await run(w.rep.c, { dataset: 'tasks', measures: ['count', 'open'] }));
    expect(section(tasks).totals).toEqual([1, 1]);
    expect(t1.id).toBeTruthy();

    // A hidden field takes its measures with it.
    const roles = ok(await w.c.get('/v1/roles')).data as Json[];
    const repRole = String(roles.find((x) => x.key === 'sales_rep')?.id);
    ok(await w.c.put('/v1/field-policies', { roleId: repRole, resourceType: 'opportunity', field: 'amount', access: 'hidden' }));
    expect(code(await run(w.rep.c, q))).toBe('UNKNOWN_FIELD');
    const repCat = ok(await w.rep.c.get(`${R}/catalog`));
    const oppMeasures = ((repCat.datasets as Json[]).find((d) => d.key === 'opportunities')?.measures as Json[]).map((x) => x.key);
    expect(oppMeasures).toContain('wonCount');
    expect(oppMeasures).not.toContain('wonAmount');
    // So does a hidden date: neither a grouping nor the date a period applies to (its values would show through).
    ok(await w.c.put('/v1/field-policies', { roleId: repRole, resourceType: 'opportunity', field: 'expectedClose', access: 'hidden' }));
    expect(code(await run(w.rep.c, { dataset: 'opportunities', measures: ['count'], groupBy: [{ field: 'expectedClose', interval: 'month' }] }))).toBe('UNKNOWN_FIELD');
    expect(code(await run(w.rep.c, { dataset: 'opportunities', measures: ['count'], dateField: 'expectedClose' }))).toBe('UNKNOWN_FIELD');
    const repDates = (ok(await w.rep.c.get(`${R}/catalog`)).datasets as Json[]).find((d) => d.key === 'opportunities');
    expect(repDates?.dateFields).toEqual(['created', 'closed']);
    expect(((repDates?.dimensions ?? []) as Json[]).map((x) => x.key)).not.toContain('expectedClose');

    // Bad queries are ordinary errors; the module off is 404 MODULE_DISABLED.
    expect(code(await run(w.c, { dataset: 'tasks', measures: ['nope'] }))).toBe('UNKNOWN_FIELD');
    expect(code(await run(w.c, { dataset: 'tasks', measures: ['count'], filter: 'title ==' }))).toBeTruthy();
    expect((await run(w.c, { dataset: 'tasks', measures: ['count'], groupBy: [{ field: 'person', interval: 'week' }] })).status).toBe(400);
    ok(await w.c.post('/v1/modules/reporting_advanced/disable'));
    expect(code(await run(w.c, q))).toBe('MODULE_DISABLED');
  });
});

describe('ready reports and the read model (ADR-0028)', () => {
  it('ready reports follow modules and segments; the summary answers like the live query; results are cached; slots are limited', async () => {
    const w = await setup();
    const now = new Date();
    for (let i = 0; i < 6; i++) {
      const t = ok(await (i % 2 ? w.rep.c : w.other.c).post('/v1/tasks', { title: `İş ${String(i)}`, dueAt: new Date(now.getTime() - 86_400_000).toISOString() }), 201);
      if (i < 2) ok(await (i % 2 ? w.rep.c : w.other.c).post(`/v1/tasks/${String(t.id)}/transition`, { transitionKey: 'finish' }));
    }
    const o1 = await opp(w.rep.c, { name: 'A', amount: '100' });
    const o2 = await opp(w.rep.c, { name: 'B', amount: '300' });
    await win(w.rep.c, o1.id);
    await lose(w.rep.c, o2);
    // Spread the tasks over days (created in the past), as a summary would see them.
    await sql(`UPDATE tasks SET created_at = now() - ((random() * 20)::int || ' days')::interval WHERE tenant_id = $1`, [w.tenantId]);

    const cat = ok(await w.c.get(`${R}/catalog`));
    const keys = (cat.ready as Json[]).map((x) => x.key);
    expect(keys).toEqual(expect.arrayContaining(['team_workload', 'burndown', 'velocity', 'win_rate', 'sales_funnel', 'pipeline_value', 'person_performance']));
    // No B2C, no call center: their reports are not there. The workspace sells to both segments and the Admin holds
    // both: the comparison is there (Matrix C), for a single-segment Manager it is not.
    expect(keys).not.toContain('orders_overview');
    expect(keys).not.toContain('call_kpis');
    expect(keys).toContain('segment_comparison');
    ok(await w.c.put(`/v1/users/${w.mgr.userId}/segments`, { segments: [{ segment: 'b2b' }] }));
    expect((ok(await w.mgr.c.get(`${R}/catalog`)).ready as Json[]).map((x) => x.key)).not.toContain('segment_comparison');
    expect(cat).toMatchObject({ canBuild: true, canSchedule: true, canExport: true, scope: 'all' });
    expect(ok(await w.analyst.c.get(`${R}/catalog`))).toMatchObject({ canBuild: true, canSchedule: false, canExport: false });

    const workload = ok(await w.mgr.c.get(`${R}/ready/team_workload`));
    expect(workload).toMatchObject({ titleKey: 'report.ready.team_workload.title', scope: 'team' });
    expect(section(workload)).toMatchObject({ key: 'by_person', titleKey: 'report.section.by_person' });
    expect(section(workload).totals).toEqual([2, 2]);
    const winRate = ok(await w.c.get(`${R}/ready/win_rate?preset=thisMonth`));
    expect(section(winRate).totals).toEqual([50, 1, 1, '100.00']);
    const burn = ok(await w.c.get(`${R}/ready/burndown?preset=last30`));
    const series = section(burn).rows as Json[];
    expect(series).toHaveLength(30);
    expect((series.at(-1) as Json).values).toEqual([4]);
    expect((await w.c.get(`${R}/ready/nothing`)).status).toBe(404);
    expect((await w.c.get(`${R}/ready/orders_overview`)).status).toBe(404);

    // Summary vs live: the same query, once from the summary (no filter) and once live (a filter that keeps every row).
    const live = ok(await run(w.c, { dataset: 'tasks', measures: ['count', 'open', 'closed', 'avgResolutionHours'], groupBy: [{ field: 'created', interval: 'day' }, { field: 'person' }], filter: 'priority >= 0' }));
    expect(section(live).source).toBe('live');
    await h.app.get(ReportSummaryService).refreshTenant(w.tenantId);
    const summary = ok(await run(w.c, { dataset: 'tasks', measures: ['count', 'open', 'closed', 'avgResolutionHours'], groupBy: [{ field: 'created', interval: 'day' }, { field: 'person' }] }));
    expect(section(summary).source).toBe('summary');
    expect(section(summary).freshAt).toBeTruthy();
    expect(flat(section(summary))).toBe(flat(section(live)));
    expect(section(summary).totals).toEqual(section(live).totals);
    // A narrower scope never reads the summary.
    expect(section(ok(await run(w.mgr.c, { dataset: 'tasks', measures: ['count'], groupBy: [{ field: 'person' }] }))).source).toBe('live');
    // A change is folded in by the next refresh (only the changed days are recomputed).
    ok(await w.rep.c.post('/v1/tasks', { title: 'Yeni' }), 201);
    await h.app.get(ReportSummaryService).refreshTenant(w.tenantId);
    const after = ok(await run(w.c, { dataset: 'tasks', measures: ['count'], groupBy: [{ field: 'created', interval: 'month' }] }));
    expect(section(after).totals).toEqual([7]);
    // Opportunities: money from the summary equals live too.
    const oppLive = ok(await run(w.c, { dataset: 'opportunities', measures: ['wonAmount', 'winRate', 'avgDealSize'], groupBy: [{ field: 'owner' }], filter: 'probability >= 0' }));
    const oppSum = ok(await run(w.c, { dataset: 'opportunities', measures: ['wonAmount', 'winRate', 'avgDealSize'], groupBy: [{ field: 'owner' }] }));
    expect(section(oppSum).source).toBe('summary');
    expect(flat(section(oppSum))).toBe(flat(section(oppLive)));

    // The cache: the same person, rights and query answer from it.
    const q = { dataset: 'tasks', measures: ['overdue'], groupBy: [{ field: 'person' }] };
    expect(ok(await run(w.mgr.c, q)).cached).toBe(false);
    expect(ok(await run(w.mgr.c, q)).cached).toBe(true);
    expect(ok(await run(w.rep.c, q)).cached).toBe(false);

    // At most three reports of a tenant at a time: the fourth waits, then 429.
    const slots = new TenantSemaphore(h.redis, 'reports', 3);
    for (const x of ['a', 'b', 'c']) expect(await slots.acquire(w.tenantId, x)).toBe(true);
    const busy = await run(w.c, { dataset: 'tasks', measures: ['count'], filter: 'priority >= 0' });
    expect(busy.status).toBe(429);
    expect(busy.body.code).toBe('REPORT_BUSY');
    for (const x of ['a', 'b', 'c']) await slots.release(w.tenantId, x);
    ok(await run(w.c, { dataset: 'tasks', measures: ['count'], filter: 'priority >= 0' }));

    // Money sorts as numbers: 100 before 90 (as text "90.00" would come first).
    const small = await opp(w.c, { name: 'Küçük', amount: '90' });
    await win(w.c, small.id);
    const sorted = ok(await run(w.c, { dataset: 'opportunities', measures: ['wonAmount'], groupBy: [{ field: 'owner' }], filter: 'probability >= 0', sort: { by: 'wonAmount', dir: 'desc' } }));
    expect(rowsOf(section(sorted)).map(([, v]) => v)).toEqual(['100.00', '90.00']);

    // A new tenant currency or time zone makes the summary unusable until it is rebuilt in them.
    const wide = { dataset: 'tasks', measures: ['count'], groupBy: [{ field: 'created', interval: 'month' }], period: { preset: 'last90' } };
    expect(section(ok(await run(w.c, wide))).source).toBe('summary');
    await sql(`UPDATE tenants SET currency = 'EUR' WHERE id = $1`, [w.tenantId]);
    expect(section(ok(await run(w.c, wide))).source).toBe('live');
    await h.app.get(ReportSummaryService).refreshTenant(w.tenantId);
    // (Another query: the live answer above is cached under the new currency.)
    const rebuilt = ok(await run(w.c, { ...wide, groupBy: [{ field: 'created', interval: 'week' }] }));
    expect(rebuilt).toMatchObject({ currency: 'EUR' });
    expect(section(rebuilt).source).toBe('summary');
  });
});

describe('saved and scheduled reports (MGR-06, AC-G8-2)', () => {
  it('a saved report runs with the viewer’s rights; a schedule sends each recipient their own numbers; who may not see reports is skipped', async () => {
    const w = await setup();
    const a = await opp(w.rep.c, { name: 'Ekip', amount: '1000' });
    const b = await opp(w.other.c, { name: 'Dış', amount: '7000' });
    await win(w.rep.c, a.id);
    await win(w.other.c, b.id);
    const definition = { kind: 'query', query: { dataset: 'opportunities', measures: ['wonCount', 'wonAmount'], groupBy: [{ field: 'owner' }], dateField: 'closed', period: { preset: 'thisMonth' } } };
    const saved = ok(await w.mgr.c.post(`${R}/saved`, { name: 'Ekip satışları', definition, visibility: 'shared' }), 201);
    expect(saved).toMatchObject({ name: 'Ekip satışları', canEdit: true, schedule: null, version: 1 });
    const id = String(saved.id);

    // Shared: the rep sees the definition, and their own numbers; they may not change it.
    expect((ok(await w.rep.c.get(`${R}/saved`)).data as Json[]).map((x) => x.id)).toContain(id);
    expect(ok(await w.rep.c.get(`${R}/saved/${id}`))).toMatchObject({ canEdit: false });
    expect(section(ok(await w.rep.c.get(`${R}/saved/${id}/result`))).totals).toEqual([1, '1000.00']);
    expect(section(ok(await w.mgr.c.get(`${R}/saved/${id}/result`))).totals).toEqual([1, '1000.00']);
    expect(section(ok(await w.c.get(`${R}/saved/${id}/result`))).totals).toEqual([2, '8000.00']);
    expect((await w.rep.c.req('PATCH', `${R}/saved/${id}`, { name: 'x' }, { 'if-match': '1' })).status).toBe(403);
    expect((await w.mgr.c.req('PATCH', `${R}/saved/${id}`, { name: 'x' })).status).toBe(428);
    expect((await w.mgr.c.req('PATCH', `${R}/saved/${id}`, { name: 'x' }, { 'if-match': '9' })).status).toBe(412);
    expect(ok(await w.mgr.c.req('PATCH', `${R}/saved/${id}`, { name: 'Ekip satışları (aylık)' }, { 'if-match': '1' }))).toMatchObject({ version: 2 });
    // A private one is not there for others; an invalid definition is not saved.
    const mine = ok(await w.other.c.post(`${R}/saved`, { name: 'Benim', definition: { kind: 'ready', key: 'win_rate', period: { preset: 'last30' } } }), 201);
    expect((await w.rep.c.get(`${R}/saved/${String(mine.id)}`)).status).toBe(404);
    expect(code(await w.mgr.c.post(`${R}/saved`, { name: 'Bozuk', definition: { kind: 'query', query: { dataset: 'opportunities', measures: ['nope'] } } }))).toBe('UNKNOWN_FIELD');
    expect((await w.mgr.c.post(`${R}/saved`, { name: 'Yok', definition: { kind: 'ready', key: 'call_kpis', period: { preset: 'last30' } } })).status).toBe(404);

    // Schedule: the analyst only reads (no schedule right); recipients must be active members.
    expect((await w.analyst.c.req('PUT', `${R}/saved/${id}/schedule`, { frequency: 'daily', hour: 8, recipients: [w.analyst.userId] })).status).toBe(403);
    expect(code(await w.mgr.c.req('PUT', `${R}/saved/${id}/schedule`, { frequency: 'daily', hour: 8, recipients: ['00000000-0000-4000-8000-000000000000'] }))).toBe('VALIDATION_FAILED');
    const gone = await member(w.c, 'sales_rep');
    const schedule = ok(await w.mgr.c.req('PUT', `${R}/saved/${id}/schedule`, {
      frequency: 'weekly', weekday: 1, hour: 8, format: 'csv', recipients: [w.mgr.userId, w.rep.userId, gone.userId],
    }));
    expect(schedule).toMatchObject({ frequency: 'weekly', weekday: 1, hour: 8, format: 'csv', active: true });
    expect(new Date(String(schedule.nextRunAt)).getTime()).toBeGreaterThan(Date.now());
    await sql(`UPDATE memberships SET status = 'suspended' WHERE tenant_id = $1 AND user_id = $2`, [w.tenantId, gone.userId]);
    // The export policy is off: Managers get no file, only the summary.
    await sql(`UPDATE report_schedules SET next_run_at = now() - interval '1 minute' WHERE tenant_id = $1`, [w.tenantId]);
    const svc = h.app.get(SavedReportsService);
    expect(await svc.runDue()).toBe(2);
    expect(await svc.runDue()).toBe(0);
    const mgrMail = h.mailer.last('scheduled_report', w.mgr.email);
    const repMail = h.mailer.last('scheduled_report', w.rep.email);
    if (mgrMail.template !== 'scheduled_report' || repMail.template !== 'scheduled_report') throw new Error('wrong template');
    expect(mgrMail.vars.reportName).toBe('Ekip satışları (aylık)');
    // Each recipient's own numbers: neither the outside rep's 7 000 nor their name.
    for (const mail of [mgrMail, repMail]) {
      const text = JSON.stringify(mail.vars.sections);
      expect(text).toContain(w.rep.name);
      expect(text).not.toContain(w.other.name);
      expect(text).not.toMatch(/7[.,]?000/);
      expect(mail.vars.noAttachment).toBe('not_allowed');
      expect(mail.attachment).toBeUndefined();
    }
    const deliveries = ok(await w.mgr.c.get(`${R}/saved/${id}/deliveries`)).data as Json[];
    expect(deliveries.map((d) => [(d.recipient as Json).id, d.status, d.reason]).sort()).toEqual([
      [w.mgr.userId, 'sent', null], [w.rep.userId, 'sent', null], [gone.userId, 'skipped', 'not_member'],
    ].sort());
    expect((await sql(`SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = $1 AND type = 'report.scheduled_sent'`, [w.tenantId]))[0]?.n).toBe(1);

    // With the export policy on, the Manager's copy carries their own watermarked CSV; the rep (no export right) none.
    await setConfig(w, 'reporting.export_policy', { enabled: true, maxRows: 1000, watermark: true });
    await sql(`UPDATE report_schedules SET next_run_at = now() - interval '1 minute' WHERE tenant_id = $1`, [w.tenantId]);
    expect(await svc.runDue()).toBe(2);
    const withFile = h.mailer.last('scheduled_report', w.mgr.email);
    if (withFile.template !== 'scheduled_report') throw new Error('wrong template');
    expect(withFile.attachment?.mime).toBe('text/csv');
    const csv = Buffer.from(withFile.attachment?.base64 ?? '', 'base64').toString('utf8');
    expect(csv).toContain(w.mgr.email);
    expect(csv).toContain('1000');
    expect(csv).not.toContain('7000');
    const repFile = h.mailer.last('scheduled_report', w.rep.email);
    if (repFile.template !== 'scheduled_report') throw new Error('wrong template');
    expect(repFile.vars.noAttachment).toBe('not_allowed');

    ok(await w.mgr.c.req('DELETE', `${R}/saved/${id}/schedule`), 204);
    expect(ok(await w.mgr.c.get(`${R}/saved/${id}`)).schedule).toBeNull();
    ok(await w.mgr.c.req('DELETE', `${R}/saved/${id}`), 204);
    expect((await w.rep.c.get(`${R}/saved/${id}`)).status).toBe(404);
  });

  it('next run: daily, weekly, monthly at the hour in the schedule’s time zone, across DST', () => {
    const at = new Date('2026-11-30T10:00:00Z'); // Monday, 13:00 in Istanbul
    expect(nextRun({ frequency: 'daily', hour: 8, weekday: null, dayOfMonth: null, timezone: 'Europe/Istanbul' }, at).toISOString()).toBe('2026-12-01T05:00:00.000Z');
    expect(nextRun({ frequency: 'daily', hour: 14, weekday: null, dayOfMonth: null, timezone: 'Europe/Istanbul' }, at).toISOString()).toBe('2026-11-30T11:00:00.000Z');
    expect(nextRun({ frequency: 'weekly', hour: 8, weekday: 1, dayOfMonth: null, timezone: 'Europe/Istanbul' }, at).toISOString()).toBe('2026-12-07T05:00:00.000Z');
    expect(nextRun({ frequency: 'monthly', hour: 9, weekday: null, dayOfMonth: 1, timezone: 'Europe/Istanbul' }, at).toISOString()).toBe('2026-12-01T06:00:00.000Z');
    // London moves to summer time on 29 March 2026: 08:00 local is 07:00 UTC after it, 08:00 before.
    expect(nextRun({ frequency: 'daily', hour: 8, weekday: null, dayOfMonth: null, timezone: 'Europe/London' }, new Date('2026-03-28T12:00:00Z')).toISOString()).toBe('2026-03-29T07:00:00.000Z');
    expect(nextRun({ frequency: 'daily', hour: 8, weekday: null, dayOfMonth: null, timezone: 'Europe/London' }, new Date('2026-03-27T12:00:00Z')).toISOString()).toBe('2026-03-28T08:00:00.000Z');
  });
});

describe('export policy (MGR-07, AC-G8-5)', () => {
  it('refused and audited outside the policy; within it a watermarked file, refused over the row limit; list exports too', async () => {
    const w = await setup();
    await opp(w.rep.c, { name: 'Bir', amount: '10' });
    await opp(w.rep.c, { name: 'İki', amount: '20' });
    const body = { source: { kind: 'query', query: { dataset: 'opportunities', measures: ['count'], groupBy: [{ field: 'stage' }], period: { preset: 'last30' } } }, format: 'csv' };
    const denials = async () => (await sql(`SELECT actor_id::text AS actor, details FROM audit_log WHERE tenant_id = $1 AND action = 'report.export_denied' ORDER BY at`, [w.tenantId]))
      .map((a) => [a.actor, (a.details as Json).reason]);

    // Policy off: a Manager and an Analyst are refused (403), and so is the list export; a rep never may.
    expect(code(await w.mgr.c.post(`${R}/export`, body))).toBe('FORBIDDEN');
    expect(code(await w.analyst.c.post(`${R}/export`, body))).toBe('FORBIDDEN');
    expect(code(await w.mgr.c.get('/v1/exports/opportunity'))).toBe('FORBIDDEN');
    expect(code(await w.rep.c.post(`${R}/export`, body))).toBe('FORBIDDEN');
    expect(await denials()).toEqual([[w.mgr.userId, 'policy_disabled'], [w.analyst.userId, 'policy_disabled'], [w.mgr.userId, 'policy_disabled'], [w.rep.userId, 'no_permission']]);

    // The Admin always may: a CSV whose first line names who exported it.
    const admin = await w.c.post(`${R}/export`, body);
    expect(admin.status).toBe(200);
    const inject = async (c: Client, payload: Json) => h.app.getHttpAdapter().getInstance().inject({ method: 'POST', url: `${R}/export`, headers: { authorization: `Bearer ${c.accessToken ?? ''}`, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    const file = await inject(w.c, body);
    expect(String(file.headers['content-disposition'])).toMatch(/attachment; filename="report-\d{4}-\d{2}-\d{2}\.csv"/);
    const rows = parseCsv(file.body);
    expect(rows[0]?.[0]).toMatch(new RegExp(`Flexa · .* · dışa aktaran .*<${w.email.replace(/[.+]/g, '\\$&')}> · \\d{4}-.* · Gizli`));
    expect(rows.flat()).toEqual(expect.arrayContaining(['Fırsatlar', 'Aşama', 'Sayı', 'Toplam', '2']));

    // Policy on with a row limit of one: the Manager gets a file of the team's rows; too many rows is refused.
    await setConfig(w, 'reporting.export_policy', { enabled: true, maxRows: 1, watermark: true });
    const mgrFile = await inject(w.mgr.c, { ...body, format: 'xlsx' });
    expect(mgrFile.statusCode).toBe(200);
    const sheet = readXlsx(mgrFile.rawPayload);
    expect(sheet[0]?.[0]).toContain(w.mgr.email);
    const big = await w.mgr.c.post(`${R}/export`, { ...body, source: { kind: 'query', query: { dataset: 'opportunities', measures: ['count'], groupBy: [{ field: 'owner' }, { field: 'stage' }], period: { preset: 'last30' } } } });
    expect(big.status).toBe(200);
    await opp(w.mgr.c, { name: 'Üç', amount: '30' });
    const over = await w.mgr.c.post(`${R}/export`, { ...body, source: { kind: 'query', query: { dataset: 'opportunities', measures: ['count'], groupBy: [{ field: 'owner' }], period: { preset: 'last30' } } } });
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({ code: 'EXPORT_ROW_LIMIT', rows: 2, maxRows: 1 });
    expect((await denials()).at(-1)).toEqual([w.mgr.userId, 'row_limit']);
    // The list export stops at the policy's limit and says so; the watermark comes first.
    const list = await h.app.getHttpAdapter().getInstance().inject({ method: 'GET', url: '/v1/exports/opportunity', headers: { authorization: `Bearer ${w.mgr.c.accessToken ?? ''}` } });
    expect(list.statusCode).toBe(200);
    const lines = parseCsv(list.body);
    expect(lines[0]?.[0]).toContain(w.mgr.email);
    expect(lines).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 200));
    const exported = await sql(`SELECT action, details FROM audit_log WHERE tenant_id = $1 AND action IN ('report.exported', 'data.exported') ORDER BY at`, [w.tenantId]);
    expect(exported.map((a) => [a.action, (a.details as Json).watermark])).toEqual([
      ['report.exported', true], ['report.exported', true], ['report.exported', true], ['report.exported', true], ['data.exported', true],
    ]);
    expect((exported.at(-1)?.details as Json).truncated).toBe(true);
    // Without the watermark the file starts with the column names.
    await setConfig(w, 'reporting.export_policy', { enabled: true, maxRows: 10, watermark: false });
    const plain = parseCsv((await inject(w.mgr.c, body)).body);
    expect(plain[0]?.[0]).toBe('Fırsatlar');
  });
});

describe('call metrics (CC-19)', () => {
  it('AHT, ASA, abandonment, service level, first contact resolution, contact rate and call-to-sale, in the agent’s scope', async () => {
    const admin = await signupAndLogin(h);
    for (const m of ['crm', 'sales_b2b', 'call_center', 'reporting_advanced']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
    const adminId = String((ok(await admin.c.get('/v1/me')).user as Json).id);
    const agent = await member(admin.c, 'call_agent');
    const provider = String((ok(await admin.c.post('/v1/telephony/providers', { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: uniq('tok') }), 201).provider as Json).id);
    const contact = ok(await admin.c.post('/v1/contacts', { firstName: 'Arayan', lastName: 'Müşteri', segments: ['b2b'] }), 201);
    // Two days ago: two inbound calls from the same number (the first is not resolved at first contact), one abandoned,
    // two outbound (one reached). The first call's customer wins an opportunity afterwards (call to sale).
    const calls: [string, string, string, number | null, number | null, number, number, string | null, string][] = [
      // direction, from, agent, answer after (s), talk (s), held (s), wrap after end (s), disposition, related
      ['in', '+905321110001', agent.userId, 10, 120, 10, 20, 'sale', String(contact.id)],
      ['in', '+905321110001', agent.userId, 30, 60, 0, 0, null, ''],
      ['in', '+905321110002', adminId, null, null, 0, 0, null, ''],
      ['out', '+902161110000', adminId, 5, 30, 0, 0, null, ''],
      ['out', '+902161110000', adminId, null, null, 0, 0, null, ''],
    ];
    let i = 0;
    for (const [dir, from, who, ans, talk, held, wrap, disp, related] of calls) {
      i += 1;
      await sql(`
        INSERT INTO calls (tenant_id, provider_id, provider_call_id, direction, from_e164, to_e164, status, cause, ringing_at, answered_at, ended_at, held_sec, duration_sec, talk_sec,
          agent_user_id, related_type, related_id, customer_segment, source, disposition_code, wrapped_at, wrapped_by)
        SELECT $1, $2, $3, $4, $5, '+902161110000', 'ended', CASE WHEN $6::int IS NULL THEN 'no_answer' ELSE 'completed' END,
          t0, t0 + make_interval(secs => $6::int), t0 + make_interval(secs => COALESCE($6::int, 40) + COALESCE($7::int, 0)), $8, COALESCE($6::int, 40) + COALESCE($7::int, 0), $7::int,
          $9::uuid, CASE WHEN $10 = '' THEN NULL ELSE 'contact' END, NULLIF($10, '')::uuid, 'b2b', 'webhook', $11::text,
          CASE WHEN $11::text IS NULL THEN NULL ELSE t0 + make_interval(secs => $6::int + $7::int + $12::int) END, CASE WHEN $11::text IS NULL THEN NULL ELSE $9::uuid END
        FROM (SELECT now() - interval '2 days' + make_interval(mins => $13::int) AS t0) x`,
      [admin.tenantId, provider, uniq('c'), dir, from, ans, talk, held, who, related, disp, wrap, i * 10]);
    }
    const o = await opp(admin.c, { name: 'Çağrıdan gelen', amount: '500', primaryContactId: contact.id });
    await win(admin.c, o.id);

    const measures = ['answered', 'abandonRate', 'serviceLevel', 'ahtSec', 'asaSec', 'fcrRate'];
    const all = ok(await run(admin.c, { dataset: 'calls', measures }));
    expect(section(all).totals).toEqual([3, 33.33, 33.33, 80, 20, 50]);
    const more = ok(await run(admin.c, { dataset: 'calls', measures: ['inbound', 'outbound', 'abandoned', 'contactRate', 'convertedCalls', 'conversionRate'] }));
    expect(section(more).totals).toEqual([3, 2, 1, 50, 1, 33.33]);
    const disp = ok(await run(admin.c, { dataset: 'calls', measures: ['count'], groupBy: [{ field: 'disposition' }], filter: 'disposition IS NOT EMPTY' }));
    expect(rowsOf(section(disp))).toEqual([['sale', 1]]);
    // The outcome reads by the workspace's name for it: the default, then the Admin's; a removed one by its code.
    // (Each time another filter: results are cached for two minutes.)
    const outcome = async (minTalk: number) => ((section(ok(await run(admin.c, { dataset: 'calls', measures: ['count'], groupBy: [{ field: 'disposition' }], filter: `disposition IS NOT EMPTY AND talkSec > ${String(minTalk)}` }))).rows as Json[])[0]?.labels);
    expect(await outcome(1)).toEqual(['Satış']);
    const code = { code: 'sale', label: 'Satış yapıldı', requiresNote: false, followUp: 'none' };
    await setConfig(admin, 'call_center.dispositions', { codes: [code] });
    expect(await outcome(2)).toEqual(['Satış yapıldı']);
    await setConfig(admin, 'call_center.dispositions', { codes: [{ ...code, code: 'other' }] });
    expect(await outcome(3)).toEqual([null]);
    // The agent sees their own calls only; the ready report is there with the call center on.
    const own = ok(await run(agent.c, { dataset: 'calls', measures: ['count', 'answered', 'ahtSec'] }));
    expect(own.scope).toBe('own');
    expect(section(own).totals).toEqual([2, 2, 105]);
    expect((ok(await admin.c.get(`${R}/catalog`)).ready as Json[]).map((x) => x.key)).toEqual(expect.arrayContaining(['call_kpis', 'agent_performance', 'dispositions', 'call_to_sale']));
    const kpis = ok(await admin.c.get(`${R}/ready/call_kpis?preset=last7`));
    expect(section(kpis).totals).toEqual([3, 33.33, 33.33, 80, 20, 50]);
  });
});
