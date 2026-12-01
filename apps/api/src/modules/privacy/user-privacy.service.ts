import { Inject, Injectable, Logger } from '@nestjs/common';
import type { UserErase, z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import type { ObjectStorage } from '../../infra/storage';
import { DB, STORAGE } from '../../infra/tokens';
import { settingValue } from '../telephony/settings';

// P11a (docs/p11-plan.md §5, AC-F7-5): a member's own data (KVKK/GDPR access right) and the Admin's erasure of a
// member: what they own goes to another member, their links in the workspace go, the membership is suspended; with
// no other workspace their personal data is anonymized (`app.erase_member`). Retention: read notifications and old
// import files are deleted after the workspace's period (`privacy.retention`, daily).

const CREATED_BY_TABLES = ['tasks', 'accounts', 'contacts', 'leads', 'opportunities', 'cases', 'comments', 'attachments'] as const;
const iso = (v: string | Date | null): string | null => (v ? new Date(v).toISOString() : null);

@Injectable()
export class UserPrivacyService {
  private readonly log = new Logger('privacy');

  constructor(@Inject(DB) private readonly db: DbHandle, @Inject(STORAGE) private readonly storage: ObjectStorage | null) {}

  /** Everything the workspace holds about the caller as a person (not the records of the business). */
  async dataExport(t: TenantRequestContext, ip: string) {
    const me = t.principal.userId;
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [profile] = (await tx.execute<{ id: string; email: string; display_name: string; locale: string; timezone: string; created_at: string }>(sql`
        SELECT id, email::text AS email, display_name, locale, timezone, created_at FROM users WHERE id = ${me}`)).rows;
      const [membership] = (await tx.execute<{ status: string; created_at: string }>(sql`SELECT status, joined_at AS created_at FROM memberships WHERE user_id = ${me}`)).rows;
      const roles = (await tx.execute<{ key: string }>(sql`SELECT r.key FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ${me} ORDER BY r.key`)).rows.map((r) => r.key);
      const teams = (await tx.execute<{ name: string }>(sql`SELECT tm.name FROM team_members m JOIN teams tm ON tm.id = m.team_id WHERE m.user_id = ${me} ORDER BY tm.name`)).rows.map((r) => r.name);
      const sessions = (await tx.execute<{ created_at: string; ip: string | null; user_agent: string | null; revoked_at: string | null }>(sql`
        SELECT created_at, host(ip) AS ip, user_agent, revoked_at FROM auth_sessions WHERE user_id = ${me} ORDER BY created_at DESC LIMIT 100`)).rows;
      const events = (await tx.execute<{ kind: string; ip: string | null; at: string }>(sql`
        SELECT kind, host(ip) AS ip, at FROM auth_events WHERE user_id = ${me} ORDER BY at DESC LIMIT 200`)).rows;
      const prefs = (await tx.execute<{ kind: string; channels: string[] }>(sql`SELECT kind, channels FROM notification_preferences WHERE user_id = ${me} ORDER BY kind`)).rows;
      const notifications = (await tx.execute<{ kind: string; created_at: string; read_at: string | null }>(sql`
        SELECT kind, created_at, read_at FROM notifications WHERE user_id = ${me} ORDER BY created_at DESC LIMIT 500`)).rows;
      const comments = (await tx.execute<{ record_type: string; record_id: string; body_text: string; created_at: string }>(sql`
        SELECT record_type, record_id, body_text, created_at FROM comments WHERE author_id = ${me} AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1000`)).rows;
      const created: Record<string, number> = {};
      for (const table of CREATED_BY_TABLES) {
        const col = table === 'attachments' ? sql`uploaded_by` : table === 'comments' ? sql`author_id` : sql`created_by`;
        created[table] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE ${col} = ${me}`)).rows[0]?.n ?? 0;
      }
      await audit(tx, t.tenant.id, { action: 'privacy.self_exported', actorId: me, targetType: 'user', targetId: me, ip });
      return {
        generatedAt: new Date().toISOString(),
        workspace: { id: t.tenant.id, name: t.tenant.name },
        profile: profile ? { id: profile.id, email: profile.email, displayName: profile.display_name, locale: profile.locale, timezone: profile.timezone, createdAt: iso(profile.created_at) } : null,
        membership: { status: membership?.status ?? null, since: iso(membership?.created_at ?? null), roles, teams, segments: t.availableSegments },
        sessions: sessions.map((s) => ({ createdAt: iso(s.created_at), ip: s.ip, userAgent: s.user_agent, revokedAt: iso(s.revoked_at) })),
        signInEvents: events.map((e) => ({ kind: e.kind, ip: e.ip, at: iso(e.at) })),
        notificationPreferences: prefs,
        notifications: notifications.map((n) => ({ kind: n.kind, createdAt: iso(n.created_at), readAt: iso(n.read_at) })),
        comments: comments.map((c) => ({ recordType: c.record_type, recordId: c.record_id, text: c.body_text, createdAt: iso(c.created_at) })),
        recordsCreated: created,
      };
    });
  }

  /** The Admin erases a member (never themself, never the last Admin). */
  async erase(t: TenantRequestContext, userId: string, body: z.infer<typeof UserErase>, ip: string) {
    authorize(t, 'users.manage');
    if (userId === t.principal.userId) throw new ProblemError('VALIDATION_FAILED', 'you cannot erase yourself');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [m] = (await tx.execute<{ status: string; admin: boolean }>(sql`
        SELECT m.status, EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = m.user_id AND r.key = 'admin') AS admin
        FROM memberships m WHERE m.user_id = ${userId}`)).rows;
      if (!m) throw new ProblemError('NOT_FOUND');
      if (m.admin) {
        const [others] = (await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN memberships mm ON mm.user_id = ur.user_id AND mm.status = 'active'
          WHERE r.key = 'admin' AND ur.user_id <> ${userId}`)).rows;
        if ((others?.n ?? 0) === 0) throw new ProblemError('CONFLICT', 'the workspace needs another Admin first');
      }
      let result: { transferred: Record<string, number>; anonymized: boolean };
      try {
        result = (await tx.execute<{ r: { transferred: Record<string, number>; anonymized: boolean } }>(sql`SELECT app.erase_member(${userId}, ${body.transferTo}) AS r`)).rows[0]?.r ?? { transferred: {}, anonymized: false };
      } catch (e) {
        const msg = (e as { cause?: { message?: string }; message?: string }).cause?.message ?? (e as Error).message;
        if (/new owner|same person/.test(msg)) throw new ProblemError('VALIDATION_FAILED', msg);
        throw e;
      }
      // AIG-08: their AI data goes too (summaries, reports by and about them, saved reports, questions, feedback).
      const ai = (await tx.execute<{ r: Record<string, number> }>(sql`SELECT app.erase_member_ai(${userId}) AS r`)).rows[0]?.r ?? {};
      // The audit trail keeps the person's id (a pseudonym once anonymized), never their name or e-mail.
      await audit(tx, t.tenant.id, { action: 'user.erased', actorId: t.principal.userId, targetType: 'user', targetId: userId, ip, details: { transferTo: body.transferTo, ...result, ai } });
      return result;
    });
  }

  /** Daily: read notifications and old import files past the workspace's retention. */
  async applyRetention(): Promise<{ notifications: number; imports: number; questions: number }> {
    const tenants = await this.db.withAnonymous(async (tx) => (await tx.execute<{ id: string }>(sql`SELECT id FROM app.live_tenant_ids() AS id`)).rows.map((r) => r.id));
    const out = { notifications: 0, imports: 0, questions: 0 };
    for (const tenantId of tenants) {
      try {
        await this.db.withTenant({ tenantId, userId: null }, async (tx) => {
          const p = await settingValue(tx, 'privacy.retention') as { readNotificationsDays: number; importFilesDays: number };
          out.notifications += (await tx.execute<{ n: number }>(sql`SELECT app.purge_read_notifications(${p.readNotificationsDays}) AS n`)).rows[0]?.n ?? 0;
          // AIQ-04: question history past the workspace's retention.
          const ai = await settingValue(tx, 'ai_assistant.settings');
          out.questions += (await tx.execute<{ n: number }>(sql`SELECT app.purge_ai_query_history(${Number(ai.queryHistoryDays)}) AS n`)).rows[0]?.n ?? 0;
          const old = (await tx.execute<{ id: string; file_key: string }>(sql`
            SELECT id, file_key FROM record_imports WHERE created_at < now() - make_interval(days => ${p.importFilesDays}) AND status NOT IN ('queued', 'running', 'validating') LIMIT 500`)).rows;
          for (const i of old) {
            await this.storage?.remove(i.file_key).catch((e: unknown) => { this.log.warn(`import file ${i.id}: ${(e as Error).message}`); });
            await tx.execute(sql`DELETE FROM record_imports WHERE id = ${i.id}`);
            out.imports += 1;
          }
        });
      } catch (e) {
        this.log.warn(`retention for ${tenantId}: ${(e as Error).message}`);
      }
    }
    return out;
  }
}
