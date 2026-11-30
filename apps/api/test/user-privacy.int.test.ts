import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { UserPrivacyService } from '../src/modules/privacy/user-privacy.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P11a (docs/p11-plan.md §5, AC-F7-5): a member's own data export; the Admin erases a member (records to another
// member, links gone, sessions ended, personal data anonymized when in no other workspace); retention.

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

async function invite(admin: Client, role: string, email = `${uniq(role)}@firma.test`) {
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  const token = h.mailer.tokenFrom('invitation', email);
  const accepted = await c.post('/v1/invitations/accept', { token, password: PASSWORD, displayName: 'Rana Yıldız' });
  // Someone who already has an account accepts signed in.
  if (accepted.status !== 200) {
    ok(await c.post('/v1/auth/login', { email, password: PASSWORD }));
    ok(await c.post('/v1/invitations/accept', { token }));
  }
  const login = ok(await c.post('/v1/auth/login', { email, password: PASSWORD }));
  return { c, userId: (login.user as { id: string }).id, email };
}

describe('a member’s personal data (AC-F7-5)', () => {
  it('exports one’s own data; the Admin erases a member: records move, sessions end, personal data is anonymized', async () => {
    const admin = await signupAndLogin(h);
    ok(await admin.c.post('/v1/modules/crm/enable'));
    const rep = await invite(admin.c, 'sales_rep');
    const manager = await invite(admin.c, 'manager');
    const contact = ok(await rep.c.post('/v1/contacts', { firstName: 'Can', lastName: 'Ak', segments: ['b2b'] }), 201);
    const task = ok(await rep.c.post('/v1/tasks', { title: 'Ara', priority: 2 }), 201);
    ok(await rep.c.post(`/v1/contacts/${String(contact.id)}/comments`, { body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Görüştüm' }] }] } }), 201);

    const mine = ok(await rep.c.get('/v1/me/data-export'));
    expect(mine.profile).toMatchObject({ id: rep.userId, email: rep.email, displayName: 'Rana Yıldız' });
    expect(mine.membership).toMatchObject({ status: 'active', roles: ['sales_rep'] });
    expect((mine.comments as Json[])[0]).toMatchObject({ recordType: 'contact', recordId: contact.id, text: 'Görüştüm' });
    expect(mine.recordsCreated).toMatchObject({ contacts: 1, tasks: 1, comments: 1 });
    expect((mine.sessions as Json[]).length).toBeGreaterThan(0);
    expect((await sql(`SELECT 1 FROM audit_log WHERE tenant_id = $1 AND action = 'privacy.self_exported' AND actor_id = $2`, [admin.tenantId, rep.userId])).length).toBe(1);

    // Guard rails: only the Admin, never oneself, the new owner must be an active member.
    expect(code(await manager.c.post(`/v1/users/${rep.userId}/erase`, { transferTo: manager.userId }))).toBe('FORBIDDEN');
    const adminId = String((ok(await admin.c.get('/v1/me')).user as Json).id);
    expect(code(await admin.c.post(`/v1/users/${adminId}/erase`, { transferTo: manager.userId }))).toBe('VALIDATION_FAILED');
    expect(code(await admin.c.post(`/v1/users/${rep.userId}/erase`, { transferTo: rep.userId }))).toBe('VALIDATION_FAILED');
    expect(code(await admin.c.post(`/v1/users/${rep.userId}/erase`, { transferTo: '00000000-0000-7000-8000-000000000000' }))).toBe('VALIDATION_FAILED');

    const r = ok(await admin.c.post(`/v1/users/${rep.userId}/erase`, { transferTo: manager.userId }));
    expect(r).toEqual({ transferred: { contacts: 1, tasks: 1 }, anonymized: true });
    expect((await sql(`SELECT owner_user_id FROM contacts WHERE id = $1`, [contact.id]))[0]?.owner_user_id).toBe(manager.userId);
    expect((await sql(`SELECT owner_user_id FROM tasks WHERE id = $1`, [task.id]))[0]?.owner_user_id).toBe(manager.userId);
    const [u] = await sql(`SELECT email::text AS email, display_name, status, anonymized_at FROM users WHERE id = $1`, [rep.userId]);
    expect(u).toMatchObject({ email: `deleted+${rep.userId}@invalid`, display_name: 'Silinmiş kullanıcı', status: 'disabled' });
    expect(u?.anonymized_at).not.toBeNull();
    expect((await sql(`SELECT status FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, rep.userId]))[0]?.status).toBe('suspended');
    expect((await sql(`SELECT count(*)::int AS n FROM user_roles WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, rep.userId]))[0]?.n).toBe(0);
    expect((await sql(`SELECT count(*)::int AS n FROM user_credentials WHERE user_id = $1`, [rep.userId]))[0]?.n).toBe(0);
    // The person's sessions ended; they cannot sign in again.
    expect((await rep.c.get('/v1/me')).status).toBe(401);
    expect((await new Client(h.app).post('/v1/auth/login', { email: rep.email, password: PASSWORD })).status).toBe(401);
    // The comment stays with the record; its author now shows as the anonymous name.
    expect((await sql(`SELECT count(*)::int AS n FROM comments WHERE author_id = $1`, [rep.userId]))[0]?.n).toBe(1);
    const [entry] = await sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'user.erased'`, [admin.tenantId]);
    expect(entry?.details).toMatchObject({ transferTo: manager.userId, anonymized: true });
    expect(JSON.stringify(entry?.details)).not.toContain(rep.email);
  });

  it('a person in another workspace keeps their account: only this membership goes', async () => {
    const a = await signupAndLogin(h);
    const b = await signupAndLogin(h);
    const email = `${uniq('both')}@firma.test`;
    const inA = await invite(a.c, 'sales_rep', email);
    const helper = await invite(a.c, 'manager');
    await invite(b.c, 'sales_rep', email);
    expect(ok(await a.c.post(`/v1/users/${inA.userId}/erase`, { transferTo: helper.userId }))).toMatchObject({ anonymized: false });
    expect((await sql(`SELECT email::text AS email, status FROM users WHERE id = $1`, [inA.userId]))[0]).toMatchObject({ email, status: 'active' });
    // Still signs in (to the other workspace).
    expect((await new Client(h.app).post('/v1/auth/login', { email, password: PASSWORD })).status).toBe(200);
  });

  it('retention deletes read notifications past the workspace’s period', async () => {
    const admin = await signupAndLogin(h);
    const adminId = String((ok(await admin.c.get('/v1/me')).user as Json).id);
    // Old and read, old and unread, new and read.
    await sql(`INSERT INTO notifications (tenant_id, user_id, kind, source_type, source_id, record_type, record_id, created_at, read_at)
      SELECT $1, $2, 'assigned', 'task', gen_random_uuid(), 'task', gen_random_uuid(), c, r
      FROM (VALUES (now() - interval '400 days', now() - interval '400 days'), (now() - interval '400 days', NULL), (now(), now())) v(c, r)`, [admin.tenantId, adminId]);
    await h.app.get(UserPrivacyService).applyRetention();
    const left = await sql(`SELECT read_at IS NULL AS unread FROM notifications WHERE tenant_id = $1 ORDER BY created_at`, [admin.tenantId]);
    expect(left.map((n) => n.unread)).toEqual([true, false]);
  });
});
