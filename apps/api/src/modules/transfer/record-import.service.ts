import { Inject, Injectable, Logger } from '@nestjs/common';
import { recordScope } from '@flexa/authz';
import { AccountPatch, ContactPatch, IMPORT_FIELDS, LeadPatch, type ImportStart, type ImportUploadQuery, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { csvLine, BOM, readTable } from '@flexa/tabular';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { randomUUID } from 'node:crypto';
import { audit } from '../../common/audit';
import { buildTenantContext } from '../../common/guards';
import { ProblemError } from '../../common/problem';
import { recordPredicate } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import type { ObjectStorage } from '../../infra/storage';
import { DB, STORAGE } from '../../infra/tokens';
import { CRM } from '../crm/crm-objects';
import { CrmService, phoneCountry } from '../crm/crm.service';
import { buildRow, suggestMapping, type BuiltRow, type ImportType, type Mapping, type RowError } from './import-rows';

// P11a (docs/p11-plan.md §3, AC-F7-3): imports of people, companies and leads from CSV or XLSX. Upload → proposed
// column mapping → dry run (every row validated, nothing written) → run. A job writes the rows in chunks with the
// uploader's own rights through the record API (validation, segments, owners, quota, timeline, events: nothing is
// bypassed). Duplicates (e-mail or phone; domain or name for companies) among the records the uploader can see are
// skipped, updated or created again by choice. Progress is published; a run whose process died is taken up again
// where it stopped (lease, P10c pattern); failed rows are listed with their line and field.

type Row = {
  id: string; tenant_id: string; type: ImportType; file_key: string; file_name: string; file_size: number; format: 'csv' | 'xlsx'; headers: string[]; sample: string[][];
  mapping: Mapping; duplicate_policy: 'skip' | 'update' | 'create'; status: 'uploaded' | 'validating' | 'validated' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  mode: 'dry_run' | 'run'; total: number; processed: number; created: number; updated: number; skipped: number; failed: number;
  dry_run: { total: number; processed: number; created: number; updated: number; skipped: number; failed: number } | null; next_row: number;
  attempts: number; error: string | null; created_by: string; created_at: string; finished_at: string | null;
};
export const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 100_000;
const CHUNK = 500;
const CONCURRENCY = 4;
const MAX_ERRORS = 10_000;
const MAX_ATTEMPTS = 3;
const STALE_SEC = 600;
const PATCH = { contact: ContactPatch, account: AccountPatch, lead: LeadPatch } as const;
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
type Outcome = { kind: 'created' | 'updated' | 'skipped' | 'failed'; errors: RowError[] };
/** Thrown to roll a dry run's write back once the record API accepted it. */
class DryRunRollback extends Error {}

@Injectable()
export class RecordImportService {
  private readonly log = new Logger('import');

  constructor(@Inject(DB) private readonly db: DbHandle, @Inject(STORAGE) private readonly storage: ObjectStorage | null, private readonly crm: CrmService) {}

  private view(r: Row) {
    return {
      id: r.id, type: r.type, fileName: r.file_name, fileSize: r.file_size, format: r.format, headers: r.headers, sample: r.sample, mapping: r.mapping,
      fields: [...IMPORT_FIELDS[r.type]], duplicatePolicy: r.duplicate_policy, status: r.status, mode: r.mode,
      total: r.total, processed: r.processed, created: r.created, updated: r.updated, skipped: r.skipped, failed: r.failed,
      dryRun: r.dry_run, error: r.error, createdAt: iso(r.created_at) ?? '', finishedAt: iso(r.finished_at),
    };
  }

  private canCreate(t: TenantRequestContext, type: ImportType): void {
    if (recordScope(t.authz, 'create', CRM[type].resource).kind === 'none') throw new ProblemError('FORBIDDEN', `you cannot create ${type} records`);
  }

  private async own(tx: Db, t: TenantRequestContext, id: string): Promise<Row> {
    const [r] = (await tx.execute<Row>(sql`SELECT * FROM record_imports WHERE id = ${id} AND created_by = ${t.principal.userId}`)).rows;
    if (!r) throw new ProblemError('NOT_FOUND');
    return r;
  }

  private async file(key: string): Promise<Buffer> {
    if (!this.storage) throw new ProblemError('UPSTREAM_UNAVAILABLE', 'object storage is not configured');
    const parts: Buffer[] = [];
    for await (const chunk of await this.storage.stream(key)) parts.push(Buffer.from(chunk));
    return Buffer.concat(parts);
  }

  async upload(t: TenantRequestContext, q: z.infer<typeof ImportUploadQuery>, body: unknown, ip: string) {
    this.canCreate(t, q.type);
    if (!this.storage) throw new ProblemError('UPSTREAM_UNAVAILABLE', 'object storage is not configured');
    const file = Buffer.isBuffer(body) ? body : typeof body === 'string' ? Buffer.from(body, 'utf8') : null;
    if (!file || file.length === 0) throw new ProblemError('VALIDATION_FAILED', 'send the file as the request body (text/csv or the XLSX type)');
    if (file.length > IMPORT_MAX_BYTES) throw new ProblemError('PAYLOAD_TOO_LARGE', 'up to 20 MB per file');
    let table: ReturnType<typeof readTable>;
    try {
      table = readTable(file);
    } catch (e) {
      throw new ProblemError('VALIDATION_FAILED', `the file cannot be read: ${(e as Error).message}`);
    }
    const [headers = [], ...rows] = table.rows;
    if (headers.length === 0 || rows.length === 0) throw new ProblemError('VALIDATION_FAILED', 'the file needs a header row and at least one data row');
    if (rows.length > IMPORT_MAX_ROWS) throw new ProblemError('VALIDATION_FAILED', `up to ${String(IMPORT_MAX_ROWS)} rows per file`);
    const id = randomUUID();
    const key = `tenants/${t.tenant.id}/imports/${id}`;
    await this.storage.put(key, file, table.format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv', q.name);
    const cleanHeaders = headers.map((h, i) => h.trim() || `#${String(i + 1)}`).slice(0, 200);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [r] = (await tx.execute<Row>(sql`
        INSERT INTO record_imports (id, tenant_id, type, file_key, file_name, file_size, format, headers, sample, mapping, total, created_by)
        VALUES (${id}, ${t.tenant.id}, ${q.type}, ${key}, ${q.name}, ${file.length}, ${table.format},
          ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(cleanHeaders)}::jsonb)), ${JSON.stringify(rows.slice(0, 5).map((r) => r.slice(0, 200)))}::jsonb,
          ${JSON.stringify(suggestMapping(cleanHeaders, q.type))}::jsonb, ${rows.length}, ${t.principal.userId})
        RETURNING *`)).rows;
      if (!r) throw new ProblemError('INTERNAL');
      await audit(tx, t.tenant.id, { action: 'data.import_uploaded', actorId: t.principal.userId, targetType: 'record_import', targetId: id, ip, details: { type: q.type, rows: rows.length, format: table.format } });
      return this.view(r);
    });
  }

  async list(t: TenantRequestContext) {
    return this.db.withTenant(dbCtx(t), async (tx) => ({
      data: (await tx.execute<Row>(sql`SELECT * FROM record_imports WHERE created_by = ${t.principal.userId} ORDER BY created_at DESC LIMIT 50`)).rows.map((r) => this.view(r)),
    }));
  }

  async get(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => this.view(await this.own(tx, t, id)));
  }

  /** A dry run (nothing written) or the run itself, with this mapping and duplicate policy. */
  async start(t: TenantRequestContext, id: string, body: z.infer<typeof ImportStart>, mode: 'dry_run' | 'run', ip: string) {
    const r = await this.db.withTenant(dbCtx(t), async (tx) => {
      const row = await this.own(tx, t, id);
      this.canCreate(t, row.type);
      if (!['uploaded', 'validated', 'failed'].includes(row.status)) throw new ProblemError('CONFLICT', `the import is ${row.status}`);
      const allowed = new Set(IMPORT_FIELDS[row.type]);
      const bad = Object.entries(body.mapping).filter(([col, f]) => Number(col) >= row.headers.length || (!allowed.has(f) && !f.startsWith('custom.')));
      if (bad.length) throw new ProblemError('VALIDATION_FAILED', `unknown columns or fields: ${bad.map(([c, f]) => `${c}→${f}`).join(', ')}`);
      const targets = Object.values(body.mapping);
      if (new Set(targets).size !== targets.length) throw new ProblemError('VALIDATION_FAILED', 'two columns go to the same field');
      await tx.execute(sql`DELETE FROM record_import_errors WHERE import_id = ${id} AND mode = ${mode}`);
      const [u] = (await tx.execute<Row>(sql`
        UPDATE record_imports SET mapping = ${JSON.stringify(body.mapping)}::jsonb, duplicate_policy = ${body.duplicatePolicy}, mode = ${mode},
          status = ${mode === 'dry_run' ? 'validating' : 'queued'}, processed = 0, created = 0, updated = 0, skipped = 0, failed = 0, next_row = 0,
          started_at = NULL, attempts = 0, error = NULL, finished_at = NULL
        WHERE id = ${id} RETURNING *`)).rows;
      if (!u) throw new ProblemError('INTERNAL');
      if (mode === 'run') await audit(tx, t.tenant.id, { action: 'data.import_started', actorId: t.principal.userId, targetType: 'record_import', targetId: id, ip, details: { type: u.type, policy: body.duplicatePolicy } });
      return u;
    });
    // Started at once; the minute sweep takes what this process does not finish.
    void this.process(t.tenant.id, id).catch((e: unknown) => { this.log.warn(`import ${id}: ${(e as Error).message}`); });
    return this.view(r);
  }

  async cancel(t: TenantRequestContext, id: string) {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const row = await this.own(tx, t, id);
      if (row.status === 'done' || row.status === 'cancelled') throw new ProblemError('CONFLICT', `the import is ${row.status}`);
      const [u] = (await tx.execute<Row>(sql`UPDATE record_imports SET status = 'cancelled', finished_at = now() WHERE id = ${id} RETURNING *`)).rows;
      if (!u) throw new ProblemError('INTERNAL');
      return this.view(u);
    });
  }

  /** Failed rows of the last run (or dry run) as CSV: line, field, message. */
  async errorsCsv(t: TenantRequestContext, id: string): Promise<string> {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const row = await this.own(tx, t, id);
      const rows = (await tx.execute<{ line: number; field: string; message: string }>(sql`
        SELECT line, field, message FROM record_import_errors WHERE import_id = ${id} AND mode = ${row.mode} ORDER BY line, field LIMIT ${MAX_ERRORS}`)).rows;
      return BOM + csvLine(['line', 'field', 'message']) + rows.map((e) => csvLine([e.line, e.field, e.message])).join('');
    });
  }

  /** Imports of every tenant waiting or left by a dead process (the minute job). */
  async sweep(): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.record_imports_due(10)`)).rows);
    for (const d of due) await this.process(d.tenant_id, d.id).catch((e: unknown) => { this.log.warn(`import ${d.id}: ${(e as Error).message}`); });
    return due.length;
  }

  async process(tenantId: string, id: string): Promise<void> {
    const sys = { tenantId, userId: null };
    const r = await this.db.withTenant(sys, async (tx) => (await tx.execute<Row>(sql`
      UPDATE record_imports SET status = CASE mode WHEN 'dry_run' THEN 'validating' ELSE 'running' END, started_at = now(), attempts = attempts + 1
      WHERE id = ${id} AND (status = 'queued' OR (status IN ('validating', 'running') AND (started_at IS NULL OR started_at < now() - make_interval(secs => ${STALE_SEC}))))
      RETURNING *`)).rows[0]);
    if (!r) return;
    const fail = (message: string) => this.db.withTenant(sys, (tx) => tx.execute(sql`
      UPDATE record_imports SET status = 'failed', error = ${message.slice(0, 500)}, finished_at = now() WHERE id = ${id} AND status <> 'cancelled'`));
    if (r.attempts > MAX_ATTEMPTS) {
      await fail(`stopped after ${String(MAX_ATTEMPTS)} tries`);
      return;
    }
    try {
      // The uploader's rights now (a member who left, or lost the right to create, stops the import).
      const t = await buildTenantContext(this.db, { userId: r.created_by, sessionId: `import:${id}`, tenantId, amr: [] });
      this.canCreate(t, r.type);
      const [, ...rows] = readTable(await this.file(r.file_key)).rows;
      const owners = await this.db.withTenant(sys, async (tx) => new Map((await tx.execute<{ email: string; id: string }>(sql`
        SELECT lower(u.email::text) AS email, u.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.status = 'active'`)).rows.map((o) => [o.email, o.id])));
      const seen = new Set<string>();
      const dry = r.mode === 'dry_run';
      let errorCount = (await this.db.withTenant(sys, async (tx) => (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM record_import_errors WHERE import_id = ${id} AND mode = ${r.mode}`)).rows[0]?.n)) ?? 0;
      for (let start = r.next_row; start < rows.length; start += CHUNK) {
        const current = (await this.db.withTenant(sys, async (tx) => (await tx.execute<{ status: string }>(sql`SELECT status FROM record_imports WHERE id = ${id}`)).rows[0]?.status));
        if (current === 'cancelled') return;
        const chunk = rows.slice(start, start + CHUNK);
        // Rows of this chunk a dead run already wrote (their marker committed with the record).
        const done = dry ? new Map<number, 'created' | 'updated'>() : new Map((await this.db.withTenant(sys, async (tx) => (await tx.execute<{ line: number; outcome: 'created' | 'updated' }>(sql`
          SELECT line, outcome FROM record_import_rows WHERE import_id = ${id} AND line >= ${start} AND line < ${start + chunk.length}`)).rows)).map((m) => [m.line, m.outcome]));
        const outcomes: Outcome[] = new Array<Outcome>(chunk.length);
        let next = 0;
        await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
          while (next < chunk.length) {
            const i = next;
            next += 1;
            const was = done.get(start + i);
            outcomes[i] = was ? { kind: was, errors: [] } : await this.row(t, r, start + i, chunk[i] ?? [], owners, seen, dry);
          }
        }));
        const counts = { created: 0, updated: 0, skipped: 0, failed: 0 };
        const errs: { line: number; field: string; message: string }[] = [];
        outcomes.forEach((o, i) => {
          counts[o.kind] += 1;
          // Line numbers as the file shows them: the header is line 1.
          for (const e of o.errors) errs.push({ line: start + i + 2, field: e.field.slice(0, 120), message: e.message.slice(0, 500) });
        });
        const room = Math.max(0, MAX_ERRORS - errorCount);
        const kept = errs.slice(0, room);
        errorCount += kept.length;
        await this.db.withTenant(sys, async (tx) => {
          if (kept.length) {
            await tx.execute(sql`INSERT INTO record_import_errors (tenant_id, import_id, mode, line, field, message)
              SELECT ${tenantId}, ${id}, ${r.mode}, e.line, e.field, e.message FROM jsonb_to_recordset(${JSON.stringify(kept)}::jsonb) AS e(line int, field text, message text)
              ON CONFLICT DO NOTHING`);
          }
          await tx.execute(sql`UPDATE record_imports SET processed = processed + ${chunk.length}, created = created + ${counts.created}, updated = updated + ${counts.updated},
            skipped = skipped + ${counts.skipped}, failed = failed + ${counts.failed}, next_row = ${start + chunk.length}, started_at = now() WHERE id = ${id}`);
          await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
            VALUES (${tenantId}, 'import.progress', 'record_import', ${id}, ${JSON.stringify({ type: 'system', id: null })}::jsonb,
              ${JSON.stringify({ userIds: [r.created_by], processed: start + chunk.length, total: rows.length })}::jsonb, gen_random_uuid())`);
        });
      }
      await this.db.withTenant(sys, async (tx) => {
        await tx.execute(dry
          ? sql`UPDATE record_imports SET status = 'validated', finished_at = now(),
              dry_run = jsonb_build_object('total', total, 'processed', processed, 'created', created, 'updated', updated, 'skipped', skipped, 'failed', failed) WHERE id = ${id} AND status <> 'cancelled'`
          : sql`UPDATE record_imports SET status = 'done', finished_at = now() WHERE id = ${id} AND status <> 'cancelled'`);
        await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
          VALUES (${tenantId}, 'import.progress', 'record_import', ${id}, ${JSON.stringify({ type: 'system', id: null })}::jsonb,
            ${JSON.stringify({ userIds: [r.created_by], processed: rows.length, total: rows.length, finished: true })}::jsonb, gen_random_uuid())`);
      });
    } catch (e) {
      await fail(e instanceof ProblemError ? `${e.code}${e.detail ? `: ${e.detail}` : ''}` : (e as Error).message);
      if (!(e instanceof ProblemError)) throw e;
    }
  }

  /** The visible record the row duplicates (with its version), if any. */
  private async duplicate(tx: Db, t: TenantRequestContext, type: ImportType, key: BuiltRow['key']): Promise<{ id: string; version: number } | null> {
    const def = CRM[type];
    const phone = key.phone ? (parsePhoneNumberFromString(key.phone, phoneCountry(t.tenant.locale))?.number ?? null) : null;
    const byPoint = (kind: 'email' | 'phone', v: string | null) => (v
      ? sql`EXISTS (SELECT 1 FROM contact_points p WHERE p.owner_type = ${type} AND p.owner_id = t.id AND ${kind === 'email' ? sql`lower(p.value) = ${v}` : sql`p.e164 = ${v}`})`
      : sql`FALSE`);
    const match = type === 'account'
      ? sql`(${key.domain ? sql`t.domain = ${key.domain}` : sql`FALSE`} OR ${key.name ? sql`lower(t.name) = lower(${key.name})` : sql`FALSE`} OR ${byPoint('email', key.email)})`
      : sql`(${byPoint('email', key.email)} OR ${byPoint('phone', phone)})`;
    const pred = await recordPredicate(tx, t, def.shape, 'read');
    const [d] = (await tx.execute<{ id: string; version: number }>(sql`
      SELECT t.id, t.version FROM ${def.from} WHERE t.deleted_at IS NULL AND ${match} AND ${pred} ORDER BY t.id LIMIT 1`)).rows;
    return d ?? null;
  }

  /** One row through the record API in one transaction with its marker (the resume point cannot replay it). A dry
   *  run takes the same path, every check of the record API included, and rolls the transaction back. */
  private async write(t: TenantRequestContext, r: Row, line: number, dry: boolean, outcome: 'created' | 'updated', fn: (tx: Db) => Promise<void>): Promise<void> {
    try {
      await this.db.withTenant(dbCtx(t), async (tx) => {
        await fn(tx);
        if (dry) throw new DryRunRollback();
        await tx.execute(sql`INSERT INTO record_import_rows (tenant_id, import_id, line, outcome) VALUES (${t.tenant.id}, ${r.id}, ${line}, ${outcome})`);
      });
    } catch (e) {
      if (!(e instanceof DryRunRollback)) throw e;
    }
  }

  private async row(t: TenantRequestContext, r: Row, line: number, cells: readonly string[], owners: Map<string, string>, seen: Set<string>, dry: boolean): Promise<Outcome> {
    const built = buildRow(r.type, cells, r.mapping);
    const errors = [...built.errors];
    if (built.ownerEmail) {
      const owner = owners.get(built.ownerEmail);
      if (!owner) errors.push({ field: 'owner', message: `${built.ownerEmail} is not a member of the workspace` });
      else built.body.ownerUserId = owner;
    }
    if (errors.length) return { kind: 'failed', errors };
    // No segment column: the segments the uploader works in (one for a lead).
    if (r.type === 'lead' && built.body.segment === undefined) built.body.segment = t.segments[0] ?? 'b2b';
    if (r.type !== 'lead' && built.body.segments === undefined) built.body.segments = t.segments.length ? [...t.segments] : ['b2b'];
    const keys = [built.key.email, built.key.phone, built.key.domain, built.key.name ? `name:${built.key.name.toLowerCase()}` : null].filter((k): k is string => k !== null);
    try {
      const dup = r.duplicate_policy === 'create' ? null : await this.db.withTenant(dbCtx(t), (tx) => this.duplicate(tx, t, r.type, built.key));
      // An earlier row of this file with the same key: a duplicate too.
      const inFile = r.duplicate_policy !== 'create' && keys.some((k) => seen.has(k));
      for (const k of keys) seen.add(k);
      if ((dup || inFile) && r.duplicate_policy === 'skip') return { kind: 'skipped', errors: [] };
      if (dup && r.duplicate_policy === 'update') {
        // The record API's patch fields only (contact points and segments stay as they are).
        const allowed = Object.keys(PATCH[r.type].shape);
        const patch = Object.fromEntries(Object.entries(built.body).filter(([k]) => allowed.includes(k) && k !== 'segments' && k !== 'segment'));
        if (Object.keys(patch).length === 0) return { kind: 'skipped', errors: [] };
        await this.write(t, r, line, dry, 'updated', (tx) => this.crm.patchIn(tx, t, r.type, dup.id, patch));
        return { kind: 'updated', errors: [] };
      }
      if (inFile) return { kind: 'skipped', errors: [] };
      await this.write(t, r, line, dry, 'created', async (tx) => { await this.crm.insert(tx, t, r.type, built.body); });
      return { kind: 'created', errors: [] };
    } catch (e) {
      // The plan's record quota is the same for every remaining row: the import stops there (rows written stay).
      if (e instanceof ProblemError && e.code === 'QUOTA_EXCEEDED') throw e;
      const message = e instanceof ProblemError ? `${e.code}${e.detail ? `: ${e.detail}` : ''}` : 'the record could not be written';
      if (!(e instanceof ProblemError)) this.log.warn(`import ${r.id} row: ${(e as Error).message}`);
      return { kind: 'failed', errors: [{ field: 'row', message }] };
    }
  }
}
