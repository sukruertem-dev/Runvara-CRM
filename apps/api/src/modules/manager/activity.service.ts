import { Inject, Injectable } from '@nestjs/common';
import type { TeamActivity, TeamActivityQuery, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { hiddenFields, recordPredicate, uuidArray, type ShareType } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { CRM, type CrmType } from '../crm/crm-objects';
import { resolvePeriod } from '../reports/engine';
import { TASK_SHAPE, taskReadPredicate } from '../tasks/tasks.service';
import { boardPeriod } from './board.service';

// Team activity (MGR-08, docs/p11-plan.md §19): what the members of the caller's teams did — timeline events they
// caused, tasks they closed, sign-ins. audit.read (A23): a Manager sees their teams only, an Admin everyone. The feed
// names a record only when the caller may read it: the audit never shows what the caller could not open.

type Activity = z.output<typeof TeamActivity>;
const PAGE = 50;
const TITLE: Record<CrmType, string> = { account: 'name', contact: 'full_name', lead: 'full_name', opportunity: 'name', case: 'subject' };
/** The view fields a record's name shows (field-level security): any of them hidden, the name is not shown. */
const NAME_FIELDS: Record<ShareType, readonly string[]> = {
  task: ['title'], account: ['name'], contact: ['fullName', 'firstName', 'lastName'], lead: ['fullName', 'firstName', 'lastName'], opportunity: ['name'], case: ['subject'],
};
const nameHidden = (t: TenantRequestContext, type: ShareType): boolean => {
  const hidden = hiddenFields(t, type);
  return NAME_FIELDS[type].some((f) => hidden.has(f));
};

@Injectable()
export class TeamActivityService {
  constructor(@Inject(DB) private readonly db: DbHandle) {}

  /** SQL over an event `e`: may the caller read its record now, and the record's name. */
  private async readable(tx: Db, t: TenantRequestContext): Promise<{ ok: SQL; name: SQL }> {
    const ok = [sql`WHEN e.record_type = 'task' THEN EXISTS (SELECT 1 FROM ${TASK_SHAPE.from} WHERE t.id = e.record_id AND t.deleted_at IS NULL AND ${await taskReadPredicate(tx, t)})`];
    const name = nameHidden(t, 'task') ? [] : [sql`WHEN e.record_type = 'task' THEN (SELECT t.title FROM tasks t WHERE t.id = e.record_id)`];
    if (t.authz.enabledModules.has('crm')) {
      for (const type of Object.keys(CRM) as CrmType[]) {
        const def = CRM[type];
        ok.push(sql`WHEN e.record_type = ${type} THEN EXISTS (SELECT 1 FROM ${def.from} WHERE t.id = e.record_id AND t.deleted_at IS NULL AND ${await recordPredicate(tx, t, def.shape, 'read')})`);
        if (!nameHidden(t, type)) name.push(sql`WHEN e.record_type = ${type} THEN (SELECT t.${sql.raw(TITLE[type])} FROM ${sql.raw(def.table)} t WHERE t.id = e.record_id)`);
      }
    }
    return { ok: sql`CASE ${sql.join(ok, sql` `)} ELSE false END`, name: name.length ? sql`CASE ${sql.join(name, sql` `)} END` : sql`NULL::text` };
  }

  async activity(t: TenantRequestContext, q: z.output<typeof TeamActivityQuery>): Promise<Activity> {
    const d = authorize(t, 'audit.read', 'read');
    const teamOnly = d.grant.scope !== 'all';
    const range = resolvePeriod(boardPeriod(q.period, t.tenant.timezone), t.tenant.timezone);
    const from = sql`(${range.from}::date)::timestamp AT TIME ZONE ${t.tenant.timezone}`;
    const until = sql`((${range.until}::date + 1)::timestamp) AT TIME ZONE ${t.tenant.timezone}`;
    let cursor: { at: string; id: string } | null = null;
    if (q.before) {
      try {
        cursor = JSON.parse(Buffer.from(q.before, 'base64url').toString('utf8')) as { at: string; id: string };
        if (typeof cursor.at !== 'string' || typeof cursor.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(cursor.id) || Number.isNaN(Date.parse(cursor.at))) throw new Error('bad');
      } catch {
        throw new ProblemError('CURSOR_INVALID');
      }
    }
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const people = (await tx.execute<{ id: string; display_name: string }>(sql`
        SELECT u.id, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.status = 'active' ${teamOnly ? sql`AND m.user_id = ANY(${uuidArray(t.access.teamMemberIds)})` : sql``}
        ORDER BY u.display_name, u.id`)).rows;
      const ids = people.map((p) => p.id);
      if (q.userId && !ids.includes(q.userId)) throw new ProblemError('NOT_FOUND');
      const list = uuidArray(ids);
      const events = (await tx.execute<{ actor_id: string; kind: string; n: number; last_at: string }>(sql`
        SELECT e.actor_id, e.kind, count(*)::int AS n, max(e.occurred_at) AS last_at FROM activity_events e
        WHERE e.actor_id = ANY(${list}) AND e.occurred_at >= ${from} AND e.occurred_at < ${until} GROUP BY e.actor_id, e.kind`)).rows;
      const closed = (await tx.execute<{ user_id: string; n: number }>(sql`
        SELECT COALESCE(t.assignee_user_id, t.owner_user_id) AS user_id, count(*)::int AS n FROM tasks t
        WHERE t.deleted_at IS NULL AND COALESCE(t.assignee_user_id, t.owner_user_id) = ANY(${list}) AND t.closed_at >= ${from} AND t.closed_at < ${until}
        GROUP BY 1`)).rows;
      const signIns = (await tx.execute<{ user_id: string; sign_ins: number; last_at: string | null }>(sql`
        SELECT user_id, sign_ins, last_at FROM app.member_sign_ins(${list}, ${from}, ${until})`)).rows;

      let feed: Activity['feed'] = null;
      let nextCursor: string | null = null;
      if (q.userId) {
        const r = await this.readable(tx, t);
        const rows = (await tx.execute<{ id: string; kind: string; record_type: string; record_id: string; ok: boolean; name: string | null; occurred_at: string }>(sql`
          SELECT e.id, e.kind, e.record_type, e.record_id, ${r.ok} AS ok, CASE WHEN ${r.ok} THEN ${r.name} END AS name, e.occurred_at
          FROM activity_events e WHERE e.actor_id = ${q.userId} AND e.occurred_at >= ${from} AND e.occurred_at < ${until}
            ${cursor ? sql`AND (e.occurred_at, e.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : sql``}
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT ${PAGE + 1}`)).rows;
        const page = rows.slice(0, PAGE);
        feed = page.map((e) => ({ id: e.id, kind: e.kind, recordType: e.record_type, recordId: e.record_id, recordName: e.ok ? e.name : null, readable: e.ok, at: new Date(e.occurred_at).toISOString() }));
        const last = page.at(-1);
        if (rows.length > PAGE && last) nextCursor = Buffer.from(JSON.stringify({ at: new Date(last.occurred_at).toISOString(), id: last.id })).toString('base64url');
      }

      const latest = (...xs: (string | null | undefined)[]): string | null => {
        const ms = xs.filter((x): x is string => Boolean(x)).map((x) => new Date(x).getTime());
        return ms.length ? new Date(Math.max(...ms)).toISOString() : null;
      };
      return {
        period: range,
        people: people.map((p) => {
          const mine = events.filter((e) => e.actor_id === p.id);
          const s = signIns.find((x) => x.user_id === p.id);
          return {
            user: { id: p.id, displayName: p.display_name },
            events: Object.fromEntries(mine.map((e) => [e.kind, e.n])),
            tasksClosed: closed.find((c) => c.user_id === p.id)?.n ?? 0,
            signIns: s?.sign_ins ?? 0,
            lastActiveAt: latest(...mine.map((e) => e.last_at), s?.last_at),
          };
        }),
        feed,
        nextCursor,
      };
    });
  }
}
