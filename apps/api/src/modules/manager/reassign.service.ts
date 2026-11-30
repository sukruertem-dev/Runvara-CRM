import { Inject, Injectable } from '@nestjs/common';
import { permissionScope, recordScope, type RecordResource } from '@flexa/authz';
import { REASSIGN_MAX, REASSIGN_TYPES, type HandoverRequest, type HandoverView, type ReassignPreview, type ReassignRequest, type ReassignResult, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle, type SQL } from '@flexa/db';
import { randomUUID } from 'node:crypto';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { notify } from '../../common/notify';
import { ProblemError } from '../../common/problem';
import { canAssignTo, recordPredicate, uuidArray, type RecordShape } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { CRM } from '../crm/crm-objects';
import { TASK_SHAPE, taskReadPredicate } from '../tasks/tasks.service';

// Reassignment and hand-over (MGR-03, docs/p11-plan.md §17–18). A person's records move in one set-based statement
// per type: only those the caller may read and reassign (A13), only to people the caller may give records to. Each
// moved record gets its timeline entry and domain event; the batch is audited once.

type Kind = {
  type: Exclude<ReassignType, 'callback'>;
  module: string;
  resource: RecordResource;
  shape: RecordShape;
  table: string;
  /** The record is still open (alias `t`, statuses `s` where the shape joins them). */
  open: SQL;
  /** Owned (or, for tasks, assigned) by the person. */
  owned: (from: string) => SQL;
  read: (tx: Db, t: TenantRequestContext) => Promise<SQL>;
};

const crmKind = (type: 'lead' | 'contact' | 'account' | 'opportunity' | 'case', open: SQL): Kind => ({
  type, module: 'crm', resource: CRM[type].resource, shape: CRM[type].shape, table: CRM[type].table, open,
  owned: (from) => sql`t.owner_user_id = ${from}`,
  read: (tx, t) => recordPredicate(tx, t, CRM[type].shape, 'read'),
});

const KINDS: readonly Kind[] = [
  {
    type: 'task', module: 'core', resource: 'core.task', shape: TASK_SHAPE, table: 'tasks', open: sql`t.closed_at IS NULL`,
    owned: (from) => sql`((t.owner_type = 'user' AND t.owner_user_id = ${from}) OR t.assignee_user_id = ${from})`,
    read: taskReadPredicate,
  },
  crmKind('lead', sql`s.category <> 'closed' AND t.converted_at IS NULL`),
  crmKind('contact', sql`TRUE`),
  crmKind('account', sql`TRUE`),
  crmKind('opportunity', sql`s.category <> 'closed'`),
  crmKind('case', sql`s.category <> 'closed'`),
];

type Preview = z.output<typeof ReassignPreview>;
type ReassignType = (typeof REASSIGN_TYPES)[number];

@Injectable()
export class ReassignService {
  constructor(@Inject(DB) private readonly db: DbHandle) {}

  // ------------------------------------------------------------------ who and what
  /** Record types the caller may reassign at all (module on, a reassign grant). */
  private kinds(t: TenantRequestContext): Kind[] {
    return KINDS.filter((k) => t.authz.enabledModules.has(k.module) && recordScope(t.authz, 'reassign', k.resource).kind !== 'none');
  }

  private callbacks(t: TenantRequestContext): boolean {
    return t.authz.enabledModules.has('call_center') && permissionScope(t.authz, 'call_center.callback.manage').kind !== 'none';
  }

  /** A person within the caller's callback scope (everyone, or their teams' members and themself). */
  private callbackReach(t: TenantRequestContext, userId: string): boolean {
    const s = permissionScope(t.authz, 'call_center.callback.manage');
    if (s.kind === 'all') return true;
    if (s.kind === 'none') return false;
    return userId === t.principal.userId || (s.team && t.access.teamMemberIds.includes(userId));
  }

  /** Whose records the caller may move: anyone with a tenant-wide grant, otherwise their teams' members. */
  private reaches(t: TenantRequestContext, userId: string): boolean {
    const wide = this.kinds(t).some((k) => recordScope(t.authz, 'reassign', k.resource).kind === 'all');
    return wide || userId === t.principal.userId || t.access.teamMemberIds.includes(userId) || t.access.managedMemberIds.includes(userId);
  }

