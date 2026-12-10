import { loadEnv, migrateEnvSchema, rotateKeyEnvSchema, tenantKeyEnvSchema } from '@flexa/config';
import { migrate, migrationStatus } from './migrate';
import { copyTenant, setOperator } from './ops';
import { rotateMasterKey } from './rotate-key';
import { rotateTenantKeys } from './rotate-tenant-key';
import { restoreFailures, verifyRestore } from './verify-restore';

// node dist/cli.js                              apply migrations (DATABASE_OWNER_URL)
// node dist/cli.js migrate-status               list applied, pending and modified migrations; exit 1 if any is
//                                               modified (DATABASE_OWNER_URL; docs/ops/runbook.md)
// node dist/cli.js operator grant|revoke <email> mark an account as platform operator (DATABASE_OWNER_URL)
// node dist/cli.js rotate-master-key            rewrap tenant keys and MFA secrets under FLEXA_MASTER_KEY, from
//                                               FLEXA_MASTER_KEY_PREVIOUS (DATABASE_OWNER_URL; docs/security/key-rotation.md)
// node dist/cli.js verify-restore               check a database restored from a backup (VERIFY_DATABASE_URL, a
//                                               superuser connection; FLEXA_MASTER_KEY to check the tenant keys;
//                                               infra/backup/restore-check.sh)
// node dist/cli.js rotate-tenant-key <tenant id>|--all  new tenant key version; secrets move to it, older versions
//                                               are retired (DATABASE_OWNER_URL, FLEXA_MASTER_KEY; docs/security/key-rotation.md)
// node dist/cli.js restore-tenant <tenant id>    copy one tenant from RESTORE_SOURCE_URL to RESTORE_TARGET_URL
//                                               (both superuser connections; docs/ops/tenant-restore.md)

function postgresUrl(name: string): string {
  const v = process.env[name];
  if (!v || !/^postgres(ql)?:\/\//.test(v)) throw new Error(`${name} must be a postgres:// URL`);
  return v;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined) {
    const env = loadEnv(migrateEnvSchema);
    const result = await migrate(env.DATABASE_OWNER_URL);
    process.stdout.write(`migrations: ${String(result.applied.length)} applied (${result.applied.join(', ') || '-'}), ${String(result.skipped.length)} already applied\n`);
    return;
  }
  if (command === 'migrate-status') {
    const env = loadEnv(migrateEnvSchema);
    const s = await migrationStatus(env.DATABASE_OWNER_URL);
    process.stdout.write(`applied: ${String(s.applied.length)} (last ${s.applied.at(-1) ?? '-'})\npending: ${s.pending.join(', ') || '-'}\nmodified: ${s.modified.join(', ') || '-'}\n`);
    if (s.modified.length) process.exitCode = 1;
    return;
  }
  if (command === 'operator') {
    const [action, email] = args;
    if ((action !== 'grant' && action !== 'revoke') || !email) throw new Error('usage: operator grant|revoke <email>');
    const env = loadEnv(migrateEnvSchema);
    process.stdout.write(`operator ${email}: ${await setOperator(env.DATABASE_OWNER_URL, email, action === 'grant')}\n`);
    return;
  }
  if (command === 'rotate-master-key') {
    const env = loadEnv(rotateKeyEnvSchema);
    const r = await rotateMasterKey(env.DATABASE_OWNER_URL, env.FLEXA_MASTER_KEY, env.FLEXA_MASTER_KEY_PREVIOUS);
    process.stdout.write(`master key rotated: ${String(r.tenantKeys)} tenant keys and ${String(r.mfaSecrets)} MFA secrets rewrapped, ${String(r.alreadyCurrent)} already current
`);
    return;
  }
  if (command === 'rotate-tenant-key') {
    const [target] = args;
    if (!target || (target !== '--all' && !UUID.test(target))) throw new Error('usage: rotate-tenant-key <tenant id>|--all');
    const env = loadEnv(tenantKeyEnvSchema);
    const done = await rotateTenantKeys(env.DATABASE_OWNER_URL, env.FLEXA_MASTER_KEY, env.FLEXA_MASTER_KEY_PREVIOUS || null, target === '--all' ? null : target);
    for (const r of done) process.stdout.write(`tenant ${r.tenantId}: key version ${String(r.version)}, ${String(r.secrets)} secrets moved, ${String(r.retired)} versions retired
`);
    return;
  }
  if (command === 'verify-restore') {
    const r = await verifyRestore(postgresUrl('VERIFY_DATABASE_URL'), { masterKey: process.env.FLEXA_MASTER_KEY || undefined, previousMasterKey: process.env.FLEXA_MASTER_KEY_PREVIOUS || undefined });
    const rows = Object.values(r.rowCounts).reduce((a, b) => a + b, 0);
    process.stdout.write(`migrations: ${String(r.migrations)} (last ${r.lastMigration ?? '-'}); to apply after the restore: ${r.pendingMigrations.join(', ') || '-'}\n`);
    process.stdout.write(`tables: ${String(Object.keys(r.rowCounts).length)}, rows: ${String(rows)}; tenant keys checked: ${r.tenantKeys.checked ? String(r.tenantKeys.checked) : 'no (FLEXA_MASTER_KEY not set)'}\n`);
    const failures = restoreFailures(r);
    for (const f of failures) process.stdout.write(`FAIL ${f}\n`);
    process.stdout.write(failures.length ? 'restore check failed\n' : 'restore check passed\n');
    if (failures.length) process.exitCode = 1;
    return;
  }
  if (command === 'restore-tenant') {
    const [tenantId] = args;
    if (!tenantId || !UUID.test(tenantId)) throw new Error('usage: restore-tenant <tenant id>');
    const counts = await copyTenant(postgresUrl('RESTORE_SOURCE_URL'), postgresUrl('RESTORE_TARGET_URL'), tenantId);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    process.stdout.write(`tenant ${tenantId} restored: ${String(total)} rows in ${String(Object.keys(counts).length)} tables\n`);
    return;
  }
  throw new Error(`unknown command ${command}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
