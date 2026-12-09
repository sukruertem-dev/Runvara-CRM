import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { KeyRing } from '@flexa/security';
import { restoreFailures, verifyRestore, type RestoreReport } from '../src/index';
import { startTestDatabase, superQuery, type TestDatabase } from '../src/testing';

// P13c (docs/p13-plan.md §19): a backup taken the way infra/backup/pg-backup.sh takes it (pg_dump, custom format)
// restores into a new database that holds the same rows, keeps every tenant table under forced row-level security,
// shows the application nothing without a tenant, and whose tenant keys open with the same master key.

let tdb: TestDatabase;
let restoredUrl = '';
const MASTER = randomBytes(32).toString('base64');
const tenants = [randomUUID(), randomUUID()];

async function exec(cmd: string[]): Promise<void> {
  const r = await tdb.container.exec(cmd);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')}: ${r.output}`);
}

beforeAll(async () => {
  tdb = await startTestDatabase();
  const q = (text: string, values: unknown[] = []) => superQuery(tdb.superUrl, text, values);
  const ring = new KeyRing(MASTER);
  for (const [i, id] of tenants.entries()) {
    const user = randomUUID();
    await q(`INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)`, [id, `yedek-${String(i)}-x`, `Yedek ${String(i)}`]);
    await q(`INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)`, [user, `yedek${String(i)}@example.test`, `Kişi ${String(i)}`]);
    await q(`INSERT INTO memberships (tenant_id, user_id) VALUES ($1, $2)`, [id, user]);
    await q(`INSERT INTO tenant_keys (tenant_id, version, wrapped_dek) VALUES ($1, 1, $2)`, [id, ring.wrapTenantKey(id, randomBytes(32))]);
    await q(`INSERT INTO audit_log (tenant_id, action, actor_type, actor_id) VALUES ($1, 'test.seed', 'system', NULL)`, [id]);
    await q(`INSERT INTO tenant_settings (tenant_id, scope_type, scope_id, key, version, value, schema_version) VALUES ($1, 'tenant', $1, 'ui', 1, '{"theme":"dark"}', 1)`, [id]);
  }
  // The backup, as the nightly script takes it, and its restore into a new database owned by the owner role.
  await exec(['pg_dump', '-U', 'postgres', '-d', 'flexa', '--format=custom', '--create', '-f', '/tmp/flexa.dump']);
  await exec(['createdb', '-U', 'postgres', '-O', 'flexa_owner', 'flexa_restored']);
  await exec(['pg_restore', '-U', 'postgres', '-d', 'flexa_restored', '--exit-on-error', '/tmp/flexa.dump']);
  const u = new URL(tdb.superUrl);
  u.pathname = '/flexa_restored';
  restoredUrl = u.toString();
});
afterAll(async () => {
  await tdb.stop();
});

describe('backup and restore', () => {
  let source: RestoreReport;
  let restored: RestoreReport;
  beforeAll(async () => {
    source = await verifyRestore(tdb.superUrl, { masterKey: MASTER });
    restored = await verifyRestore(restoredUrl, { masterKey: MASTER });
  });

  it('the restored database has the same migrations and rows', () => {
    expect(restored.pendingMigrations).toEqual([]);
    expect(restored.lastMigration).toBe(source.lastMigration);
    expect(restored.rowCounts).toEqual(source.rowCounts);
    expect(restored.rowCounts.tenant_keys).toBe(2);
  });

  it('every tenant table keeps forced row-level security; the application sees nothing without a tenant', () => {
    expect(restored.unprotectedTables).toEqual([]);
    expect(restored.visibleWithoutTenant).toEqual([]);
    expect(restoreFailures(restored)).toEqual([]);
  });

  it('the tenant keys open with the same master key, and not with another', async () => {
    expect(restored.tenantKeys).toEqual({ checked: 2, failed: [] });
    const other = await verifyRestore(restoredUrl, { masterKey: randomBytes(32).toString('base64') });
    expect([...other.tenantKeys.failed].sort()).toEqual([...tenants].sort());
    expect(restoreFailures(other)).toHaveLength(2);
  });

  it('the drill notices a table whose protection did not come back', async () => {
    await superQuery(restoredUrl, 'ALTER TABLE audit_log NO FORCE ROW LEVEL SECURITY');
    await superQuery(restoredUrl, 'ALTER TABLE tenant_settings DISABLE ROW LEVEL SECURITY');
    const broken = await verifyRestore(restoredUrl, { masterKey: MASTER });
    expect(broken.unprotectedTables).toEqual(['audit_log', 'tenant_settings']);
    expect(broken.visibleWithoutTenant).toEqual(['tenant_settings']);
  });
});