  private assertAnyRight(t: TenantRequestContext): void {
    if (this.kinds(t).length === 0 && !this.callbacks(t)) authorize(t, 'core.task.reassign');
  }

  private async person(tx: Db, userId: string): Promise<{ id: string; displayName: string; status: string } | null> {
    const [p] = (await tx.execute<{ id: string; display_name: string; status: string }>(sql`
      SELECT u.id, u.display_name, m.status FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.user_id = ${userId}`)).rows;
    return p ? { id: p.id, displayName: p.display_name, status: p.status } : null;
  }

  /** The source person: a member within reach (otherwise unknown, 404). */
  private async source(tx: Db, t: TenantRequestContext, userId: string) {
    const p = await this.person(tx, userId);
    if (!p || !this.reaches(t, userId)) throw new ProblemError('NOT_FOUND');
    return p;
  }

  /** The receiver: an active member the caller may give records of `kind` to (themself always). */
  private async assertReceiver(tx: Db, t: TenantRequestContext, to: string, types: readonly ReassignType[]): Promise<void> {
    const p = await this.person(tx, to);
    if (!p || p.status !== 'active') throw new ProblemError('VALIDATION_FAILED', 'the receiver must be an active member', { field: 'to' });
    if (to === t.principal.userId) return;
    for (const type of types) {
      const ok = type === 'callback' ? this.callbackReach(t, to) : canAssignTo(t, KINDS.find((k) => k.type === type)?.resource ?? 'core.task', { userId: to });
      if (!ok) throw new ProblemError('FORBIDDEN', 'you may give records only to people within your reassignment scope', { type });
    }
  }

  private async movable(tx: Db, t: TenantRequestContext, k: Kind, from: string): Promise<SQL> {
    return sql`t.deleted_at IS NULL AND ${k.owned(from)} AND ${await k.read(tx, t)} AND ${await recordPredicate(tx, t, k.shape, 'reassign')}`;
  }

