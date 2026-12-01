import { Inject, Injectable } from '@nestjs/common';
import { buildPlannerMessages, cleanText, maskPii, maskQuestion, parsePlan, type Packet, type PacketItem, type PacketMetric } from '@flexa/ai-gateway';
import { REPORT_PRESETS, ReportQuery, type AiQueryAnswer, type AiResult, type ReportResult, type z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import type { FieldRegistry } from '@flexa/query-lang';
import { z as zod } from 'zod';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { maskRegistry } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { CRM, crmRegistry, crmScope, crmViewContext, type CrmType } from '../crm/crm-objects';
import { CrmService } from '../crm/crm.service';
import { DATASETS, datasetAvailable, visibleParts } from '../reports/datasets';
import { ReportsService } from '../reports/reports.service';
import { settingValue } from '../telephony/settings';
import { taskRegistry } from '../tasks/task-fields';
import { TaskListService } from '../tasks/task-list.service';
import { TasksService } from '../tasks/tasks.service';
import { AiService } from './ai.service';

// Smart query (AIQ-01…04, docs/p12-plan.md §13). The model turns a question into one read-only tool call chosen from
// the caller's own catalogue — the report engine or a record list filtered in RQL — before it sees any data. The tool
// runs with the caller's rights (report scope, read predicate, field policies); its result is the packet the answer is
// written from, like every other AI answer. No SQL is ever written by the model.

type Answer = z.output<typeof AiQueryAnswer>;
type Result = z.output<typeof AiResult>;
type Status = Answer['status'];
const RECORD_TYPES = ['task', 'account', 'contact', 'lead', 'opportunity', 'case'] as const;
type RecordType = (typeof RECORD_TYPES)[number];
/** The view field that names a record of each type (a hidden one leaves the record unnamed). */
const TITLE: Record<RecordType, string> = { task: 'title', account: 'name', contact: 'fullName', lead: 'fullName', opportunity: 'name', case: 'subject' };
const ROWS = 20;

const Plan = zod.discriminatedUnion('tool', [
  zod.object({
    tool: zod.literal('report'), dataset: zod.string(), measures: zod.array(zod.string()).min(1).max(4),
    groupBy: zod.array(zod.string()).max(2).default([]), filter: zod.string().max(500).default(''), period: zod.enum(REPORT_PRESETS).default('last30'),
  }),
  zod.object({
    tool: zod.literal('records'), type: zod.enum(RECORD_TYPES), filter: zod.string().max(500).default(''),
    sort: zod.string().max(100).default(''), limit: zod.number().int().min(1).max(ROWS).default(10),
  }),
  zod.object({ tool: zod.literal('none'), reason: zod.string().max(300).default('') }),
]);
type ParsedPlan = zod.output<typeof Plan>;

const emptyResult = (subject: string, fallback: Result['fallback']): Result => ({
  feature: 'query', generatedAt: new Date().toISOString(), packet: { subject, metrics: [], items: [], truncated: 0 },
  narrative: null, fallback, aiGenerated: false, model: null, cached: false,
});

@Injectable()
export class AiQueryService {
  constructor(
    @Inject(DB) private readonly db: DbHandle,
    private readonly ai: AiService,
    private readonly reports: ReportsService,
    private readonly crm: CrmService,
    private readonly taskList: TaskListService,
    private readonly tasks: TasksService,
  ) {}

  // ------------------------------------------------------------------ the caller's catalogue
  private async registries(t: TenantRequestContext): Promise<Partial<Record<RecordType, FieldRegistry>>> {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const out: Partial<Record<RecordType, FieldRegistry>> = { task: taskRegistry((await this.tasks.viewContext(tx)).defs) };
      for (const type of Object.keys(CRM) as CrmType[]) {
        const def = CRM[type];
        if (!t.authz.enabledModules.has('crm') || crmScope(t, def, 'read').kind === 'none') continue;
        out[type] = maskRegistry(t, type, crmRegistry(def, (await crmViewContext(tx, type)).defs), def.viewFieldOf);
      }
      return out;
    });
  }

  /** What the model may choose from: only what the caller could use themself; hidden fields are not in it. */
  private async catalogue(t: TenantRequestContext) {
    const datasets = Object.values(DATASETS).filter((d) => datasetAvailable(t, d)).map((d) => {
      const v = visibleParts(t, d);
      return { dataset: d.key, measures: v.measures.map((m) => m.key), groupBy: v.dimensions.map((x) => x.key) };
    });
    const regs = await this.registries(t);
    const records = Object.entries(regs).map(([type, reg]) => ({
      type, fields: Object.fromEntries(Object.entries(reg).map(([name, f]) => [name, f.type === 'enum' ? `enum(${(f.enumValues ?? []).join('|')})` : f.type])),
    }));
    return { datasets, periods: REPORT_PRESETS, records, rowLimit: ROWS };
  }

  // ------------------------------------------------------------------ asking
  async ask(t: TenantRequestContext, question: string): Promise<Answer> {
    authorize(t, 'ai_assistant.query', 'read');
    const subject = cleanText(maskQuestion(question), 200).text;
    const catalogue = await this.catalogue(t);
    const planned = await this.ai.plan(t, 'query', (language) => buildPlannerMessages(question, catalogue, language));
    if (!planned.ok) return this.finish(t, question, 'fallback', null, null, emptyResult(subject, planned.reason), 0);
    const parsed = Plan.safeParse(parsePlan(planned.text));
    if (!parsed.success) return this.finish(t, question, 'rejected', null, null, emptyResult(subject, 'rejected'), 0);
    const plan = parsed.data;
    if (plan.tool === 'none') return this.finish(t, question, 'unsupported', null, null, emptyResult(subject, null), 0);
    const ran = plan.tool === 'report' ? await this.runReport(t, plan, subject) : await this.runRecords(t, plan, subject, catalogue.records.map((r) => r.type));
    if (!ran) return this.finish(t, question, 'rejected', null, null, emptyResult(subject, 'rejected'), 0);
    const shown = plan.tool === 'report'
      ? { tool: 'report' as const, dataset: plan.dataset, measures: plan.measures, groupBy: plan.groupBy, filter: plan.filter, period: plan.period }
      : { tool: 'records' as const, type: plan.type, filter: plan.filter, sort: plan.sort, limit: plan.limit };
    // AIQ-03: nothing found is said plainly, and the model is not asked to write about nothing.
    if (ran.count === 0) return this.finish(t, question, 'not_found', shown, ran.table, emptyResult(subject, null), 0);
    const result = await this.ai.narrate(t, 'query', ran.packet, {
      task: `a short answer to the user's question "${subject.replace(/"/g, "'")}", from the data only`, sections: ['answer'],
    }, { question: subject, plan: shown });
    return this.finish(t, question, 'answered', shown, ran.table, result, ran.count);
  }

  /** The report engine with the caller's scope and field policies; every name checked against their catalogue. */
  private async runReport(t: TenantRequestContext, plan: Extract<ParsedPlan, { tool: 'report' }>, subject: string) {
    const d = (DATASETS as Record<string, (typeof DATASETS)[keyof typeof DATASETS] | undefined>)[plan.dataset];
    if (!d || !datasetAvailable(t, d)) return null;
    const v = visibleParts(t, d);
    if (!plan.measures.every((m) => v.measures.some((x) => x.key === m)) || !plan.groupBy.every((g) => v.dimensions.some((x) => x.key === g))) return null;
    let res: z.output<typeof ReportResult>;
    try {
      const query = ReportQuery.parse({ dataset: d.key, measures: plan.measures, groupBy: plan.groupBy.map((field) => ({ field })), ...(plan.filter.trim() ? { filter: plan.filter } : {}), period: { preset: plan.period }, limit: ROWS });
      res = await this.reports.runQuery(t, query);
    } catch (e) {
      if (e instanceof ProblemError || e instanceof zod.ZodError) return null;
      throw e;
    }
    const s = res.sections[0];
    if (!s) return null;
    const dims = s.columns.filter((c) => c.kind === 'dimension');
    const measures = s.columns.filter((c) => c.kind === 'measure');
    const metrics: Record<string, PacketMetric> = {};
    const unit = (type: string): NonNullable<PacketMetric['unit']> => (type === 'money' ? 'money' : type === 'percent' ? 'percent' : type === 'seconds' ? 'seconds' : type === 'hours' ? 'hours' : 'count');
    const name = (key: string) => key.replace(/([A-Z])/g, ' $1').toLowerCase();
    s.rows.forEach((r, i) => {
      const label = r.labels.map((l, j) => l ?? r.keys[j] ?? '–').join(' / ');
      measures.forEach((m, j) => {
        const value = r.values[j] ?? null;
        metrics[`r${String(i + 1)}_${m.key}`] = { label: cleanText(maskPii(`${label ? `${label} — ` : ''}${name(m.key)}`), 140).text, value, unit: unit(m.type) };
      });
    });
    if (dims.length > 0) measures.forEach((m, j) => { metrics[`total_${m.key}`] = { label: `total — ${name(m.key)}`, value: s.totals[j] ?? null, unit: unit(m.type) }; });
    const table = {
      columns: s.columns.map((c) => ({ key: c.key, label: c.labelKey, type: c.type })),
      rows: s.rows.map((r) => [...r.labels.map((l, j) => l ?? r.keys[j] ?? null), ...r.values]),
    };
    const packet: Packet = { subject, metrics, items: [], truncated: s.truncated ? 1 : 0 };
    return { packet, table, count: s.rows.length };
  }

  /** A record list with the caller's read predicate and field policies (the list endpoints' own engine). */
  private async runRecords(t: TenantRequestContext, plan: Extract<ParsedPlan, { tool: 'records' }>, subject: string, allowed: readonly string[]) {
    if (!allowed.includes(plan.type)) return null;
    const query = { ...(plan.filter.trim() ? { q: plan.filter } : {}), ...(plan.sort.trim() ? { sort: plan.sort } : {}), limit: String(plan.limit), count: 'true' };
    let page: { data: Record<string, unknown>[]; meta?: { total: number } };
    try {
      page = plan.type === 'task' ? await this.taskList.list(t, query) : await this.crm.list(t, plan.type, query);
    } catch (e) {
      if (e instanceof ProblemError) return null;
      throw e;
    }
    const items: PacketItem[] = page.data.flatMap((r) => {
      const id = typeof r.id === 'string' ? r.id : null;
      if (!id) return [];
      const title = r[TITLE[plan.type]];
      return [{ id: `${plan.type}:${id}`, type: plan.type, recordId: id, title: typeof title === 'string' ? cleanText(maskPii(title), 140).text : '–' }];
    });
    const total = page.meta?.total ?? items.length;
    return { packet: { subject, metrics: { count: { label: 'records found', value: total, unit: 'count' as const } }, items, truncated: Math.max(0, total - items.length) } satisfies Packet, table: null, count: total };
  }

  private async finish(t: TenantRequestContext, question: string, status: Status, plan: Answer['plan'], table: Answer['table'], result: Result, rows: number): Promise<Answer> {
    const [h] = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ id: string }>(sql`
      INSERT INTO ai_query_history (tenant_id, user_id, question, plan, status, row_count)
      VALUES (${t.tenant.id}, ${t.principal.userId}, ${question}, ${plan ? JSON.stringify(plan) : null}::jsonb, ${status}, ${rows}) RETURNING id`)).rows);
    return { id: h?.id ?? null, question, status, plan, table, result };
  }

  // ------------------------------------------------------------------ history (AIQ-04)
  async history(t: TenantRequestContext) {
    authorize(t, 'ai_assistant.query', 'read');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const days = Number((await settingValue(tx, 'ai_assistant.settings')).queryHistoryDays);
      const rows = (await tx.execute<{ id: string; question: string; status: Status; row_count: number; created_at: string }>(sql`
        SELECT id, question, status, row_count, created_at FROM ai_query_history
        WHERE created_at >= now() - make_interval(days => ${days}) ORDER BY created_at DESC, id DESC LIMIT 100`)).rows;
      return { data: rows.map((r) => ({ id: r.id, question: r.question, status: r.status, rowCount: r.row_count, createdAt: new Date(r.created_at).toISOString() })), retentionDays: days };
    });
  }

  async forget(t: TenantRequestContext, id: string | null): Promise<void> {
    authorize(t, 'ai_assistant.query', 'read');
    if (id !== null && !/^[0-9a-f-]{36}$/i.test(id)) throw new ProblemError('NOT_FOUND');
    await this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await tx.execute(sql`DELETE FROM ai_query_history WHERE ${id === null ? sql`TRUE` : sql`id = ${id}`}`);
      if (id !== null && (r.rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
    });
  }
}
