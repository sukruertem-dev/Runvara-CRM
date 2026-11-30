import { Inject, Injectable, Logger } from '@nestjs/common';
import { can } from '@flexa/authz';
import { configKey, mergeLayer, type JsonObject } from '@flexa/config';
import { reportLabel, type ReportExportRequest, type ReportResult, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { BOM, csvLine, XlsxWriter, type Cell } from '@flexa/tabular';
import { audit } from '../../common/audit';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';

// The export policy (MGR-07, docs/p11-plan.md §11): who may export (reports.export, the report_export_enabled
// policy for Managers and Analysts), how many rows one file may hold, and the watermark naming who took it. Every
// export is audited; so is every refusal, with its reason.

type Result = z.output<typeof ReportResult>;
type Source = z.output<typeof ReportExportRequest>['source'];
export interface ExportPolicy { enabled: boolean; maxRows: number; watermark: boolean }
export type Locale = 'tr-TR' | 'en-US';

export async function exportPolicy(tx: Db): Promise<ExportPolicy> {
  const def = configKey('reporting.export_policy');
  if (!def) throw new Error('reporting.export_policy is not registered');
  const r = await tx.execute<{ value: JsonObject }>(sql`
    SELECT v.value FROM tenant_settings_head h JOIN tenant_settings v USING (tenant_id, scope_type, scope_id, key, version)
    WHERE h.scope_type = 'tenant' AND h.key = 'reporting.export_policy'`);
  return mergeLayer(def.default, r.rows[0]?.value ?? {}) as unknown as ExportPolicy;
}

/** The first line of an exported file: workspace, who, when, and that it is confidential. */
export async function watermark(tx: Db, t: TenantRequestContext, at: Date, locale: Locale): Promise<string> {
  const u = (await tx.execute<{ display_name: string; email: string }>(sql`SELECT display_name, email::text AS email FROM users WHERE id = ${t.principal.userId}`)).rows[0];
  const who = u ? `${u.display_name} <${u.email}>` : t.principal.userId;
  return locale === 'en-US'
    ? `Flexa · ${t.tenant.name} · exported by ${who} · ${at.toISOString()} · Confidential: do not share outside the workspace`
    : `Flexa · ${t.tenant.name} · dışa aktaran ${who} · ${at.toISOString()} · Gizli: çalışma alanı dışında paylaşmayın`;
}

/** Why the caller may not export (null = they may): no permission, or the tenant policy is off for their role. */
export function exportRefusal(t: TenantRequestContext): 'module_disabled' | 'no_permission' | 'policy_disabled' | null {
  const d = can(t.authz, 'reports.export');
  if (d.allow) return null;
  return d.reason === 'module_disabled' ? 'module_disabled' : d.reason === 'policy_disabled' ? 'policy_disabled' : 'no_permission';
}

export const rowsOf = (r: Result): number => r.sections.reduce((n, s) => n + s.rows.length, 0);

/** Cells of a report: per section, its title, a header and its rows (dimension labels, raw values). */
export function reportCells(r: Result, locale: Locale): Cell[][] {
  const out: Cell[][] = [];
  for (const s of r.sections) {
    out.push([reportLabel(s.titleKey, locale), `${r.period.from} – ${r.period.until}`]);
    out.push(s.columns.map((c) => reportLabel(c.labelKey, locale)));
    const dims = s.columns.filter((c) => c.kind === 'dimension').length;
    for (const row of s.rows) {
      const names = row.keys.map((k, i) => row.labels[i] ?? (k === null ? reportLabel('report.enum.none', locale) : reportLabel(`report.enum.${k}`, locale, k)));
      out.push([...names.slice(0, dims), ...row.values.map((v) => (typeof v === 'string' ? Number(v) : v))]);
    }
    if (dims > 0) out.push([locale === 'en-US' ? 'Total' : 'Toplam', ...Array.from({ length: dims - 1 }, () => null), ...s.totals.map((v) => (typeof v === 'string' ? Number(v) : v))]);
    out.push([]);
  }
  return out;
}

export async function reportCsv(r: Result, locale: Locale, mark: string | null): Promise<Buffer> {
  const lines = [...(mark ? [csvLine([mark]), csvLine([])] : []), ...reportCells(r, locale).map((c) => csvLine(c))];
  return Promise.resolve(Buffer.from(BOM + lines.join(''), 'utf8'));
}

async function reportXlsx(r: Result, locale: Locale, mark: string | null): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const x = new XlsxWriter((b) => { chunks.push(b); }, 'Flexa');
  await x.header(mark ? [mark] : [reportLabel(r.titleKey ?? 'report.section.totals', locale)]);
  for (const row of reportCells(r, locale)) await x.row(row);
  await x.end();
  return Buffer.concat(chunks);
}

