import { sql, type Db, type SQL } from '@flexa/db';
import { recordPredicate } from '../../common/record-access';
import type { TenantRequestContext } from '../../common/request-context';
import { CRM, type CrmType } from '../crm/crm-objects';
import { TASK_SHAPE, taskReadPredicate } from '../tasks/tasks.service';

// What the caller may open right now, as SQL over a (type, id) pair: a task or CRM record through its read predicate
// (tenant, segment, record scope). The AI collectors draw only on these, and a stored report checks its sources again
// with it when it is opened (AIR-11).

export async function readableRecord(tx: Db, t: TenantRequestContext, type: SQL, id: SQL): Promise<SQL> {
  const branches = [sql`WHEN ${type} = 'task' THEN EXISTS (SELECT 1 FROM ${TASK_SHAPE.from} WHERE t.id = ${id} AND t.deleted_at IS NULL AND ${await taskReadPredicate(tx, t)})`];
  for (const k of Object.keys(CRM) as CrmType[]) {
    const def = CRM[k];
    branches.push(sql`WHEN ${type} = ${k} THEN EXISTS (SELECT 1 FROM ${def.from} WHERE t.id = ${id} AND t.deleted_at IS NULL AND ${await recordPredicate(tx, t, def.shape, 'read')})`);
  }
  return sql`(CASE ${sql.join(branches, sql` `)} ELSE false END)`;
}

/** A note the caller may read now: not deleted, on a record they may open, and private only when they wrote it. */
export async function readableNote(tx: Db, t: TenantRequestContext, alias: SQL): Promise<SQL> {
  const parent = await readableRecord(tx, t, sql`${alias}.related_type`, sql`${alias}.related_id`);
  return sql`(${alias}.deleted_at IS NULL AND (${alias}.visibility = 'standard' OR ${alias}.author_id = ${t.principal.userId}) AND ${parent})`;
}
