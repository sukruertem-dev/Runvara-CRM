import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { parseCsv, readXlsx, XlsxWriter } from '@flexa/tabular';
import { RecordImportService } from '../src/modules/transfer/record-import.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11a (docs/p11-plan.md §2–3): list exports (CSV/XLSX, the list's scope, audited) and record imports (mapping
// proposal, dry run, background run with the uploader's rights, duplicates, errors report, resume after a crash).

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

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId, email };
}
async function setup() {
  const admin = await signupAndLogin(h);
  ok(await admin.c.post('/v1/modules/crm/enable'));
  return admin;
}
/** Raw request (body as given, any content type) through the app. */
async function raw(c: Client, method: 'GET' | 'POST', url: string, body?: string | Buffer, type?: string) {
  const r = await h.app.getHttpAdapter().getInstance().inject({
    method, url, headers: { authorization: `Bearer ${c.accessToken ?? ''}`, ...(type ? { 'content-type': type } : {}) }, ...(body !== undefined ? { payload: body } : {}),
  });
  return { status: r.statusCode, headers: r.headers, raw: r.rawPayload, text: r.body, json: (() => { try { return JSON.parse(r.body) as Json; } catch { return {}; } })() };
}
async function until(c: Client, id: string, statuses: string[]): Promise<Json> {
  for (let i = 0; i < 600; i++) {
    const v = ok(await c.get(`/v1/imports/${id}`));
    if (statuses.includes(String(v.status))) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`import ${id} did not reach ${statuses.join('/')}`);
}

