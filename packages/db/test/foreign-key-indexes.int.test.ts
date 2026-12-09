import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDatabase, superQuery, type TestDatabase } from '../src/testing';

// P13b (docs/p13-plan.md §11): every foreign key's columns lead some index on the referencing table. Without one, a
// delete or merge of the referenced row scans the whole referencing table, and joins along the key cannot use an
// index. A partial index counts (lists and joins read live rows), and so does one led by the key without its
// tenant_id (row-level security already narrows to the tenant). Keys that need none are named by the rules below.

/** Columns that point at a person. People are never deleted: leaving suspends the membership and erasure
 *  anonymises the user in place, so these keys are never checked on a delete. Lists by person have their own indexes. */
const PERSON = new Set([
  'created_by', 'updated_by', 'author_id', 'owner_user_id', 'user_id', 'requester_id', 'requested_by', 'invited_by', 'accepted_by',
  'run_as', 'fallback_user_id', 'delegate_id', 'delegator_id', 'mentioned_user', 'by_user_id', 'operator_user_id', 'enabled_by',
]);

/** Configuration: rows per tenant are bounded by its setup (tens to hundreds), so a scan costs less than an index. */
const CONFIGURATION = new Set([
  'access_requests', 'agent_extensions', 'ai_report_definitions', 'api_keys', 'assignment_policies', 'automation_rules', 'campaigns',
  'coupons', 'data_service_clients', 'delegations', 'dialer_campaigns', 'dialer_lists', 'forecast_adjustments', 'invitations', 'memberships',
  'pipeline_stages', 'pipelines', 'platform_flags', 'products', 'qa_forms', 'queue_members', 'report_schedules', 'roles', 'sales_targets',
  'sharing_rules', 'sla_policies', 'statuses', 'support_access_grants', 'teams', 'telephony_numbers', 'telephony_queues', 'tenant_modules',
  'tenant_settings_head', 'tenant_sso_providers', 'user_handovers', 'user_roles', 'workflow_transitions',
]);

function exempt(table: string, cols: string[]): string | null {
  const rest = cols.filter((c) => c !== 'tenant_id');
  if (!rest.length) return 'the tenant alone: deleting a tenant removes its rows table by table first';
  if (CONFIGURATION.has(table)) return 'configuration';
  if (rest.every((c) => PERSON.has(c))) return 'a person';
  return null;
}

let tdb: TestDatabase;
beforeAll(async () => {
  tdb = await startTestDatabase();
}, 180_000);
afterAll(async () => {
  await tdb.stop();
});

describe('foreign key indexes', () => {
  it('every foreign key of a growing table is backed by an index', async () => {
    const rows = await superQuery<{ tbl: string; cols: string[]; covered: boolean }>(tdb.superUrl, `
      WITH fk AS (
        SELECT c.conrelid, c.conkey,
          ARRAY(SELECT k.n FROM unnest(c.conkey) k(n) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n WHERE a.attname <> 'tenant_id') AS rest
        FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE c.contype = 'f' AND n.nspname = 'public'
      )
      SELECT fk.conrelid::regclass::text AS tbl,
        ARRAY(SELECT a.attname::text FROM unnest(fk.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = fk.conrelid AND a.attnum = k.n ORDER BY k.o) AS cols,
        EXISTS (
          SELECT 1 FROM pg_index i, LATERAL (SELECT fk.conkey AS key UNION ALL SELECT fk.rest WHERE cardinality(fk.rest) > 0) w
          WHERE i.indrelid = fk.conrelid
            AND (SELECT array_agg(x ORDER BY x) FROM unnest((i.indkey::int2[])[0:cardinality(w.key) - 1]) x)
              = (SELECT array_agg(x ORDER BY x) FROM unnest(w.key) x)
        ) AS covered
      FROM fk
      ORDER BY 1, 2`);
    expect(rows.length).toBeGreaterThan(50);
    const missing = [...new Set(rows.filter((r) => !r.covered && !exempt(r.tbl, r.cols)).map((r) => `${r.tbl}(${r.cols.join(', ')})`))];
    expect(missing, `foreign keys without an index:\n${missing.join('\n')}`).toEqual([]);
  });

  it('the rules name only tables that exist', async () => {
    const tables = new Set((await superQuery<{ t: string }>(tdb.superUrl, `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.t));
    expect([...CONFIGURATION].filter((t) => !tables.has(t))).toEqual([]);
  });
});
