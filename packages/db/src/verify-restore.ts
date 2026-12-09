import { KeyRing } from '@flexa/security';
import { readdirSync } from 'node:fs';
import pg from 'pg';
import { MIGRATIONS_DIR } from './migrate';
import { GLOBAL_TABLES } from './schema';

// Restore drill (P13c, docs/ops/runbook.md): checks a database restored from a backup before anyone relies on it.
// Connects as a superuser (it must be able to act as the application role). Reads only.

export interface RestoreReport {
  /** Applied migrations, and the newest. */
  migrations: number;
  lastMigration: string | null;
  /** Migration files of this release the backup does not have yet: `migrate` applies them after a restore. */
  pendingMigrations: string[];
  /** Tenant tables whose row-level security is not enabled and forced: must be empty. */
  unprotectedTables: string[];
  /** Tables the application role reads rows from with no tenant context: must be empty. */
  visibleWithoutTenant: string[];
  /** Tenant keys checked against the master key, and those it does not open (wrong key: the backup is unusable). */
  tenantKeys: { checked: number; failed: string[] };
  rowCounts: Record<string, number>;
}

export function restoreFailures(r: RestoreReport): string[] {
  return [
    ...r.unprotectedTables.map((t) => `row-level security is not forced on ${t}`),
    ...r.visibleWithoutTenant.map((t) => `the application role reads ${t} without a tenant`),
    ...r.tenantKeys.failed.map((t) => `the master key does not open the key of tenant ${t}`),
  ];
}

export async function verifyRestore(superUrl: string, opts: { masterKey?: string | undefined; previousMasterKey?: string | undefined; dir?: string } = {}): Promise<RestoreReport> {
  const c = new pg.Client({ connectionString: superUrl, application_name: 'flexa-verify-restore' });
  await c.connect();
  try {
    const applied = (await c.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version);
    const files = readdirSync(opts.dir ?? MIGRATIONS_DIR).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).map((f) => f.replace(/\.sql$/, '')).sort();
    const done = new Set(applied);

    const tables = (await c.query<{ name: string; tenant: boolean; rls: boolean; forced: boolean }>(`
      SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
             EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS tenant
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`)).rows;
    const global = new Set<string>(GLOBAL_TABLES);
    const tenantTables = tables.filter((t) => t.tenant && !global.has(t.name));

    const rowCounts: Record<string, number> = {};
    for (const t of tables) {
      rowCounts[t.name] = Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ${pg.escapeIdentifier(t.name)}`)).rows[0]?.n ?? 0);
    }

    // As the application, with no tenant in the session: row-level security must hide every row.
    const visibleWithoutTenant: string[] = [];
    await c.query('BEGIN READ ONLY');
    try {
      await c.query('SET LOCAL ROLE flexa_app');
      for (const t of tenantTables) {
        if ((rowCounts[t.name] ?? 0) === 0) continue;
        await c.query('SAVEPOINT probe');
        try {
          const seen = (await c.query<{ any: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${pg.escapeIdentifier(t.name)}) AS any`)).rows[0]?.any === true;
          if (seen) visibleWithoutTenant.push(t.name);
          await c.query('RELEASE SAVEPOINT probe');
        } catch {
          // No privilege on the table at all: nothing visible either.
          await c.query('ROLLBACK TO SAVEPOINT probe');
        }
      }
    } finally {
      await c.query('ROLLBACK');
    }

    const failed: string[] = [];
    let checked = 0;
    if (opts.masterKey) {
      const ring = new KeyRing(opts.masterKey, opts.previousMasterKey ?? null);
      for (const k of (await c.query<{ tenant_id: string; wrapped_dek: Buffer }>('SELECT tenant_id::text, wrapped_dek FROM tenant_keys ORDER BY tenant_id, version')).rows) {
        checked += 1;
        try {
          ring.unwrapTenantKey(k.tenant_id, k.wrapped_dek);
        } catch {
          if (!failed.includes(k.tenant_id)) failed.push(k.tenant_id);
        }
      }
    }

    return {
      migrations: applied.length,
      lastMigration: applied.at(-1) ?? null,
      pendingMigrations: files.filter((f) => !done.has(f)),
      unprotectedTables: tenantTables.filter((t) => !t.rls || !t.forced).map((t) => t.name),
      visibleWithoutTenant,
      tenantKeys: { checked, failed },
      rowCounts,
    };
  } finally {
    await c.end();
  }
}
