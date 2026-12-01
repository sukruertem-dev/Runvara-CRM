import { Inject, Injectable } from '@nestjs/common';
import { can } from '@flexa/authz';
import { cleanText, maskPii, type Packet, type PacketItem, type PacketMetric } from '@flexa/ai-gateway';
import type { AiReportListResponse, AiReportRequest, AiReportRunView, AiReportSubjects, AiResult, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { randomUUID } from 'node:crypto';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { hiddenFields, uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { ReportsService } from '../reports/reports.service';
import { taskReadPredicate } from '../tasks/tasks.service';
import { settingValue } from '../telephony/settings';
import { AiService, authzHash } from './ai.service';
import { decimal, fitsCaller, num, reportQuery, rowOf } from './collector';
import { readableNote, readableRecord } from './readable';

// The person report (AIR-01…06, 09–11, docs/p12-plan.md §10). Gathered with the requester's rights and narrowed to the
// subject: a manager does not see, through a report, what they could not open themselves. A report about someone else
// is written to the subject's transparency log. Every generation is a version; opening one checks its sources again.

type Request = z.output<typeof AiReportRequest>;
type Scope = Request['scope'][number];
type Detail = Request['detail'];
type Result = z.output<typeof AiResult>;
type RunView = z.output<typeof AiReportRunView>;
type Person = { id: string; displayName: string };
type RunRow = {
  id: string; report_id: string; version: number; subject_user_id: string; subject_name: string | null; period_from: string; period_until: string;
  scope: Scope[]; detail: Detail; content: Result; created_at: string;
};
type Params = { subject: Person; from: string; until: string; scope: Scope[]; detail: Detail };

const LIMITS: Record<Detail, { items: number; notes: number }> = { brief: { items: 5, notes: 5 }, standard: { items: 10, notes: 15 }, detailed: { items: 20, notes: 30 } };
/** AIR-06: a note is quoted, never copied whole. */
const QUOTE_CHARS = 280;
const LABELS: Record<'tr' | 'en', Record<string, string>> = {
  tr: {
    open_tasks: 'Açık görevler', overdue_tasks: 'Geciken görevler', closed_tasks: 'Dönemde kapanan görevler', notes_written: 'Dönemde yazılan notlar',
    open_opps: 'Açık fırsatlar', pipeline: 'Açık fırsat tutarı', stale_opps: 'Dokunulmamış fırsatlar', won_count: 'Dönemde kazanılan fırsatlar', won_amount: 'Kazanılan tutar',
    orders: 'Dönemdeki siparişler', revenue: 'Dönemdeki ciro', calls: 'Dönemdeki çağrılar', answered: 'Cevaplanan çağrılar', aht: 'Ortalama görüşme süresi', talk_hours: 'Toplam konuşma',
  },
  en: {
    open_tasks: 'Open tasks', overdue_tasks: 'Overdue tasks', closed_tasks: 'Tasks closed in the period', notes_written: 'Notes written in the period',
    open_opps: 'Open opportunities', pipeline: 'Open pipeline value', stale_opps: 'Untouched opportunities', won_count: 'Opportunities won in the period', won_amount: 'Amount won',
    orders: 'Orders in the period', revenue: 'Revenue in the period', calls: 'Calls in the period', answered: 'Calls answered', aht: 'Average handling time', talk_hours: 'Talk time',
  },
};

function sectionsFor(scope: readonly Scope[]): string[] {
  return [
    'summary',
    ...(scope.includes('tasks') ? ['completed', 'pending'] : []),
    ...(scope.includes('notes') ? ['notes'] : []),
    ...(scope.includes('sales') ? ['sales'] : []),
    ...(scope.includes('calls') ? ['calls'] : []),
    'risks', 'suggestions',
  ];
}

const days = (from: string, until: string): number => Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

@Injectable()
export class AiReportService {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly ai: AiService, private readonly reports: ReportsService) {}

  // ------------------------------------------------------------------ who may be reported on (AIR-03, AIR-10)
  private async policy(tx: Db): Promise<{ maxDays: number; scopes: Scope[] }> {
    const s = await settingValue(tx, 'ai_assistant.settings');
    return { maxDays: Number(s.personReportMaxDays), scopes: s.personReportScopes as Scope[] };
  }

  /** Others the caller may report on: everyone (scope all), the people they manage (team, managed_teams_only), none. */
  private othersScope(t: TenantRequestContext): { allowed: false } | { allowed: true; ids: readonly string[] | null } {
    const d = can(t.authz, 'ai_assistant.report.other');
    if (!d.allow) return { allowed: false };
    return { allowed: true, ids: d.grant.scope === 'all' ? null : t.access.managedMemberIds };
  }

  async subjects(t: TenantRequestContext): Promise<z.output<typeof AiReportSubjects>> {
    authorize(t, 'ai_assistant.report.own');
    const others = this.othersScope(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const p = await this.policy(tx);
      const filter = !others.allowed ? sql`m.user_id = ${t.principal.userId}`
        : others.ids === null ? sql`TRUE` : sql`(m.user_id = ${t.principal.userId} OR m.user_id = ANY(${uuidArray(others.ids)}))`;
      const rows = (await tx.execute<{ id: string; display_name: string }>(sql`
        SELECT u.id, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.status = 'active' AND ${filter} ORDER BY (u.id = ${t.principal.userId}) DESC, u.display_name, u.id LIMIT 1000`)).rows;
      return { data: rows.map((r) => ({ id: r.id, displayName: r.display_name })), maxDays: p.maxDays, scopes: p.scopes, others: others.allowed };
    });
  }

  /** The subject, when the caller may report on them; otherwise they do not exist for the caller (404). */
  private async subject(tx: Db, t: TenantRequestContext, id: string): Promise<Person> {
    if (id === t.principal.userId) authorize(t, 'ai_assistant.report.own');
    else {
      authorize(t, 'ai_assistant.report.own');
      const d = can(t.authz, 'ai_assistant.report.other');
      // The person-report policy off (AIR-10) is a refusal of the action; no grant at all is too.
      if (!d.allow) throw new ProblemError('FORBIDDEN', d.reason === 'policy_disabled' ? 'person reports are turned off in this workspace' : 'you may report on yourself only');
      const others = this.othersScope(t);
      if (!others.allowed || (others.ids !== null && !others.ids.includes(id))) throw new ProblemError('NOT_FOUND');
    }
    const [u] = (await tx.execute<{ id: string; display_name: string }>(sql`
      SELECT u.id, u.display_name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.user_id = ${id} AND m.status = 'active'`)).rows;
    if (!u) throw new ProblemError('NOT_FOUND');
    return { id: u.id, displayName: u.display_name };
  }

  private async checked(t: TenantRequestContext, body: Pick<Request, 'subjectUserId' | 'from' | 'until' | 'scope' | 'detail'>): Promise<Params> {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const subject = await this.subject(tx, t, body.subjectUserId);
      const p = await this.policy(tx);
      if (days(body.from, body.until) > p.maxDays) throw new ProblemError('VALIDATION_FAILED', `the period may be at most ${String(p.maxDays)} days`);
      const outside = body.scope.filter((s) => !p.scopes.includes(s));
      if (outside.length) throw new ProblemError('VALIDATION_FAILED', `not allowed by the workspace policy: ${outside.join(', ')}`);
      return { subject, from: body.from, until: body.until, scope: [...body.scope], detail: body.detail };
    });
  }

  // ------------------------------------------------------------------ producing
  async create(t: TenantRequestContext, body: Request, ip: string | null): Promise<RunView> {
    const params = await this.checked(t, body);
    return this.generate(t, params, randomUUID(), 1, ip, false);
  }

  /** AIR-11: the same parameters again, a new version; the rights and the policy are those of now. */
  async regenerate(t: TenantRequestContext, id: string, ip: string | null): Promise<RunView> {
    authorize(t, 'ai_assistant.report.own');
    const run = await this.row(t, id);
    const params = await this.checked(t, { subjectUserId: run.subject_user_id, from: run.period_from, until: run.period_until, scope: run.scope, detail: run.detail });
    const [v] = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<{ v: number }>(sql`
      SELECT COALESCE(max(version), 0)::int AS v FROM ai_report_runs WHERE report_id = ${run.report_id}`)).rows);
    return this.generate(t, params, run.report_id, (v?.v ?? 0) + 1, ip, true);
  }

  private async generate(t: TenantRequestContext, p: Params, reportId: string, version: number, ip: string | null, fresh: boolean): Promise<RunView> {
    const language = await this.ai.language(t);
    const packet = await this.collect(t, language, p);
    const self = p.subject.id === t.principal.userId;
    const result = await this.ai.narrate(t, 'report', packet, {
      task: `a report on one person's work over a period${self ? ' (their own report)' : ''}; the suggestions section holds suggestions only, worded as such`,
      sections: sectionsFor(p.scope),
    }, { subject: p.subject.id, from: p.from, until: p.until, scope: p.scope, detail: p.detail }, { fresh });
    const scopes = `{${p.scope.join(',')}}`;
    const id = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [r] = (await tx.execute<{ id: string }>(sql`
        INSERT INTO ai_report_runs (tenant_id, report_id, version, requested_by, subject_user_id, period_from, period_until, scope, detail, authz_hash, model_key, model_version, content)
        VALUES (${t.tenant.id}, ${reportId}, ${version}, ${t.principal.userId}, ${p.subject.id}, ${p.from}::date, ${p.until}::date, ${scopes}::text[], ${p.detail},
          ${authzHash(t)}, ${result.model?.key ?? null}, ${result.model?.version ?? null}, ${JSON.stringify(result)}::jsonb)
        RETURNING id`)).rows;
      if (!r) throw new Error('the report was not stored');
      if (!self) {
        // AIR-09: the person learns that a report was made about them, by whom, for which period and scope.
        await tx.execute(sql`INSERT INTO ai_transparency_log (tenant_id, subject_user_id, requested_by, run_id, period_from, period_until, scope)
          VALUES (${t.tenant.id}, ${p.subject.id}, ${t.principal.userId}, ${r.id}, ${p.from}::date, ${p.until}::date, ${scopes}::text[])`);
        await audit(tx, t.tenant.id, { action: 'ai.person_report', actorId: t.principal.userId, targetType: 'user', targetId: p.subject.id, ip, details: { from: p.from, until: p.until, scope: p.scope, version } });
      }
      await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, actor, payload, correlation_id)
        VALUES (${t.tenant.id}, 'ai.report.generated', ${JSON.stringify({ type: 'user', id: t.principal.userId })}::jsonb,
          ${JSON.stringify({ runId: r.id, reportId, version, subjectUserId: p.subject.id, self })}::jsonb, gen_random_uuid())`);
      return r.id;
    });
    return this.get(t, id);
  }

  /** The report's packet: figures from the engine for the subject's row, records the requester may open (AIR-04). */
  private async collect(t: TenantRequestContext, language: 'tr' | 'en', p: Params): Promise<Packet> {
    const L = LABELS[language];
    const limit = LIMITS[p.detail];
    const metrics: Record<string, PacketMetric> = {};
    const put = (key: string, value: PacketMetric['value'], unit: PacketMetric['unit']) => { metrics[key] = { label: L[key] ?? key, value, ...(unit ? { unit } : {}) }; };
    const has = (s: Scope) => p.scope.includes(s);
    const amounts = (dataset: 'opportunities' | 'orders', m: string) => fitsCaller(t, reportQuery(dataset, [m], 'owner'));
    const wanted = [
      ...(has('tasks') ? [
        { key: 'tasksNow', query: reportQuery('tasks', ['open', 'overdue'], 'person'), current: true },
        { key: 'tasksClosed', query: reportQuery('tasks', ['closed'], 'person', { dateField: 'closed' }), current: false },
      ] : []),
      ...(has('sales') ? [
        { key: 'oppNow', query: reportQuery('opportunities', ['open', 'stale', ...(amounts('opportunities', 'pipelineValue') ? ['pipelineValue'] : [])], 'owner'), current: true },
        { key: 'oppWon', query: reportQuery('opportunities', ['wonCount', ...(amounts('opportunities', 'wonAmount') ? ['wonAmount'] : [])], 'owner', { dateField: 'closed' }), current: false },
        { key: 'orders', query: reportQuery('orders', ['count', 'revenue'], 'owner'), current: false },
      ] : []),
      ...(has('calls') ? [{ key: 'calls', query: reportQuery('calls', ['count', 'answered', 'ahtSec', 'talkHours'], 'agent'), current: false }] : []),
    ].filter((w) => fitsCaller(t, w.query));
    const result = wanted.length ? await this.reports.runSections(t, wanted, { from: p.from, until: p.until }, { live: true, only: p.subject.id }) : null;
    const sec = (k: string) => rowOf(result?.sections.find((s) => s.key === k), p.subject.id);
    const got = (k: string) => wanted.some((w) => w.key === k);
    if (got('tasksNow')) { put('open_tasks', num(sec('tasksNow').open), 'count'); put('overdue_tasks', num(sec('tasksNow').overdue), 'count'); }
    if (got('tasksClosed')) put('closed_tasks', num(sec('tasksClosed').closed), 'count');
    if (got('oppNow')) {
      const o = sec('oppNow');
      put('open_opps', num(o.open), 'count');
      put('stale_opps', num(o.stale), 'count');
      if (amounts('opportunities', 'pipelineValue')) put('pipeline', decimal(o.pipelineValue), 'money');
    }
    if (got('oppWon')) {
      const w = sec('oppWon');
      put('won_count', num(w.wonCount), 'count');
      if (amounts('opportunities', 'wonAmount')) put('won_amount', decimal(w.wonAmount), 'money');
    }
    if (got('orders')) { put('orders', num(sec('orders').count), 'count'); put('revenue', decimal(sec('orders').revenue), 'money'); }
    if (got('calls')) {
      const c = sec('calls');
      put('calls', num(c.count), 'count');
      put('answered', num(c.answered), 'count');
      put('aht', c.ahtSec === null || c.ahtSec === undefined ? null : Math.round(Number(c.ahtSec)), 'seconds');
      put('talk_hours', c.talkHours === null || c.talkHours === undefined ? 0 : Math.round(Number(c.talkHours) * 10) / 10, 'hours');
    }

    const tz = t.tenant.timezone;
    const start = sql`((${p.from}::date)::timestamp AT TIME ZONE ${tz})`;
    const end = sql`((${p.until}::date + 1)::timestamp AT TIME ZONE ${tz})`;
    const items: PacketItem[] = [];
    let truncated = 0;
    await this.db.withTenant(dbCtx(t), async (tx) => {
      if (has('tasks')) {
        const pred = await taskReadPredicate(tx, t);
        const whose = sql`COALESCE(t.assignee_user_id, t.owner_user_id) = ${p.subject.id} AND t.deleted_at IS NULL AND ${pred}`;
        const from = sql`tasks t JOIN statuses s ON s.tenant_id = t.tenant_id AND s.id = t.status_id`;
        const done = sql`${whose} AND t.closed_at >= ${start} AND t.closed_at < ${end}`;
        const open = sql`${whose} AND t.closed_at IS NULL`;
        const closed = (await tx.execute<{ id: string; title: string; closed_at: string }>(sql`
          SELECT t.id, t.title, t.closed_at FROM ${from} WHERE ${done} ORDER BY t.closed_at DESC, t.id LIMIT ${limit.items}`)).rows;
        const pending = (await tx.execute<{ id: string; title: string; due_at: string | null }>(sql`
          SELECT t.id, t.title, t.due_at FROM ${from} WHERE ${open} ORDER BY t.due_at NULLS LAST, t.priority DESC, t.id LIMIT ${limit.items}`)).rows;
        const [n] = (await tx.execute<{ done: number; open: number }>(sql`
          SELECT (SELECT count(*) FROM ${from} WHERE ${done})::int AS done, (SELECT count(*) FROM ${from} WHERE ${open})::int AS open`)).rows;
        truncated += Math.max(0, (n?.done ?? 0) - closed.length) + Math.max(0, (n?.open ?? 0) - pending.length);
        const now = Date.now();
        for (const r of closed) items.push({ id: `task:${r.id}`, type: 'task', recordId: r.id, title: cleanText(r.title, 140).text, fields: { state: 'completed', closed: new Date(r.closed_at).toISOString().slice(0, 10) } });
        for (const r of pending) {
          items.push({
            id: `task:${r.id}`, type: 'task', recordId: r.id, title: cleanText(r.title, 140).text,
            fields: { state: 'open', due: r.due_at ? new Date(r.due_at).toISOString().slice(0, 10) : null, overdue: r.due_at !== null && new Date(r.due_at).getTime() < now },
          });
        }
      }
      if (has('notes')) {
        // The subject's notes in the period on records the requester may open. Private notes: only when the subject is
        // the requester (AIR-05). Quoted short and masked (AIR-06); a mention in them is plain text here (AIN-04).
        const readable = await readableNote(tx, t, sql`n`);
        const where = sql`n.author_id = ${p.subject.id} AND n.created_at >= ${start} AND n.created_at < ${end} AND ${readable}
          AND (n.visibility = 'standard' OR n.author_id = ${t.principal.userId})`;
        const notes = (await tx.execute<{ id: string; related_type: string; related_id: string; body_text: string; created_at: string }>(sql`
          SELECT n.id, n.related_type, n.related_id, n.body_text, n.created_at FROM notes n WHERE ${where} ORDER BY n.created_at DESC, n.id LIMIT ${limit.notes}`)).rows;
        const [c] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM notes n WHERE ${where}`)).rows;
        const total = c?.n ?? 0;
        put('notes_written', total, 'count');
        truncated += Math.max(0, total - notes.length);
        for (const r of notes) {
          items.push({
            id: `note:${r.id}`, type: 'note', recordId: r.id, title: maskPii(cleanText(r.body_text.replace(/\s+/g, ' '), QUOTE_CHARS).text),
            link: { type: r.related_type, id: r.related_id }, fields: { on: r.related_type, date: new Date(r.created_at).toISOString().slice(0, 10) },
          });
        }
      }
      // Field-level security: an opportunity whose name is hidden from the requester is not listed (figures stay).
      const oppHidden = hiddenFields(t, 'opportunity');
      if (has('sales') && t.authz.enabledModules.has('sales_b2b') && !oppHidden.has('name')) {
        const readable = await readableRecord(tx, t, sql`'opportunity'`, sql`o.id`);
        const where = sql`o.owner_user_id = ${p.subject.id} AND o.deleted_at IS NULL AND o.closed_at IS NULL AND ${readable}`;
        const opps = (await tx.execute<{ id: string; name: string; expected_close: string | null }>(sql`
          SELECT o.id, o.name, to_char(o.expected_close, 'YYYY-MM-DD') AS expected_close FROM opportunities o WHERE ${where}
          ORDER BY o.expected_close NULLS LAST, o.id LIMIT ${limit.items}`)).rows;
        const [c] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM opportunities o WHERE ${where}`)).rows;
        truncated += Math.max(0, (c?.n ?? 0) - opps.length);
        for (const o of opps) items.push({ id: `opportunity:${o.id}`, type: 'opportunity', recordId: o.id, title: cleanText(o.name, 140).text, fields: { expectedClose: oppHidden.has('expectedClose') ? null : o.expected_close } });
      }
    });
    return { subject: `${maskPii(p.subject.displayName)} · ${p.from} – ${p.until}`, metrics, items, truncated };
  }

  // ------------------------------------------------------------------ reading
  private async row(t: TenantRequestContext, id: string): Promise<RunRow> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ProblemError('NOT_FOUND');
    const [r] = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<RunRow>(sql`
      SELECT r.id, r.report_id, r.version, r.subject_user_id, u.display_name AS subject_name, to_char(r.period_from, 'YYYY-MM-DD') AS period_from,
        to_char(r.period_until, 'YYYY-MM-DD') AS period_until, r.scope, r.detail, r.content, r.created_at
      FROM ai_report_runs r LEFT JOIN users u ON u.id = r.subject_user_id WHERE r.id = ${id}`)).rows);
    // Another person's run (the table's policy hides it too) does not exist for the caller.
    if (!r) throw new ProblemError('NOT_FOUND');
    return r;
  }

  /** One version, with the sources the caller can no longer open taken out, and the narrative items resting only on
   *  them (AIR-11). The figures stay: they were the engine's under the rights of that moment. */
  async get(t: TenantRequestContext, id: string): Promise<RunView> {
    authorize(t, 'ai_assistant.report.own');
    const r = await this.row(t, id);
    const items = r.content.packet.items;
    const records = items.filter((i) => i.type !== 'note' && i.type !== 'person' && i.type !== 'target');
    const notes = items.filter((i) => i.type === 'note');
    const { okRecords, okNotes, versions } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const recordOk = records.length ? (await tx.execute<{ id: string }>(sql`
        SELECT x.id::text AS id FROM unnest(${`{${records.map((i) => i.type).join(',')}}`}::text[], ${uuidArray(records.map((i) => i.recordId))}) AS x(type, id)
        WHERE ${await readableRecord(tx, t, sql`x.type`, sql`x.id`)}`)).rows.map((x) => x.id) : [];
      const noteOk = notes.length ? (await tx.execute<{ id: string }>(sql`
        SELECT n.id::text AS id FROM notes n WHERE n.id = ANY(${uuidArray(notes.map((i) => i.recordId))}) AND ${await readableNote(tx, t, sql`n`)}`)).rows.map((x) => x.id) : [];
      const v = (await tx.execute<{ id: string; version: number; created_at: string }>(sql`
        SELECT id, version, created_at FROM ai_report_runs WHERE report_id = ${r.report_id} ORDER BY version DESC`)).rows;
      return { okRecords: new Set(recordOk), okNotes: new Set(noteOk), versions: v };
    });
    const gone = new Set(items.filter((i) => (i.type === 'note' ? !okNotes.has(i.recordId) : records.includes(i) && !okRecords.has(i.recordId))).map((i) => i.id));
    const narrative = r.content.narrative === null ? null : {
      sections: r.content.narrative.sections
        .map((s) => ({ key: s.key, items: s.items.filter((i) => !i.sources.some((src) => gone.has(src))) }))
        .filter((s) => s.items.length > 0),
    };
    return {
      id: r.id, reportId: r.report_id, version: r.version, subject: { id: r.subject_user_id, displayName: r.subject_name ?? '' },
      period: { from: r.period_from, until: r.period_until }, scope: r.scope, detail: r.detail, createdAt: new Date(r.created_at).toISOString(),
      result: { ...r.content, narrative, packet: { ...r.content.packet, items: items.filter((i) => !gone.has(i.id)) } },
      hidden: gone.size,
      versions: versions.map((v) => ({ id: v.id, version: v.version, createdAt: new Date(v.created_at).toISOString() })),
    };
  }

  /** The caller's reports, the latest version of each. */
  async list(t: TenantRequestContext): Promise<z.output<typeof AiReportListResponse>> {
    authorize(t, 'ai_assistant.report.own');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<Omit<RunRow, 'content' | 'detail'>>(sql`
        SELECT DISTINCT ON (r.report_id) r.id, r.report_id, r.version, r.subject_user_id, u.display_name AS subject_name,
          to_char(r.period_from, 'YYYY-MM-DD') AS period_from, to_char(r.period_until, 'YYYY-MM-DD') AS period_until, r.scope, r.created_at
        FROM ai_report_runs r LEFT JOIN users u ON u.id = r.subject_user_id ORDER BY r.report_id, r.version DESC`)).rows;
      rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      return {
        data: rows.slice(0, 200).map((r) => ({
          id: r.id, reportId: r.report_id, version: r.version, subject: { id: r.subject_user_id, displayName: r.subject_name ?? '' },
          period: { from: r.period_from, until: r.period_until }, scope: r.scope, createdAt: new Date(r.created_at).toISOString(),
        })),
      };
    });
  }

  /** AIR-09: what others produced about the caller; who, when, period and scope — never the content. */
  async aboutMe(t: TenantRequestContext) {
    authorize(t, 'ai_assistant.transparency.read', 'read');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<{ id: string; requested_by: string; name: string | null; period_from: string; period_until: string; scope: Scope[]; created_at: string }>(sql`
        SELECT l.id, l.requested_by, u.display_name AS name, to_char(l.period_from, 'YYYY-MM-DD') AS period_from, to_char(l.period_until, 'YYYY-MM-DD') AS period_until,
          l.scope, l.created_at
        FROM ai_transparency_log l LEFT JOIN users u ON u.id = l.requested_by WHERE l.subject_user_id = ${t.principal.userId}
        ORDER BY l.created_at DESC, l.id DESC LIMIT 500`)).rows;
      return {
        data: rows.map((r) => ({
          id: r.id, requestedBy: { id: r.requested_by, displayName: r.name ?? '' }, period: { from: r.period_from, until: r.period_until }, scope: r.scope,
          createdAt: new Date(r.created_at).toISOString(),
        })),
      };
    });
  }
}
