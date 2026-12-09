import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, migrationStatus, splitStatements } from '../src/index';
import { startTestDatabase, superQuery, type TestDatabase } from '../src/testing';

// P13c (docs/p13-plan.md §18): a `-- no-transaction` migration runs statement by statement, so an index on a large
// table can be built without locking writes (CREATE INDEX CONCURRENTLY); a build that fails leaves an invalid index,
// which stops the run instead of being recorded as applied; migrate-status reports what a run would do.

let tdb: TestDatabase;
let url = '';
let dir = '';

beforeAll(async () => {
  tdb = await startTestDatabase();
  await superQuery(tdb.superUrl, 'CREATE DATABASE migrate_scratch');
  const u = new URL(tdb.superUrl);
  u.pathname = '/migrate_scratch';
  url = u.toString();
  dir = mkdtempSync(join(tmpdir(), 'flexa-migrate-'));
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await tdb.stop();
});

const q = (text: string) => superQuery<Record<string, unknown>>(url, text);
const write = (name: string, text: string) => { writeFileSync(join(dir, name), text); };

describe('online migrations', () => {
  it('a no-transaction file builds an index concurrently; a failed build stops the run until the index is dropped', async () => {
    write('0001_items.sql', `CREATE TABLE items (id int PRIMARY KEY, code text NOT NULL);
INSERT INTO items SELECT g, 'k' || (g % 3) FROM generate_series(1, 30) g;
`);
    write('0002_items_code.sql', `-- no-transaction
-- A large table: built without blocking writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_code ON items (code);
`);
    expect(await migrationStatus(url, dir)).toEqual({ applied: [], pending: ['0001_items', '0002_items_code'], modified: [] });
    expect((await migrate(url, dir)).applied).toEqual(['0001_items', '0002_items_code']);
    expect(await q(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'items_code'::regclass`)).toEqual([{ valid: true }]);

    // The codes are not unique: the concurrent build fails and leaves an invalid index behind.
    write('0003_items_code_unique.sql', `-- no-transaction
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS items_code_unique ON items (code);
`);
    await expect(migrate(url, dir)).rejects.toThrow(/could not create unique index/);
    // Run again: IF NOT EXISTS skips the invalid index, and the check refuses to record the file.
    await expect(migrate(url, dir)).rejects.toThrow(/invalid indexes left by a failed concurrent build: items_code_unique/);
    expect((await migrationStatus(url, dir)).pending).toEqual(['0003_items_code_unique']);

    await q(`DROP INDEX CONCURRENTLY items_code_unique`);
    await q(`UPDATE items SET code = 'k' || id`);
    expect((await migrate(url, dir)).applied).toEqual(['0003_items_code_unique']);
    expect(await migrationStatus(url, dir)).toEqual({ applied: ['0001_items', '0002_items_code', '0003_items_code_unique'], pending: [], modified: [] });
  });

  it('an applied file that changed is reported and stops the run', async () => {
    write('0001_items.sql', `CREATE TABLE items (id int PRIMARY KEY, code text NOT NULL, extra int);
`);
    expect((await migrationStatus(url, dir)).modified).toEqual(['0001_items']);
    await expect(migrate(url, dir)).rejects.toThrow(/modified after being applied/);
  });

  it('a no-transaction file holds plain statements only', () => {
    expect(splitStatements('x.sql', `-- no-transaction\nCREATE INDEX CONCURRENTLY a ON t (x);\n\n-- note\nCREATE INDEX CONCURRENTLY b ON t (y);`))
      .toEqual(['CREATE INDEX CONCURRENTLY a ON t (x)', 'CREATE INDEX CONCURRENTLY b ON t (y)']);
    expect(() => splitStatements('x.sql', `-- no-transaction\nCREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;`)).toThrow(/function bodies/);
  });
});