  // ------------------------------------------------------------------ preview
  async preview(t: TenantRequestContext, from: string): Promise<Preview> {
    this.assertAnyRight(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const p = await this.source(tx, t, from);
      const types: Preview['types'] = [];
      let outOfScope = 0;
      for (const k of this.kinds(t)) {
        const [c] = (await tx.execute<{ open: number; closed: number; total: number }>(sql`
          SELECT count(*) FILTER (WHERE m.ok AND m.open)::int AS open, count(*) FILTER (WHERE m.ok AND NOT m.open)::int AS closed, count(*)::int AS total
          FROM (SELECT (${k.open}) AS open, (${await this.movable(tx, t, k, from)}) AS ok FROM ${k.shape.from} WHERE t.deleted_at IS NULL AND ${k.owned(from)}) m`)).rows;
        types.push({ type: k.type, open: c?.open ?? 0, closed: c?.closed ?? 0 });
        outOfScope += (c?.total ?? 0) - (c?.open ?? 0) - (c?.closed ?? 0);
      }
      if (this.callbacks(t)) {
        const [c] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM callbacks WHERE owner_user_id = ${from} AND status = 'pending'`)).rows;
        if (this.callbackReach(t, from)) types.push({ type: 'callback', open: c?.n ?? 0, closed: 0 });
        else outOfScope += c?.n ?? 0;
      }
      return { from: { id: p.id, displayName: p.displayName }, types, outOfScope, candidates: await this.candidates(tx, t, from) };
    });
  }

  /** Active members the caller may give tasks (the widest-held type) to, the source excluded. */
  private async candidates(tx: Db, t: TenantRequestContext, from: string): Promise<{ id: string; displayName: string }[]> {
    const rows = (await tx.execute<{ id: string; display_name: string }>(sql`
      SELECT u.id, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.status = 'active' AND m.user_id <> ${from} ORDER BY u.display_name, u.id`)).rows;
    const kinds = this.kinds(t);
    return rows
      .filter((r) => r.id === t.principal.userId || kinds.some((k) => canAssignTo(t, k.resource, { userId: r.id })) || (this.callbacks(t) && this.callbackReach(t, r.id)))
      .map((r) => ({ id: r.id, displayName: r.display_name }));
  }

  // ------------------------------------------------------------------ moving
  async reassign(t: TenantRequestContext, body: z.output<typeof ReassignRequest>, ip: string): Promise<z.output<typeof ReassignResult>> {
    this.assertAnyRight(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.source(tx, t, body.from);
      const moved = await this.moveAll(tx, t, body.from, Object.fromEntries(body.types.map((x) => [x, body.to])), body.types, body.openOnly, ip, 'records.reassigned_bulk');
      return { moved, total: Object.values(moved).reduce((a, b) => a + b, 0) };
    });
  }

  /** Moves the chosen types, each to its receiver, in the caller's transaction; one audit entry for the batch. */
  private async moveAll(tx: Db, t: TenantRequestContext, from: string, to: Partial<Record<ReassignType, string>>, types: readonly ReassignType[], openOnly: boolean, ip: string, action: string): Promise<Record<string, number>> {
    const allowed = new Set<ReassignType>([...this.kinds(t).map((k) => k.type), ...(this.callbacks(t) && this.callbackReach(t, from) ? (['callback'] as const) : [])]);
    for (const type of types) if (!allowed.has(type)) throw new ProblemError('FORBIDDEN', `you may not reassign ${type} records of this person`, { type });
    for (const type of types) await this.assertReceiver(tx, t, to[type] ?? '', [type]);
    const batch = randomUUID();
    const moved: Record<string, number> = {};
    const ids: Record<string, string[]> = {};
    for (const type of types) {
      const receiver = to[type] ?? '';
      if (type === 'callback') {
        const r = await tx.execute(sql`UPDATE callbacks SET owner_user_id = ${receiver}, version = version + 1 WHERE owner_user_id = ${from} AND status = 'pending'`);
        moved.callback = r.rowCount ?? 0;
        continue;
      }
      const k = KINDS.find((x) => x.type === type);
      if (!k) continue;
      const found = (await tx.execute<{ id: string }>(sql`
        SELECT t.id FROM ${k.shape.from} WHERE ${await this.movable(tx, t, k, from)} ${openOnly ? sql`AND ${k.open}` : sql``}
        ORDER BY t.id LIMIT ${REASSIGN_MAX + 1} FOR UPDATE OF t`)).rows.map((r) => r.id);
      if (found.length > REASSIGN_MAX) throw new ProblemError('REASSIGN_LIMIT', `more than ${REASSIGN_MAX} ${type} records; move open ones first or split the work`, { type, max: REASSIGN_MAX });
      if (found.length === 0) {
        moved[type] = 0;
        continue;
      }
      const list = uuidArray(found);
      if (k.type === 'task') {
        await tx.execute(sql`UPDATE tasks SET
            owner_id = CASE WHEN owner_type = 'user' AND owner_user_id = ${from} THEN ${receiver}::uuid ELSE owner_id END,
            owner_user_id = CASE WHEN owner_type = 'user' AND owner_user_id = ${from} THEN ${receiver}::uuid ELSE owner_user_id END,
            assignee_user_id = CASE WHEN assignee_user_id = ${from} THEN ${receiver}::uuid ELSE assignee_user_id END,
            updated_by = ${t.principal.userId}, version = version + 1
          WHERE id = ANY(${list})`);
      } else {
        await tx.execute(sql`UPDATE ${sql.identifier(k.table)} SET owner_user_id = ${receiver}, updated_by = ${t.principal.userId}, version = version + 1 WHERE id = ANY(${list})`);
      }
      await this.timeline(tx, t, k.type, found, receiver, batch);
      if (receiver !== t.principal.userId) {
        await notify(tx, t, { users: [receiver], kind: 'assigned', sourceType: 'reassignment', sourceId: randomUUID(), recordType: k.type, recordId: found[0] ?? '' });
      }
      moved[type] = found.length;
      ids[type] = found.slice(0, 500);
    }
    await audit(tx, t.tenant.id, { action, actorId: t.principal.userId, targetType: 'user', targetId: from, ip, details: { batch, to, openOnly, moved, ids } });
    return moved;
  }

  /** The `assigned` timeline entry and domain event of every moved record (set-based, one correlation id). */
  private async timeline(tx: Db, t: TenantRequestContext, type: string, ids: readonly string[], receiver: string, batch: string): Promise<void> {
    const seg = sql`COALESCE(r.segment, CASE WHEN cardinality(r.segments) = 1 THEN r.segments[1] END)`;
    const where = sql`r.record_type = ${type} AND r.record_id = ANY(${uuidArray(ids)})`;
    await tx.execute(sql`
      INSERT INTO activity_events (tenant_id, record_type, record_id, segment, kind, actor_id, data)
      SELECT ${t.tenant.id}, r.record_type, r.record_id, ${seg}, 'assigned', ${t.principal.userId}, ${JSON.stringify({ ownerUserId: receiver, batch })}::jsonb
      FROM record_registry r WHERE ${where}`);
    await tx.execute(sql`
      INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, segment, actor, payload, correlation_id)
      SELECT ${t.tenant.id}, ${`${type}.assigned`}, r.record_type, r.record_id, ${seg}, ${JSON.stringify({ type: 'user', id: t.principal.userId })}::jsonb, '{}'::jsonb, ${batch}::uuid
      FROM record_registry r WHERE ${where}`);
  }

  // ------------------------------------------------------------------ hand-over
  async handover(t: TenantRequestContext, body: z.output<typeof HandoverRequest>, ip: string): Promise<z.output<typeof HandoverView>> {
    this.assertAnyRight(t);
    if (body.userId === t.principal.userId) throw new ProblemError('VALIDATION_FAILED', 'you cannot hand over your own work', { field: 'userId' });
    if (body.suspend) authorize(t, 'users.manage');
    if (body.removeMemberships) authorize(t, 'teams.members.manage');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const p = await this.source(tx, t, body.userId);
      const types = [...this.kinds(t).map((k) => k.type), ...(this.callbacks(t) && this.callbackReach(t, body.userId) ? (['callback'] as const) : [])];
      const to = Object.fromEntries(types.map((x) => [x, body.to[x] ?? body.to.default])) as Partial<Record<ReassignType, string>>;
      const moved = await this.moveAll(tx, t, body.userId, to, types, body.openOnly, ip, 'records.handed_over');
      // Shared views and reports keep working for everyone: the default receiver owns them now. Personal ones stay.
      const [views] = (await tx.execute<{ n: number }>(sql`SELECT app.handover_views(${body.userId}, ${body.to.default}) AS n`)).rows;
      const reports = await tx.execute<{ id: string }>(sql`UPDATE saved_reports SET owner_user_id = ${body.to.default}, version = version + 1 WHERE owner_user_id = ${body.userId} AND visibility = 'shared' RETURNING id`);
      if (reports.rows.length) await tx.execute(sql`UPDATE report_schedules SET created_by = ${body.to.default} WHERE report_id = ANY(${uuidArray(reports.rows.map((r) => r.id))})`);
      const [pending] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM approval_requests WHERE requested_by = ${body.userId} AND state = 'pending'`)).rows;
      if (body.removeMemberships) await this.leaveTeams(tx, t, body.userId);
      let suspended = false;
      if (body.suspend) suspended = await this.suspend(tx, body.userId);
      const [h] = (await tx.execute<{ id: string; created_at: string }>(sql`
        INSERT INTO user_handovers (tenant_id, user_id, by_user_id, plan, moved, shared_views, shared_reports, pending_requests, removed_memberships, suspended)
        VALUES (${t.tenant.id}, ${body.userId}, ${t.principal.userId}, ${JSON.stringify(body.to)}::jsonb, ${JSON.stringify(moved)}::jsonb, ${views?.n ?? 0}, ${reports.rows.length},
          ${pending?.n ?? 0}, ${body.removeMemberships}, ${suspended}) RETURNING id, created_at`)).rows;
      await audit(tx, t.tenant.id, { action: 'user.handover', actorId: t.principal.userId, targetType: 'user', targetId: body.userId, ip,
        details: { handoverId: h?.id ?? null, to: body.to, moved, sharedViews: views?.n ?? 0, sharedReports: reports.rows.length, removedMemberships: body.removeMemberships, suspended } });
      const [me] = (await tx.execute<{ display_name: string }>(sql`SELECT display_name FROM users WHERE id = ${t.principal.userId}`)).rows;
      return {
        id: h?.id ?? '', user: { id: p.id, displayName: p.displayName }, by: { id: t.principal.userId, displayName: me?.display_name ?? '' }, moved,
        shared: { views: views?.n ?? 0, reports: reports.rows.length }, pendingRequests: pending?.n ?? 0, removedMemberships: body.removeMemberships, suspended,
        createdAt: new Date(h?.created_at ?? Date.now()).toISOString(),
      };
    });
  }

  /** Out of the teams (an Admin: every team and queue; a Manager: the teams they manage). */
  private async leaveTeams(tx: Db, t: TenantRequestContext, userId: string): Promise<void> {
    const all = permissionScope(t.authz, 'teams.members.manage').kind === 'all';
    if (all) {
      await tx.execute(sql`DELETE FROM team_members WHERE user_id = ${userId}`);
      await tx.execute(sql`DELETE FROM queue_members WHERE user_id = ${userId}`);
    } else if (t.access.managedTeamIds.length) {
      await tx.execute(sql`DELETE FROM team_members WHERE user_id = ${userId} AND team_id = ANY(${uuidArray(t.access.managedTeamIds)})`);
    }
    await tx.execute(sql`UPDATE memberships SET authz_version = authz_version + 1 WHERE user_id = ${userId}`);
  }

  /** Suspends the membership; never the last active Admin. */
  private async suspend(tx: Db, userId: string): Promise<boolean> {
    const [m] = (await tx.execute<{ admin: boolean; others: number }>(sql`
      SELECT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ${userId} AND r.key = 'admin') AS admin,
        (SELECT count(*)::int FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN memberships mm ON mm.user_id = ur.user_id AND mm.status = 'active'
          WHERE r.key = 'admin' AND ur.user_id <> ${userId}) AS others`)).rows;
    if (m?.admin && m.others === 0) throw new ProblemError('CONFLICT', 'the workspace needs another Admin first');
    const [r] = (await tx.execute<{ ok: boolean }>(sql`SELECT app.suspend_member(${userId}) AS ok`)).rows;
    return r?.ok === true;
  }

  async listHandovers(t: TenantRequestContext, userId: string | undefined): Promise<{ data: z.output<typeof HandoverView>[] }> {
    this.assertAnyRight(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<{ id: string; user_id: string; user_name: string; by_user_id: string; by_name: string; moved: Record<string, number>; shared_views: number; shared_reports: number;
        pending_requests: number; removed_memberships: boolean; suspended: boolean; created_at: string }>(sql`
        SELECT h.id, h.user_id, u.display_name AS user_name, h.by_user_id, b.display_name AS by_name, h.moved, h.shared_views, h.shared_reports, h.pending_requests,
          h.removed_memberships, h.suspended, h.created_at
        FROM user_handovers h JOIN users u ON u.id = h.user_id JOIN users b ON b.id = h.by_user_id
        WHERE ${userId ? sql`h.user_id = ${userId}` : sql`TRUE`} ORDER BY h.created_at DESC LIMIT 100`)).rows;
      return {
        data: rows.filter((r) => this.reaches(t, r.user_id)).map((r) => ({
          id: r.id, user: { id: r.user_id, displayName: r.user_name }, by: { id: r.by_user_id, displayName: r.by_name }, moved: r.moved,
          shared: { views: r.shared_views, reports: r.shared_reports }, pendingRequests: r.pending_requests, removedMemberships: r.removed_memberships, suspended: r.suspended,
          createdAt: new Date(r.created_at).toISOString(),
        })),
      };
    });
  }
}
