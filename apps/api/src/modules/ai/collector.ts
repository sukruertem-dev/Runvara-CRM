import { Inject, Injectable } from '@nestjs/common';
import { cleanText, maskPii, type Packet, type PacketMetric } from '@flexa/ai-gateway';
import { ReportQuery, type ReportSection, type z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { DATASETS, datasetAvailable, visibleParts } from '../reports/datasets';
import { todayIn } from '../reports/engine';
import { ReportsService } from '../reports/reports.service';
import { taskReadPredicate } from '../tasks/tasks.service';

// The deterministic data collector (ADR-0022 §3, docs/p12-plan.md §4): what the model may talk about, gathered with
// the caller's own rights. Figures come from the report engine (record predicate, reports.view scope, FLS); records
// from the caller's read predicate. Nothing here is written by a model, and nothing reaches it that the caller could
// not open.

type Query = z.output<typeof ReportQuery>;
type Section = z.output<typeof ReportSection>;

const LABELS: Record<'tr' | 'en', Record<string, string>> = {
  tr: { open_tasks: 'Açık görevler', overdue_tasks: 'Geciken görevler', closed_today: 'Bugün kapanan görevler', open_opps: 'Açık fırsatlar', pipeline: 'Açık fırsat tutarı', orders_today: 'Bugünkü siparişler', calls_today: 'Bugün cevaplanan çağrılar' },
  en: { open_tasks: 'Open tasks', overdue_tasks: 'Overdue tasks', closed_today: 'Tasks closed today', open_opps: 'Open opportunities', pipeline: 'Open pipeline value', orders_today: 'Orders today', calls_today: 'Calls answered today' },
};
/** Records listed for the model, at most (the rest is counted as truncated). */
const ITEMS = 12;

/** The caller's value in a section grouped by person (their own row). */
function mine(s: Section | undefined, userId: string): Record<string, unknown> {
  if (!s) return {};
  const measures = s.columns.filter((c) => c.kind === 'measure').map((c) => c.key);
  const row = s.rows.find((r) => r.keys[0] === userId);
  return row ? Object.fromEntries(measures.map((m, i) => [m, row.values[i]])) : {};
}
const num = (v: unknown): number => (typeof v === 'number' ? v : v === null || v === undefined ? 0 : Number(v));

@Injectable()
export class AiCollector {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly reports: ReportsService) {}

  /** The caller's day (P12a; the daily summary of P12b builds on it): their tasks, pipeline, orders and calls. */
  async day(t: TenantRequestContext, language: 'tr' | 'en'): Promise<Packet> {
    const me = t.principal.userId;
    const L = LABELS[language];
    const q = (dataset: Query['dataset'], measures: string[], group: string, extra: Partial<Query> = {}): Query =>
      ReportQuery.parse({ dataset, measures, groupBy: [{ field: group }], limit: 500, ...extra });
    const fits = (query: Query): boolean => {
      const d = DATASETS[query.dataset];
      if (!datasetAvailable(t, d)) return false;
      const v = visibleParts(t, d);
      return v.dates.includes(query.dateField ?? d.defaultDate) && query.measures.every((m) => v.measures.some((x) => x.key === m));
    };
    const today = todayIn(t.tenant.timezone);
    const wanted = [
      { key: 'tasksNow', query: q('tasks', ['open', 'overdue'], 'person'), current: true },
      { key: 'tasksClosed', query: q('tasks', ['closed'], 'person', { dateField: 'closed' }), current: false },
      { key: 'opps', query: q('opportunities', ['open', 'pipelineValue'], 'owner'), current: true },
      { key: 'orders', query: q('orders', ['count'], 'owner'), current: false },
      { key: 'calls', query: q('calls', ['answered'], 'agent'), current: false },
    ].filter((w) => fits(w.query));
    const result = wanted.length ? await this.reports.runSections(t, wanted, { from: today, until: today }, { live: true }) : null;
    const sec = (k: string) => mine(result?.sections.find((s) => s.key === k), me);
    const metrics: Record<string, PacketMetric> = {};
    const has = (k: string) => wanted.some((w) => w.key === k);
    if (has('tasksNow')) {
      metrics.open_tasks = { label: L.open_tasks ?? '', value: num(sec('tasksNow').open), unit: 'count' };
      metrics.overdue_tasks = { label: L.overdue_tasks ?? '', value: num(sec('tasksNow').overdue), unit: 'count' };
    }
    if (has('tasksClosed')) metrics.closed_today = { label: L.closed_today ?? '', value: num(sec('tasksClosed').closed), unit: 'count' };
    if (has('opps')) {
      metrics.open_opps = { label: L.open_opps ?? '', value: num(sec('opps').open), unit: 'count' };
      const v = sec('opps').pipelineValue;
      metrics.pipeline = { label: L.pipeline ?? '', value: typeof v === 'string' ? v : '0.00', unit: 'money' };
    }
    if (has('orders')) metrics.orders_today = { label: L.orders_today ?? '', value: num(sec('orders').count), unit: 'count' };
    if (has('calls')) metrics.calls_today = { label: L.calls_today ?? '', value: num(sec('calls').answered), unit: 'count' };

    // The caller's open tasks, soonest first, attributed as the report engine does (the assignee, else the owner: the
    // `person` dimension), so the list and the counts above describe the same tasks; and only what they may read.
    const { rows, total, name } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const pred = await taskReadPredicate(tx, t);
      const mineSql = sql`COALESCE(t.assignee_user_id, t.owner_user_id) = ${me} AND t.closed_at IS NULL AND t.deleted_at IS NULL AND ${pred}`;
      const list = (await tx.execute<{ id: string; title: string; due_at: string | null; priority: number }>(sql`
        SELECT t.id, t.title, t.due_at, t.priority FROM tasks t JOIN statuses s ON s.tenant_id = t.tenant_id AND s.id = t.status_id
        WHERE ${mineSql} ORDER BY t.due_at NULLS LAST, t.priority DESC, t.id LIMIT ${ITEMS}`)).rows;
      const [n] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM tasks t JOIN statuses s ON s.tenant_id = t.tenant_id AND s.id = t.status_id WHERE ${mineSql}`)).rows;
      const [u] = (await tx.execute<{ display_name: string }>(sql`SELECT display_name FROM users WHERE id = ${me}`)).rows;
      return { rows: list, total: n?.n ?? 0, name: u?.display_name ?? '' };
    });
    const now = Date.now();
    return {
      subject: `${maskPii(name)} · ${today}`,
      metrics,
      items: rows.map((r) => ({
        id: `task:${r.id}`, type: 'task', recordId: r.id, title: cleanText(r.title, 140).text,
        fields: { due: r.due_at ? new Date(r.due_at).toISOString().slice(0, 10) : null, overdue: r.due_at !== null && new Date(r.due_at).getTime() < now, priority: r.priority },
      })),
      truncated: Math.max(0, total - rows.length),
    };
  }
}