describe('exports (F7)', () => {
  it('streams the caller’s list as CSV or XLSX, neutralizes formulas, audits; needs the export right', async () => {
    const admin = await setup();
    const rep = await member(admin.c, 'sales_rep');
    for (const [first, last] of [['Şükrü', 'Güneş'], ['İpek', '=HYPERLINK("http://x")'], ['Ömer', 'Çelik']]) {
      ok(await admin.c.post('/v1/contacts', { firstName: first, lastName: last, segments: ['b2b'], contactPoints: [{ kind: 'email', value: `${uniq('c')}@ornek.test` }] }), 201);
    }
    const csv = await raw(admin.c, 'GET', '/v1/exports/contact?format=csv&sort=lastName');
    expect(csv.status).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    expect(String(csv.headers['content-disposition'])).toMatch(/attachment; filename="contact-\d{4}-\d{2}-\d{2}\.csv"/);
    expect(csv.text.startsWith('﻿')).toBe(true);
    const rows = parseCsv(csv.text);
    const header = rows[0] ?? [];
    const last = header.indexOf('lastName');
    expect(last).toBeGreaterThanOrEqual(0);
    expect(header).not.toContain('description');
    expect(rows.slice(1).map((r) => r[last])).toEqual(expect.arrayContaining(['Güneş', 'Çelik', `'=HYPERLINK("http://x")`]));
    expect(rows).toHaveLength(4);

    const xlsx = await raw(admin.c, 'GET', '/v1/exports/contact?format=xlsx&fields=id,firstName,lastName,contactPoints');
    expect(xlsx.status).toBe(200);
    const sheet = readXlsx(xlsx.raw);
    expect(sheet[0]).toEqual(['id', 'firstName', 'lastName', 'contactPoints']);
    expect(sheet.slice(1).map((r) => r[1])).toEqual(expect.arrayContaining(['Şükrü', 'İpek', 'Ömer']));

    // The audit trail has each export: what, how many rows, which columns.
    await new Promise((r) => setTimeout(r, 200));
    const audits = await sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'data.exported' ORDER BY at`, [admin.tenantId]);
    expect(audits.map((a) => (a.details as Json).rows)).toEqual([3, 3]);
    expect((audits[1]?.details as Json).format).toBe('xlsx');

    // A sales rep holds no export right; an unknown list does not exist; a bad filter is a normal error.
    expect(code(await rep.c.get('/v1/exports/contact'))).toBe('FORBIDDEN');
    expect((await raw(admin.c, 'GET', '/v1/exports/nothing')).status).toBe(404);
    expect((await raw(admin.c, 'GET', '/v1/exports/contact?q=nope%20%3D%3D')).status).toBe(400);
  });
});

describe('imports (AC-F7-3)', () => {
  it('upload → proposed mapping → dry run → run; duplicates, bad rows with their lines, the uploader’s rights', async () => {
    const admin = await setup();
    const rep = await member(admin.c, 'sales_rep');
    const tag = uniq('i').replace(/[^a-z0-9]/g, '').slice(-6);
    ok(await rep.c.post('/v1/contacts', { firstName: 'Mevcut', lastName: 'Kişi', segments: ['b2b'], contactPoints: [{ kind: 'email', value: `mevcut.${tag}@ornek.test` }] }), 201);
    // Turkish Excel CSV: `;` separator, Turkish headers, one existing e-mail, one bad e-mail, a duplicate in the file,
    // an unknown owner, 2 000 good rows.
    const lines = ['Ad;Soyad;E-posta;Telefon;Segment;Sahip;Notlar'];
    lines.push(`Ayşe;Mevcut;mevcut.${tag}@ornek.test;;b2b;;var olan`);
    lines.push('Bozuk;Adres;bu-eposta-degil;;b2b;;');
    lines.push(`İkinci;Kopya;kopya.${tag}@ornek.test;;b2b;;`);
    lines.push(`Üçüncü;Kopya;kopya.${tag}@ornek.test;;b2b;;`);
    lines.push(`Sahipsiz;Kişi;sahipsiz.${tag}@ornek.test;;b2b;yok@ornek.test;`);
    lines.push(`Sahipli;Kişi;sahipli.${tag}@ornek.test;0532 111 22 33;b2b;${rep.email};"not; noktalı virgüllü"`);
    for (let i = 0; i < 2000; i++) lines.push(`Kişi${String(i)};Toplu${tag};toplu${String(i)}.${tag}@ornek.test;;b2b;;`);
    const file = lines.join('\r\n');
    const up = ok(await (async () => { const r = await raw(rep.c, 'POST', `/v1/imports?type=contact&name=${encodeURIComponent('kişiler.csv')}`, file, 'text/csv'); return { status: r.status, body: r.json, headers: r.headers, cookies: [] }; })(), 201);
    expect(up).toMatchObject({ type: 'contact', format: 'csv', status: 'uploaded', total: 2006, headers: ['Ad', 'Soyad', 'E-posta', 'Telefon', 'Segment', 'Sahip', 'Notlar'] });
    expect(up.mapping).toEqual({ 0: 'firstName', 1: 'lastName', 2: 'email', 3: 'phone', 4: 'segments', 5: 'owner', 6: 'descriptionText' });
    const id = String(up.id);
    const mapping = up.mapping as Record<string, string>;

    // Dry run: everything checked, nothing written.
    ok(await rep.c.post(`/v1/imports/${id}/dry-run`, { mapping, duplicatePolicy: 'skip' }), 202);
    const dry = await until(rep.c, id, ['validated', 'failed']);
    expect(dry).toMatchObject({ status: 'validated', processed: 2006, created: 2002, skipped: 2, failed: 2 });
    expect((await sql(`SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1 AND last_name = $2`, [admin.tenantId, `Toplu${tag}`]))[0]?.n).toBe(0);

    // The run: created with the rep's rights and through the record API (owner, contact points, timeline).
    ok(await rep.c.post(`/v1/imports/${id}/run`, { mapping, duplicatePolicy: 'skip' }), 202);
    const done = await until(rep.c, id, ['done', 'failed']);
    expect(done).toMatchObject({ status: 'done', processed: 2006, created: 2002, skipped: 2, failed: 2, dryRun: { created: 2002, failed: 2 } });
    expect((await sql(`SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1 AND last_name = $2`, [admin.tenantId, `Toplu${tag}`]))[0]?.n).toBe(2000);
    const [owned] = await sql(`SELECT c.owner_user_id, c.description_text, (SELECT count(*)::int FROM contact_points p WHERE p.owner_id = c.id) AS points
      FROM contacts c WHERE tenant_id = $1 AND first_name = 'Sahipli'`, [admin.tenantId]);
    expect(owned).toMatchObject({ owner_user_id: rep.userId, description_text: 'not; noktalı virgüllü', points: 2 });
    expect((await sql(`SELECT count(*)::int AS n FROM activity_events WHERE tenant_id = $1 AND kind = 'created' AND record_type = 'contact'`, [admin.tenantId]))[0]?.n).toBeGreaterThanOrEqual(2002);

    // Bad rows with the line the file shows (header = line 1).
    const errors = await raw(rep.c, 'GET', `/v1/imports/${id}/errors.csv`);
    expect(parseCsv(errors.text).slice(1)).toEqual([['3', 'email', expect.any(String)], ['6', 'owner', `yok@ornek.test is not a member of the workspace`]]);

    // A second file with `update`: the existing record changes, nothing is added.
    const upd = ok(await (async () => { const r = await raw(rep.c, 'POST', '/v1/imports?type=contact&name=guncelle.csv', `Ad,Soyad,E-posta,Unvan\nKişi0,Toplu${tag},toplu0.${tag}@ornek.test,Müdür\n`, 'text/csv'); return { status: r.status, body: r.json, headers: r.headers, cookies: [] }; })(), 201);
    ok(await rep.c.post(`/v1/imports/${String(upd.id)}/run`, { mapping: upd.mapping, duplicatePolicy: 'update' }), 202);
    expect(await until(rep.c, String(upd.id), ['done', 'failed'])).toMatchObject({ status: 'done', updated: 1, created: 0 });
    expect((await sql(`SELECT title FROM contacts WHERE tenant_id = $1 AND first_name = 'Kişi0' AND last_name = $2`, [admin.tenantId, `Toplu${tag}`]))[0]?.title).toBe('Müdür');

    // XLSX works the same; a mapping to an unknown field or twice to one field is refused.
    const parts: Buffer[] = [];
    const w = new XlsxWriter((b) => { parts.push(b); });
    await w.header(['Firma Adı', 'Alan adı', 'Sektör']);
    await w.row([`Örnek Ltd ${tag}`, `ornek-${tag}.com.tr`, 'Lojistik']);
    await w.end();
    const x = await raw(admin.c, 'POST', '/v1/imports?type=account&name=firmalar.xlsx', Buffer.concat(parts), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(x.status).toBe(201);
    expect(x.json.mapping).toEqual({ 0: 'name', 1: 'domain', 2: 'industry' });
    expect(code(await admin.c.post(`/v1/imports/${String(x.json.id)}/run`, { mapping: { 0: 'name', 1: 'name' } }))).toBe('VALIDATION_FAILED');
    expect(code(await admin.c.post(`/v1/imports/${String(x.json.id)}/run`, { mapping: { 0: 'salary' } }))).toBe('VALIDATION_FAILED');
    ok(await admin.c.post(`/v1/imports/${String(x.json.id)}/run`, { mapping: x.json.mapping }), 202);
    expect(await until(admin.c, String(x.json.id), ['done', 'failed'])).toMatchObject({ status: 'done', created: 1 });

    // Someone else's import does not exist for you; an analyst cannot create records, so cannot import.
    expect(code(await admin.c.get(`/v1/imports/${id}`))).toBe('NOT_FOUND');
    const analyst = await member(admin.c, 'analyst');
    expect((await raw(analyst.c, 'POST', '/v1/imports?type=contact&name=a.csv', 'Ad\nX', 'text/csv')).json.code).toBe('FORBIDDEN');
    expect((await raw(rep.c, 'POST', '/v1/imports?type=contact&name=a.csv', 'Ad', 'text/csv')).json.code).toBe('VALIDATION_FAILED');
  });

  it('a run left by a dead process is taken up where it stopped, without writing a row twice', async () => {
    const admin = await setup();
    const tag = uniq('r').replace(/[^a-z0-9]/g, '').slice(-6);
    const lines = ['firstName,lastName,email', ...Array.from({ length: 1200 }, (_, i) => `K${String(i)},Devam${tag},devam${String(i)}.${tag}@ornek.test`)];
    const up = await raw(admin.c, 'POST', '/v1/imports?type=contact&name=devam.csv', lines.join('\n'), 'text/csv');
    const id = String(up.json.id);
    // Queued without starting it here.
    const svc = h.app.get(RecordImportService);
    const original = svc.process.bind(svc);
    svc.process = () => Promise.resolve();
    ok(await admin.c.post(`/v1/imports/${id}/run`, { mapping: up.json.mapping, duplicatePolicy: 'create' }), 202);
    svc.process = original;
    // The state a run leaves when its process dies after the first chunk: running, lease expired, resume point 500
    // (rows 2..501 of the file written by that run).
    await sql(`UPDATE record_imports SET status = 'running', next_row = 500, processed = 500, created = 500, started_at = now() - interval '11 minutes', finished_at = NULL WHERE id = $1`, [id]);
    expect(await svc.sweep()).toBeGreaterThanOrEqual(1);
    expect(await until(admin.c, id, ['done', 'failed'])).toMatchObject({ status: 'done', processed: 1200, created: 1200 });
    // Only the rows after the resume point were written by the run that took over.
    expect((await sql(`SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1 AND last_name = $2`, [admin.tenantId, `Devam${tag}`]))[0]?.n).toBe(700);
    expect((await sql(`SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1 AND first_name = 'K499' AND last_name = $2`, [admin.tenantId, `Devam${tag}`]))[0]?.n).toBe(0);
    // The dead run never counted here (it was stopped before claiming): the sweep's take-over is the first try.
    expect((await sql(`SELECT attempts FROM record_imports WHERE id = $1`, [id]))[0]?.attempts).toBe(1);
  });
});
