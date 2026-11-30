import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DbHandle } from '@flexa/db';
import { BOM, csvLine, XlsxWriter, type Cell } from '@flexa/tabular';
import { PassThrough } from 'node:stream';
import { audit } from '../../common/audit';
import type { ListQuery } from '../../common/keyset-list';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { CrmService } from '../crm/crm.service';
import { isCrmType, type CrmType } from '../crm/crm-objects';
import { hiddenFields } from '../../common/record-access';
import { loadFieldDefs } from '../tasks/task-fields';
import { TaskListService } from '../tasks/task-list.service';
import { ReportExportService } from '../reports/report-export';

// P11a (docs/p11-plan.md §2): a list exported as CSV or XLSX. The rows are the list's own (same RQL filter, record
// scope and field-level security: the list endpoint builds every page), read page by page and written as they come,
// so a large export never sits in memory. Needs `reports.export` under the export policy (P11b, MGR-07): Managers
// and Analysts only while `reporting.export_policy.enabled`; at most `maxRows` rows; the first line names who exported.
// Each export is audited with what was taken, and each refusal with its reason.

export type ExportType = 'task' | CrmType;
const PAGE = 200;
/** Rich text travels as its plain text column; these are left out. */
const SKIP = new Set(['description', 'version', 'canEdit', 'permissions']);

/** One value as a cell: people and records by their name, lists joined, the rest as JSON. */
function cellOf(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map((x) => { const c = cellOf(x); return c === null || c === undefined ? '' : String(c); }).join('; ');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['displayName', 'name', 'label', 'key']) if (typeof o[k] === 'string') return o[k];
    return JSON.stringify(v);
  }
  return null;
}

/** View → flat record: `custom` fields become `custom.<key>` columns. */
function flatten(view: Record<string, unknown>): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  for (const [k, v] of Object.entries(view)) {
    if (SKIP.has(k)) continue;
    if (k === 'custom' && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [ck, cv] of Object.entries(v as Record<string, unknown>)) out[`custom.${ck}`] = cellOf(cv);
    } else out[k] = cellOf(v);
  }
  return out;
}

@Injectable()
export class DataExportService {
  private readonly log = new Logger('export');

  constructor(@Inject(DB) private readonly db: DbHandle, private readonly crm: CrmService, private readonly tasks: TaskListService, private readonly policy: ReportExportService) {}

  private page(t: TenantRequestContext, type: ExportType, q: ListQuery): Promise<{ data: Record<string, unknown>[]; page: { nextCursor: string | null; hasMore: boolean } }> {
    return type === 'task' ? this.tasks.list(t, q) : this.crm.list(t, type, q);
  }

  /** The export as a stream with its headers. The first page is read before answering, so a bad filter, a missing
   *  right or an unknown field is a normal error response, not a broken download. */
  async start(t: TenantRequestContext, typeRaw: string, query: { q?: string | undefined; sort?: string | undefined; fields?: string | undefined; format: 'csv' | 'xlsx' }, ip: string) {
    if (typeRaw !== 'task' && !isCrmType(typeRaw)) throw new ProblemError('NOT_FOUND');
    const type: ExportType = typeRaw;
    const policy = await this.policy.allow(t, { kind: 'list', type }, ip);
    const max = policy.maxRows;
    const mark = await this.policy.mark(t, policy, await this.policy.locale(t));
    const base: ListQuery = { ...(query.q ? { q: query.q } : {}), ...(query.sort ? { sort: query.sort } : {}), ...(query.fields ? { fields: query.fields } : {}), limit: String(PAGE) };
    const first = await this.page(t, type, base);
    // Every custom field the caller may see is a column, filled or not on the first page (a field set only on later
    // records must not drop out of the file).
    const hidden = hiddenFields(t, type);
    const defs = await this.db.withTenant(dbCtx(t), (tx) => loadFieldDefs(tx, type));
    const customCols = defs.filter((d) => !hidden.has(`custom.${d.key}`)).map((d) => `custom.${d.key}`);
    const columns = [...new Set([...first.data.flatMap((v) => Object.keys(flatten(v))).filter((c) => !c.startsWith('custom.')), ...customCols])];
    const out = new PassThrough();
    const xlsx = query.format === 'xlsx' ? new XlsxWriter((b) => { out.write(b); }, type) : null;
    const stamp = new Date().toISOString().slice(0, 10);
    const run = async (): Promise<number> => {
      let rows = 0;
      // The watermark is the first line; the column names follow it.
      if (xlsx) {
        await xlsx.header(mark ? [mark] : columns);
        if (mark) await xlsx.row(columns);
      } else out.write(BOM + (mark ? csvLine([mark]) : '') + csvLine(columns));
      let page = first;
      for (;;) {
        for (const v of page.data) {
          if (rows >= max) break;
          const flat = flatten(v);
          const values = columns.map((c) => flat[c] ?? null);
          if (xlsx) await xlsx.row(values);
          else if (!out.write(csvLine(values))) await new Promise((r) => out.once('drain', r));
          rows += 1;
        }
        if (rows >= max || !page.page.hasMore || !page.page.nextCursor) break;
        page = await this.page(t, type, { ...base, cursor: page.page.nextCursor });
      }
      if (xlsx) await xlsx.end();
      return rows;
    };
    void run().then(async (rows) => {
      out.end();
      await this.audited(t, type, query, rows, columns, ip, rows >= max, mark !== null);
    }, (e: unknown) => {
      this.log.warn(`export of ${type} failed: ${(e as Error).message}`);
      out.destroy(e as Error);
    });
    return {
      stream: out,
      contentType: query.format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
      filename: `${type}-${stamp}.${query.format}`,
    };
  }

  private async audited(t: TenantRequestContext, type: ExportType, query: { q?: string | undefined; format: string }, rows: number, columns: string[], ip: string, truncated: boolean, watermark: boolean): Promise<void> {
    await this.db.withTenant(dbCtx(t), (tx) => audit(tx, t.tenant.id, {
      action: 'data.exported', actorId: t.principal.userId, targetType: type, ip,
      details: { format: query.format, q: query.q ?? null, rows, columns, truncated, watermark },
    })).catch((e: unknown) => { this.log.error(`export audit failed: ${(e as Error).message}`); });
  }
}
