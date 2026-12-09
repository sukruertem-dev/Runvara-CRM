import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';

export const MIGRATIONS_DIR = resolve(__dirname, '..', 'migrations');

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const LOCK_KEY = 7_311_420_001; // advisory lock: one migrator at a time

/** The statements of a `-- no-transaction` file, run one by one: PostgreSQL runs a multi-statement query in one
 *  implicit transaction, where CREATE INDEX CONCURRENTLY is refused. Such a file holds plain statements only. */
export function splitStatements(file: string, body: string): string[] {
  if (body.includes('$$')) throw new Error(`Migration ${file}: a no-transaction file cannot hold function bodies ($$)`);
  return body
    .split(/;[ \t]*(?:\n|$)/)
    .map((s) => s.split('\n').filter((line) => !/^\s*--/.test(line)).join('\n').trim())
    .filter((s) => s.length > 0);
}

/** Indexes a failed concurrent build left behind: they are maintained on every write but never used. */
async function invalidIndexes(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(`SELECT i.indexrelid::regclass::text AS name FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT i.indisvalid AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`);
  return rows.map((r) => r.name);
}

export interface MigrationStatus {
  applied: string[];
  pending: string[];
  /** Applied files whose text changed since: the next run refuses to start. */
  modified: string[];
}

interface MigrationFile { file: string; version: string; body: string; checksum: string; accepted: Set<string> }

function migrationFiles(dir: string): MigrationFile[] {
  return readdirSync(dir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort().map((file) => {
    // Line endings depend on the checkout (Windows with autocrlf gives CRLF, CI gives LF): the checksum is
    // taken over LF text. Rows written before this rule hold the hash of the raw file as it was then.
    const raw = readFileSync(join(dir, file), 'utf8');
    const body = raw.replace(/\r\n/g, '\n');
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    const checksum = sha(body);
    return { file, version: file.replace(/\.sql$/, ''), body, checksum, accepted: new Set([checksum, sha(raw), sha(body.replace(/\n/g, '\r\n'))]) };
  });
}

/** What a run would do, without doing it (runbook: before an update, and after a failed one). */
export async function migrationStatus(ownerUrl: string, dir: string = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const client = new pg.Client({ connectionString: ownerUrl, application_name: 'flexa-migrate-status' });
  await client.connect();
  try {
    const exists = (await client.query<{ t: string | null }>(`SELECT to_regclass('schema_migrations')::text AS t`)).rows[0]?.t;
    const rows = exists ? (await client.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations')).rows : [];
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    const out: MigrationStatus = { applied: [], pending: [], modified: [] };
    for (const m of migrationFiles(dir)) {
      const known = applied.get(m.version);
      if (known === undefined) out.pending.push(m.version);
      else if (m.accepted.has(known)) out.applied.push(m.version);
      else out.modified.push(m.version);
    }
    return out;
  } finally {
    await client.end();
  }
}

/** Applies pending SQL migrations as the owner role. Each file runs in its own transaction
 *  unless its first line is `-- no-transaction` (then statement by statement, for CREATE INDEX CONCURRENTLY, and
 *  refused if it leaves an invalid index). Modified, already-applied files abort the run. */
export async function migrate(ownerUrl: string, dir: string = MIGRATIONS_DIR): Promise<MigrationResult> {
  const client = new pg.Client({ connectionString: ownerUrl, application_name: 'flexa-migrate' });
  await client.connect();
  const result: MigrationResult = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    await client.query('ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY');
    await client.query('ALTER TABLE schema_migrations FORCE ROW LEVEL SECURITY');
    const { rows } = await client.query<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));

    for (const { file, version, body, checksum, accepted } of migrationFiles(dir)) {
      const known = applied.get(version);
      if (known !== undefined) {
        if (!accepted.has(known)) throw new Error(`Migration ${file} was modified after being applied (checksum mismatch)`);
        result.skipped.push(version);
        continue;
      }
      const transactional = !body.startsWith('-- no-transaction');
      try {
        if (transactional) {
          await client.query('BEGIN');
          await client.query(body);
        } else {
          // Each statement on its own; a file run again after a failure must therefore be idempotent (IF NOT EXISTS).
          for (const statement of splitStatements(file, body)) await client.query(statement);
          const invalid = await invalidIndexes(client);
          if (invalid.length) throw new Error(`invalid indexes left by a failed concurrent build: ${invalid.join(', ')}; drop them (DROP INDEX CONCURRENTLY) and run again`);
        }
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [version, checksum]);
        if (transactional) await client.query('COMMIT');
      } catch (err) {
        if (transactional) await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
      result.applied.push(version);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
  return result;
}

/** Reads packages/db/sql/roles.sql and substitutes psql-style variables (:'x' literal, :"x" identifier). */
export function rolesSql(vars: { owner_password: string; app_password: string; relay_password: string; db_name: string }): string {
  const text = readFileSync(resolve(__dirname, '..', 'sql', 'roles.sql'), 'utf8');
  return text
    .replace(/:'([a-z_]+)'/g, (_, k: keyof typeof vars) => pg.escapeLiteral(vars[k]))
    .replace(/:"([a-z_]+)"/g, (_, k: keyof typeof vars) => pg.escapeIdentifier(vars[k]));
}