@Injectable()
export class ReportExportService {
  private readonly log = new Logger('report-export');

  constructor(@Inject(DB) private readonly db: DbHandle) {}

  private async denied(t: TenantRequestContext, reason: string, source: Source | { kind: 'list'; type: string }, ip: string, extra: Record<string, unknown> = {}): Promise<void> {
    await this.db.withTenant(dbCtx(t), (tx) => audit(tx, t.tenant.id, {
      action: 'report.export_denied', actorId: t.principal.userId, targetType: 'report', ip, details: { reason, source, ...extra },
    })).catch((e: unknown) => { this.log.error(`export refusal audit failed: ${(e as Error).message}`); });
  }

  /** Throws (after auditing the refusal) unless the caller may export; answers the policy. */
  async allow(t: TenantRequestContext, source: Source | { kind: 'list'; type: string }, ip: string): Promise<ExportPolicy> {
    const refusal = exportRefusal(t);
    if (refusal === 'module_disabled') throw new ProblemError('MODULE_DISABLED');
    if (refusal) {
      await this.denied(t, refusal, source, ip);
      throw new ProblemError('FORBIDDEN', refusal === 'policy_disabled' ? 'exports are off in this workspace for your role (export policy)' : undefined);
    }
    return this.db.withTenant(dbCtx(t), (tx) => exportPolicy(tx));
  }

  /** The caller's language for the file's headings. */
  async locale(t: TenantRequestContext): Promise<Locale> {
    const r = await this.db.withUser(t.principal.userId, (tx) => tx.execute<{ locale: string }>(sql`SELECT locale FROM users WHERE id = ${t.principal.userId}`));
    return r.rows[0]?.locale === 'en-US' ? 'en-US' : 'tr-TR';
  }

  /** The watermark line for the caller, or null when the policy turns it off. */
  async mark(t: TenantRequestContext, policy: ExportPolicy, locale: Locale, at = new Date()): Promise<string | null> {
    if (!policy.watermark) return null;
    return this.db.withTenant(dbCtx(t), (tx) => watermark(tx, t, at, locale));
  }

  /** A computed report as a file: refused over the row limit; audited either way. */
  async file(t: TenantRequestContext, source: Source, result: Result, policy: ExportPolicy, format: 'csv' | 'xlsx', ip: string, locale: Locale) {
    const rows = rowsOf(result);
    if (rows > policy.maxRows) {
      await this.denied(t, 'row_limit', source, ip, { rows, maxRows: policy.maxRows });
      throw new ProblemError('EXPORT_ROW_LIMIT', `the report has ${String(rows)} rows; the export policy allows ${String(policy.maxRows)}`, { rows, maxRows: policy.maxRows });
    }
    const at = new Date();
    const mark = await this.mark(t, policy, locale, at);
    const body = format === 'xlsx' ? await reportXlsx(result, locale, mark) : await reportCsv(result, locale, mark);
    await this.db.withTenant(dbCtx(t), (tx) => audit(tx, t.tenant.id, {
      action: 'report.exported', actorId: t.principal.userId, targetType: 'report', ip,
      details: { source, format, rows, sections: result.sections.map((s) => s.key), period: result.period, scope: result.scope, watermark: mark !== null },
    }));
    const stamp = at.toISOString().slice(0, 10);
    return {
      body,
      contentType: format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
      filename: `report-${stamp}.${format}`,
    };
  }
}
