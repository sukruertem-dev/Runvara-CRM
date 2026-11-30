import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { DB } from '../../infra/tokens';
import { activityRules } from '../quotes/forecast.service';
import { DATASETS, type Dataset } from './datasets';
import { refreshDays, summaryDefinition } from './engine';

// The daily summary (ADR-0028 §2–3): every 15 minutes (`reporting.mv.refresh`), the days of each data set whose
// source rows changed since the last run are recomputed. A data set seen for the first time, or whose summarized
// measures changed, is rebuilt whole. Runs on the primary (it writes), in each tenant's own transaction.

/** Rows updated a little before the last run may commit after it: the next run looks back this far again. */
const OVERLAP = '5 minutes';
const MODULE_OF: Readonly<Record<string, string>> = { tasks: 'core', cases: 'crm', opportunities: 'sales_b2b', orders: 'sales_b2c', calls: 'call_center' };

@Injectable()
export class ReportSummaryService {
  private readonly log = new Logger('report-summary');

  constructor(@Inject(DB) private readonly db: DbHandle) {}

  async refreshAll(): Promise<number> {
    const tenants = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; timezone: string }>(sql`SELECT tenant_id, timezone FROM app.reporting_tenants()`)).rows);
    let rows = 0;
    for (const t of tenants) {
      rows += await this.refreshTenant(t.tenant_id).catch((e: unknown) => {
        this.log.warn(`summary of tenant ${t.tenant_id} not refreshed: ${(e as Error).message}`);
        return 0;
      });
    }
    return rows;
  }

  /** Refreshes the summaries of one tenant (every data set of an enabled module); answers the rows written. */
  async refreshTenant(tenantId: string): Promise<number> {
    const ctx = { tenantId, userId: null, segments: ['b2b', 'b2c'] as const };
    const info = await this.db.withTenant(ctx, async (tx) => {
      const tenant = (await tx.execute<{ timezone: string; currency: string }>(sql`SELECT timezone, currency::text AS currency FROM tenants`)).rows[0];
      const modules = (await tx.execute<{ module_id: string }>(sql`SELECT module_id FROM tenant_modules WHERE enabled`)).rows.map((r) => r.module_id);
      const rules = modules.includes('sales_b2b') ? await activityRules(tx, tenantId) : { staleDays: 14 };
      return tenant ? { ...tenant, modules: new Set(['core', ...modules]), staleDays: rules.staleDays } : null;
    });
    if (!info) return 0;
    let written = 0;
    for (const d of Object.values(DATASETS)) {
      if (!d.summaryDate || !info.modules.has(MODULE_OF[d.key] ?? '')) continue;
      written += await this.db.withTenant(ctx, (tx) => this.refreshDataset(tx, tenantId, d, { currency: info.currency, tz: info.timezone, staleDays: info.staleDays }));
    }
    return written;
  }

  private async refreshDataset(tx: Db, tenantId: string, d: Dataset, calc: { currency: string; tz: string; staleDays: number }): Promise<number> {
    const definition = summaryDefinition(d, calc);
    const state = (await tx.execute<{ definition: string; watermark: string }>(sql`
      SELECT definition, watermark::text AS watermark FROM report_refresh_state WHERE dataset = ${d.key} FOR UPDATE`)).rows[0];
    const [{ now } = { now: '' }] = (await tx.execute<{ now: string }>(sql`SELECT (now() - ${OVERLAP}::interval)::text AS now`)).rows;
    let days: string[] | null = null;
    if (state && state.definition === definition) {
      const date = d.dates[d.summaryDate ?? ''];
      if (!date || !d.changed) return 0;
      // Soft-deleted rows count as changed too (their day loses them): no fixed condition here.
      days = (await tx.execute<{ day: string }>(sql`
        SELECT DISTINCT to_char(((${date}) AT TIME ZONE ${calc.tz})::date, 'YYYY-MM-DD') AS day
        FROM ${d.from} WHERE ${d.changed(sql`${state.watermark}::timestamptz`)} AND (${date}) IS NOT NULL`)).rows.map((r) => r.day);
    }
    const rows = days && days.length === 0 ? 0 : await refreshDays(tx, tenantId, d, calc, days);
    await tx.execute(sql`
      INSERT INTO report_refresh_state (tenant_id, dataset, definition, watermark, refreshed_at) VALUES (${tenantId}, ${d.key}, ${definition}, ${now}::timestamptz, now())
      ON CONFLICT (tenant_id, dataset) DO UPDATE SET definition = EXCLUDED.definition, watermark = EXCLUDED.watermark, refreshed_at = now()`);
    return rows;
  }
}
