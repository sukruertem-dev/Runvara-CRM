import { Inject, Injectable, Logger } from '@nestjs/common';
import { DsCdrLine, z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { CdrRecord, TELEPHONY_SCHEMA, TelephonyEvent, verifySignature } from '@flexa/telephony';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { ProblemError } from '../../common/problem';
import { DB } from '../../infra/tokens';
import { CallsService, SYSTEM_SEGMENTS } from '../telephony/calls.service';
import { ReconcileService } from '../telephony/reconcile.service';
import { TelephonyService } from '../telephony/telephony.service';
import { DsAccessLog, requireScope, type DsClient } from './ds-auth';
import { DsLookupService } from './lookup.service';

// P10c (docs/p10-plan.md §19, DS-05): events and CDR from the PBX side. Events are the normalized schema
// (flexa.telephony.v1), signed with the client's provider secret, and go down the same path as webhooks (DID routing,
// idempotent store, the call derived again). A CDR file (NDJSON or CSV) is kept and reconciled by a job; the records
// become reconciliation events, so posting a file twice adds nothing.

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
/** A run that has not renewed its lease for this long is taken again; after three tries the import fails. */
export const STALE_RUN_SEC = 600;
const MAX_ATTEMPTS = 3;
const MAX_ERRORS = 50;
type ImportRow = {
  id: string; client_id: string; provider_id: string; tenant_id: string; format: 'ndjson' | 'csv'; body: string; status: 'queued' | 'running' | 'done' | 'failed'; total: number; applied: number;
  skipped: number; errors: { line: number; message: string }[]; created_at: string; finished_at: string | null; attempts: number;
};
const Batch = z.object({ events: z.array(z.record(z.string(), z.unknown())).min(1).max(100) });

/** RFC 4180 lines: quoted fields, doubled quotes, commas and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

@Injectable()
export class DsIngestService {
  private readonly log = new Logger('dataservice');

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly telephony: TelephonyService,
    private readonly calls: CallsService,
    private readonly reconcile: ReconcileService,
    private readonly lookup: DsLookupService,
    private readonly accessLog: DsAccessLog,
  ) {}

  private providerOf(client: DsClient): string {
    requireScope(client, 'ingest');
    if (!client.providerId) throw new ProblemError('DS_SCOPE', 'the client has no provider');
    return client.providerId;
  }

  async events(client: DsClient, startedAt: number, rawBody: string | undefined, signature: string | undefined) {
    const providerId = this.providerOf(client);
    const ctx = { tenantId: client.tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const reject = (e: ProblemError): never => {
      this.accessLog.later(client, { endpoint: 'events', phone: null, outcome: 'rejected', status: e.status, latencyMs: performance.now() - startedAt });
      throw e;
    };
    const secrets = await this.db.withTenant(ctx, async (tx) => this.telephony.secrets(tx, await this.telephony.providerRow(tx, providerId)));
    const check = verifySignature(secrets, signature, rawBody ?? '');
    if (!check.ok) reject(new ProblemError('SIGNATURE_INVALID', check.reason));
    let body: unknown;
    try {
      body = JSON.parse(rawBody ?? '');
    } catch {
      reject(new ProblemError('VALIDATION_FAILED', 'body is not JSON'));
    }
    const batch = Batch.safeParse(body);
    if (!batch.success) return reject(new ProblemError('VALIDATION_FAILED', 'expected { events: [...] } with 1 to 100 events'));
    const receivedAt = new Date().toISOString();
    const calls: TelephonyEvent[] = [];
    for (const [i, e] of batch.data.events.entries()) {
      // Ours: the time it arrived. A tenant in the event is not part of the schema and is dropped.
      const parsed = TelephonyEvent.safeParse({ ...e, schema: e.schema ?? TELEPHONY_SCHEMA, receivedAt, raw: typeof e.raw === 'object' && e.raw !== null ? e.raw : {} });
      if (!parsed.success) reject(new ProblemError('VALIDATION_FAILED', `event ${String(i)}: ${parsed.error.issues[0]?.message ?? 'invalid'} at ${parsed.error.issues[0]?.path.join('.') ?? ''}`));
      else calls.push(parsed.data);
    }
    const r = await this.calls.ingestParsed(client.tenantId, providerId, { calls, recordings: [], agents: [] });
    this.accessLog.later(client, { endpoint: 'events', phone: null, outcome: 'accepted', status: 202, latencyMs: performance.now() - startedAt });
    return r;
  }

  private view(i: ImportRow) {
    return {
      id: i.id, status: i.status, format: i.format, total: i.total, applied: i.applied, skipped: i.skipped, errors: i.errors,
      createdAt: new Date(i.created_at).toISOString(), finishedAt: i.finished_at ? new Date(i.finished_at).toISOString() : null,
    };
  }

  async createImport(client: DsClient, startedAt: number, contentType: string | undefined, body: unknown) {
    const providerId = this.providerOf(client);
    const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase();
    const format = type === 'text/csv' ? 'csv' : type === 'application/x-ndjson' ? 'ndjson' : null;
    if (!format) throw new ProblemError('VALIDATION_FAILED', 'send application/x-ndjson or text/csv');
    if (typeof body !== 'string' || body.trim() === '') throw new ProblemError('VALIDATION_FAILED', 'the file is empty');
    // The parser takes 20 MB (record imports); a CDR file is 5 MB at most.
    if (Buffer.byteLength(body) > MAX_IMPORT_BYTES) throw new ProblemError('PAYLOAD_TOO_LARGE', 'up to 5 MB per file');
    const row = await this.db.withTenant({ tenantId: client.tenantId, userId: null }, async (tx) => (await tx.execute<ImportRow>(sql`
      INSERT INTO data_service_imports (tenant_id, client_id, provider_id, format, body) VALUES (${client.tenantId}, ${client.id}, ${providerId}, ${format}, ${body})
      RETURNING *`)).rows[0]);
    if (!row) throw new ProblemError('INTERNAL');
    this.accessLog.later(client, { endpoint: 'cdr_import', phone: null, outcome: 'accepted', status: 202, latencyMs: performance.now() - startedAt });
    // Started at once; the minute job takes what this process did not finish.
    void this.process(client.tenantId, row.id).catch((e: unknown) => { this.log.warn(`import ${row.id}: ${(e as Error).message}`); });
    return this.view(row);
  }

  async importStatus(client: DsClient, startedAt: number, id: string) {
    requireScope(client, 'ingest');
    const row = await this.db.withTenant({ tenantId: client.tenantId, userId: null }, async (tx) => (await tx.execute<ImportRow>(sql`
      SELECT * FROM data_service_imports WHERE id = ${id} AND client_id = ${client.id}`)).rows[0]);
    if (!row) throw new ProblemError('NOT_FOUND');
    this.accessLog.later(client, { endpoint: 'import_status', phone: null, outcome: 'hit', status: 200, latencyMs: performance.now() - startedAt });
    return this.view(row);
  }

  /** Queued imports of every tenant (the minute job). */
  async sweep(): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.ds_imports_due(20)`)).rows);
    for (const d of due) await this.process(d.tenant_id, d.id).catch((e: unknown) => { this.log.warn(`import ${d.id}: ${(e as Error).message}`); });
    return due.length;
  }

  /** Parses the file and reconciles its records; the run is kept with the import. */
  async process(tenantId: string, id: string): Promise<void> {
    const ctx = { tenantId, userId: null };
    // Claimed when queued, or when its last run stopped renewing its lease (the process died): replaying is safe, the
    // records become reconciliation events stored once.
    const row = await this.db.withTenant(ctx, async (tx) => (await tx.execute<ImportRow>(sql`
      UPDATE data_service_imports SET status = 'running', started_at = now(), attempts = attempts + 1
      WHERE id = ${id} AND (status = 'queued' OR (status = 'running' AND started_at < now() - make_interval(secs => ${STALE_RUN_SEC})))
      RETURNING *`)).rows[0]);
    if (!row) return;
    if (row.attempts > MAX_ATTEMPTS) {
      await this.db.withTenant(ctx, (tx) => tx.execute(sql`UPDATE data_service_imports SET status = 'failed',
        errors = ${JSON.stringify([{ line: 0, message: `stopped after ${String(MAX_ATTEMPTS)} tries` }])}::jsonb, finished_at = now() WHERE id = ${id}`));
      return;
    }
    const heartbeat = () => this.db.withTenant(ctx, async (tx) => { await tx.execute(sql`UPDATE data_service_imports SET started_at = now() WHERE id = ${id} AND status = 'running'`); });
    try {
      const { country } = await this.lookup.tenantMeta(tenantId);
      const number = (v: string): string => parsePhoneNumberFromString(v, country)?.number ?? (v.startsWith('+') ? v : `+${v.replace(/\D/g, '')}`);
      const errors: { line: number; message: string }[] = [];
      const lines: { line: number; value: unknown }[] = [];
      if (row.format === 'ndjson') {
        for (const [i, text] of row.body.split(/\r?\n/).entries()) {
          if (text.trim() === '') continue;
          try {
            lines.push({ line: i + 1, value: JSON.parse(text) });
          } catch {
            errors.push({ line: i + 1, message: 'not JSON' });
          }
        }
      } else {
        const [head, ...rest] = parseCsv(row.body);
        const cols = (head ?? []).map((c) => c.trim());
        for (const [i, r] of rest.entries()) lines.push({ line: i + 2, value: Object.fromEntries(cols.map((c, j) => [c, r[j] === '' ? null : r[j]])) });
      }
      const records: { line: number; record: CdrRecord }[] = [];
      for (const l of lines) {
        const c = DsCdrLine.safeParse(l.value);
        const rec = c.success ? CdrRecord.safeParse({
          providerCallId: c.data.callId, direction: c.data.direction, from: number(c.data.from), to: number(c.data.to), startedAt: c.data.startedAt,
          answeredAt: c.data.answeredAt ?? null, endedAt: c.data.endedAt ?? null, durationSec: c.data.durationSec ?? null, cause: c.data.endedAt ? (c.data.cause ?? 'completed') : null,
          agentExtension: c.data.agentExtension ?? null, queueRef: c.data.queueRef ?? null,
        }) : null;
        if (rec?.success) records.push({ line: l.line, record: rec.data });
        else errors.push({ line: l.line, message: c.success ? (rec?.error.issues[0]?.message ?? 'invalid') : `${c.error.issues[0]?.path.join('.') ?? ''}: ${c.error.issues[0]?.message ?? 'invalid'}` });
      }
      const { failed } = await this.reconcile.applyCdr(tenantId, row.provider_id, records.map((r) => r.record), heartbeat);
      for (const f of failed) errors.push({ line: records[f.index]?.line ?? 0, message: f.message });
      await this.db.withTenant(ctx, (tx) => tx.execute(sql`UPDATE data_service_imports SET status = 'done', total = ${lines.length + (row.format === 'ndjson' ? errors.filter((e) => e.message === 'not JSON').length : 0)},
        applied = ${records.length - failed.length}, skipped = ${errors.length}, errors = ${JSON.stringify(errors.slice(0, MAX_ERRORS))}::jsonb, finished_at = now() WHERE id = ${id}`));
    } catch (e) {
      await this.db.withTenant(ctx, (tx) => tx.execute(sql`UPDATE data_service_imports SET status = 'failed', errors = ${JSON.stringify([{ line: 0, message: (e as Error).message.slice(0, 200) }])}::jsonb,
        finished_at = now() WHERE id = ${id}`));
      throw e;
    }
  }
}
