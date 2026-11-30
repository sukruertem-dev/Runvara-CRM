import { Inject, Injectable, Logger } from '@nestjs/common';
import { can, permissionScope } from '@flexa/authz';
import type { ApiEnv } from '@flexa/config';
import { reportLabel, SavedReportDefinition, type ReportResult, type ReportScheduleInput, type SavedReportCreate, type SavedReportPatch, type z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { authorize } from '../../common/authorize';
import { buildTenantContext } from '../../common/guards';
import { ProblemError } from '../../common/problem';
import { uuidArray } from '../../common/record-access';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB, ENV, MAILER, type Mailer } from '../../infra/tokens';
import { exportPolicy, exportRefusal, reportCsv, rowsOf, watermark, type Locale } from './report-export';
import { ReportsService } from './reports.service';

// Saved and scheduled reports (docs/p11-plan.md §10, MGR-06). A saved report is a definition: whoever opens it gets
// their own data. A schedule sends it to each recipient computed with that recipient's own context (roles,
// segments, teams, record scope; ADR-0028 §7); whoever may not see reports is skipped and the reason kept.

type Result = z.output<typeof ReportResult>;
type Definition = z.output<typeof SavedReportDefinition>;
type ScheduleIn = z.output<typeof ReportScheduleInput>;

type SavedRow = {
  id: string; name: string; description: string; definition: unknown; visibility: 'private' | 'shared'; owner_user_id: string; owner_name: string;
  version: number; created_at: Date | string; updated_at: Date | string;
  s_id: string | null; frequency: 'daily' | 'weekly' | 'monthly' | null; hour: number | null; weekday: number | null; day_of_month: number | null;
  timezone: string | null; recipients: string[] | null; format: 'summary' | 'csv' | null; active: boolean | null; next_run_at: Date | string | null; last_run_at: Date | string | null;
};
type ScheduleRow = { id: string; report_id: string; frequency: 'daily' | 'weekly' | 'monthly'; hour: number; weekday: number | null; day_of_month: number | null; timezone: string; recipients: string[]; format: 'summary' | 'csv'; next_run_at: Date | string };

const iso = (v: Date | string): string => new Date(v).toISOString();
const MAX_SECTIONS = 12;
const MAX_LINES = 10;

// ---------------------------------------------------------------- next run
/** Offset of a time zone at an instant, in ms (local = utc + offset). */
function offsetAt(tz: string, at: number): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - at;
}
/** The instant of a local wall time in a time zone. */
function zoned(y: number, m: number, d: number, hour: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, hour);
  const first = guess - offsetAt(tz, guess);
  return guess - offsetAt(tz, first);
}

/** The first run strictly after `after`: daily at the hour, weekly on the ISO weekday, monthly on the day. */
export function nextRun(s: { frequency: 'daily' | 'weekly' | 'monthly'; hour: number; weekday: number | null; dayOfMonth: number | null; timezone: string }, after: Date): Date {
  const local = new Date(after.getTime() + offsetAt(s.timezone, after.getTime()));
  for (let i = 0; i <= 62; i += 1) {
    const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i));
    const isoWeekday = ((day.getUTCDay() + 6) % 7) + 1;
    if (s.frequency === 'weekly' && isoWeekday !== s.weekday) continue;
    if (s.frequency === 'monthly' && day.getUTCDate() !== s.dayOfMonth) continue;
    const at = zoned(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), s.hour, s.timezone);
    if (at > after.getTime()) return new Date(at);
  }
  throw new Error('no next run within two months');
}

function validZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// ---------------------------------------------------------------- mail text
function formatValue(v: number | string | null, type: string, locale: Locale, currency: string): string {
  if (v === null) return '–';
  const n = typeof v === 'string' ? Number(v) : v;
  const nf = (o: Intl.NumberFormatOptions = {}) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1, ...o }).format(n);
  switch (type) {
    case 'money': return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
    case 'percent': return locale === 'en-US' ? `${nf()}%` : `%${nf()}`;
    case 'hours': return `${nf()} ${locale === 'en-US' ? 'h' : 'sa'}`;
    case 'days': return `${nf()} ${locale === 'en-US' ? 'd' : 'gün'}`;
    case 'seconds': return `${nf({ maximumFractionDigits: 0 })} ${locale === 'en-US' ? 's' : 'sn'}`;
    default: return nf();
  }
}

/** The e-mail lines of a result: per section the first rows, "dimension: measure value · …". */
export function mailSections(r: Result, locale: Locale): { title: string; lines: string[]; more: number }[] {
  return r.sections.slice(0, MAX_SECTIONS).map((s) => {
    const dims = s.columns.filter((c) => c.kind === 'dimension');
    const measures = s.columns.filter((c) => c.kind === 'measure').slice(0, 3);
    const line = (keys: (string | null)[], labels: (string | null)[], values: (number | string | null)[]): string => {
      const vals = measures.map((m, i) => `${reportLabel(m.labelKey, locale)} ${formatValue(values[i] ?? null, m.type, locale, r.currency)}`).join(' · ');
      if (dims.length === 0) return vals;
      const names = keys.map((k, i) => labels[i] ?? (k === null ? reportLabel('report.enum.none', locale) : reportLabel(`report.enum.${k}`, locale, k)));
      return `${names.join(' · ')}: ${vals}`;
    };
    const lines = s.rows.slice(0, MAX_LINES).map((row) => line(row.keys, row.labels, row.values));
    return { title: reportLabel(s.titleKey, locale), lines, more: Math.max(0, s.rows.length - MAX_LINES) + (s.truncated ? 1 : 0) };
  });
}

const periodText = (r: Result, locale: Locale): string => {
  const f = (d: string) => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(`${d}T00:00:00Z`));
  return `${f(r.period.from)} – ${f(r.period.until)}`;
};

@Injectable()
export class SavedReportsService {
  private readonly log = new Logger('report-schedules');

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(MAILER) private readonly mailer: Mailer,
    @Inject(ENV) private readonly env: ApiEnv,
    private readonly reports: ReportsService,
  ) {}

  // ------------------------------------------------------------------ saved reports
  private canEdit(t: TenantRequestContext, ownerId: string): boolean {
    return ownerId === t.principal.userId || permissionScope(t.authz, 'reports.builder.use').kind === 'all';
  }

  private async load(tx: Db, t: TenantRequestContext, where: ReturnType<typeof sql>): Promise<SavedRow[]> {
    return (await tx.execute<SavedRow>(sql`
      SELECT sr.id, sr.name, sr.description, sr.definition, sr.visibility, sr.owner_user_id, u.display_name AS owner_name, sr.version, sr.created_at, sr.updated_at,
        s.id AS s_id, s.frequency, s.hour, s.weekday, s.day_of_month, s.timezone, s.recipients, s.format, s.active, s.next_run_at, s.last_run_at
      FROM saved_reports sr JOIN users u ON u.id = sr.owner_user_id LEFT JOIN report_schedules s ON s.report_id = sr.id
      WHERE (sr.owner_user_id = ${t.principal.userId} OR sr.visibility = 'shared') AND ${where}
      ORDER BY sr.updated_at DESC LIMIT 200`)).rows;
  }

  private async view(tx: Db, t: TenantRequestContext, r: SavedRow) {
    let schedule = null;
    if (r.s_id && r.frequency && r.timezone && r.recipients && r.format && r.next_run_at && r.hour !== null) {
      const names = (await tx.execute<{ id: string; display_name: string }>(sql`SELECT id, display_name FROM users WHERE id = ANY(${uuidArray(r.recipients)})`)).rows;
      schedule = {
        id: r.s_id, frequency: r.frequency, hour: r.hour, weekday: r.weekday, dayOfMonth: r.day_of_month, timezone: r.timezone,
        recipients: r.recipients.map((id) => ({ id, displayName: names.find((n) => n.id === id)?.display_name ?? '' })),
        format: r.format, active: r.active ?? false, nextRunAt: iso(r.next_run_at), lastRunAt: r.last_run_at ? iso(r.last_run_at) : null,
      };
    }
    return {
      id: r.id, name: r.name, description: r.description, definition: SavedReportDefinition.parse(r.definition), visibility: r.visibility,
      owner: { id: r.owner_user_id, displayName: r.owner_name }, canEdit: this.canEdit(t, r.owner_user_id), schedule,
      version: r.version, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
  }

  async list(t: TenantRequestContext) {
    authorize(t, 'reports.view', 'read');
    return this.db.withTenant(dbCtx(t), async (tx) => ({ data: await Promise.all((await this.load(tx, t, sql`TRUE`)).map((r) => this.view(tx, t, r))) }));
  }

  /** A saved report the caller may see (own or shared); 404 otherwise. */
  async get(t: TenantRequestContext, id: string) {
    authorize(t, 'reports.view', 'read');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [r] = await this.load(tx, t, sql`sr.id = ${id}`);
      if (!r) throw new ProblemError('NOT_FOUND');
      return this.view(tx, t, r);
    });
  }

  private async editable(tx: Db, t: TenantRequestContext, id: string): Promise<SavedRow> {
    const [r] = await this.load(tx, t, sql`sr.id = ${id}`);
    if (!r) throw new ProblemError('NOT_FOUND');
    if (!this.canEdit(t, r.owner_user_id)) throw new ProblemError('FORBIDDEN');
    return r;
  }

  async create(t: TenantRequestContext, body: z.output<typeof SavedReportCreate>) {
    authorize(t, 'reports.view', 'read');
    await this.reports.validate(t, body.definition);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const [row] = (await tx.execute<{ id: string }>(sql`
        INSERT INTO saved_reports (tenant_id, owner_user_id, name, description, definition, visibility)
        VALUES (${t.tenant.id}, ${t.principal.userId}, ${body.name}, ${body.description}, ${JSON.stringify(body.definition)}::jsonb, ${body.visibility}) RETURNING id`)).rows;
      const [r] = await this.load(tx, t, sql`sr.id = ${row?.id ?? ''}::uuid`);
      if (!r) throw new Error('saved report vanished');
      return this.view(tx, t, r);
    });
  }

  async patch(t: TenantRequestContext, id: string, version: number, body: z.output<typeof SavedReportPatch>) {
    authorize(t, 'reports.view', 'read');
    if (body.definition) await this.reports.validate(t, body.definition);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const cur = await this.editable(tx, t, id);
      if (cur.version !== version) throw new ProblemError('PRECONDITION_FAILED');
      const updated = await tx.execute(sql`
        UPDATE saved_reports SET name = COALESCE(${body.name ?? null}, name), description = COALESCE(${body.description ?? null}, description),
          definition = COALESCE(${body.definition ? JSON.stringify(body.definition) : null}::jsonb, definition), visibility = COALESCE(${body.visibility ?? null}, visibility),
          version = version + 1
        WHERE id = ${id} AND version = ${version} RETURNING id`);
      // Another change committed between the read and this update: this one loses (412), never succeeds silently.
      if ((updated.rowCount ?? 0) === 0) throw new ProblemError('PRECONDITION_FAILED');
      const [r] = await this.load(tx, t, sql`sr.id = ${id}`);
      if (!r) throw new ProblemError('NOT_FOUND');
      return this.view(tx, t, r);
    });
  }

  async remove(t: TenantRequestContext, id: string): Promise<void> {
    authorize(t, 'reports.view', 'read');
    await this.db.withTenant(dbCtx(t), async (tx) => {
      await this.editable(tx, t, id);
      await tx.execute(sql`DELETE FROM saved_reports WHERE id = ${id}`);
    });
  }

  /** The saved report computed with the caller's own rights. */
  async result(t: TenantRequestContext, id: string): Promise<Result> {
    const r = await this.get(t, id);
    return this.reports.runDefinition(t, r.definition);
  }

  async definitionOf(t: TenantRequestContext, id: string): Promise<Definition> {
    return (await this.get(t, id)).definition;
  }

  // ------------------------------------------------------------------ schedules
  async putSchedule(t: TenantRequestContext, id: string, body: ScheduleIn) {
    authorize(t, 'reports.schedule.manage');
    const timezone = body.timezone ?? t.tenant.timezone;
    if (!validZone(timezone)) throw new ProblemError('VALIDATION_FAILED', 'unknown time zone');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.editable(tx, t, id);
      const active = (await tx.execute<{ user_id: string }>(sql`SELECT user_id FROM memberships WHERE user_id = ANY(${uuidArray(body.recipients)}) AND status = 'active'`)).rows;
      if (active.length !== body.recipients.length) throw new ProblemError('VALIDATION_FAILED', 'every recipient must be an active member of the workspace');
      const next = nextRun({ frequency: body.frequency, hour: body.hour, weekday: body.weekday ?? null, dayOfMonth: body.dayOfMonth ?? null, timezone }, new Date());
      await tx.execute(sql`
        INSERT INTO report_schedules (tenant_id, report_id, created_by, frequency, hour, weekday, day_of_month, timezone, recipients, format, active, next_run_at)
        VALUES (${t.tenant.id}, ${id}, ${t.principal.userId}, ${body.frequency}, ${body.hour}, ${body.weekday ?? null}, ${body.dayOfMonth ?? null}, ${timezone},
          ${uuidArray(body.recipients)}, ${body.format}, ${body.active}, ${next.toISOString()}::timestamptz)
        ON CONFLICT (tenant_id, report_id) DO UPDATE SET frequency = EXCLUDED.frequency, hour = EXCLUDED.hour, weekday = EXCLUDED.weekday,
          day_of_month = EXCLUDED.day_of_month, timezone = EXCLUDED.timezone, recipients = EXCLUDED.recipients, format = EXCLUDED.format,
          active = EXCLUDED.active, next_run_at = EXCLUDED.next_run_at`);
      const [r] = await this.load(tx, t, sql`sr.id = ${id}`);
      const v = r ? await this.view(tx, t, r) : null;
      if (!v?.schedule) throw new Error('schedule vanished');
      return v.schedule;
    });
  }

  async deleteSchedule(t: TenantRequestContext, id: string): Promise<void> {
    authorize(t, 'reports.schedule.manage');
    await this.db.withTenant(dbCtx(t), async (tx) => {
      await this.editable(tx, t, id);
      await tx.execute(sql`DELETE FROM report_schedules WHERE report_id = ${id}`);
    });
  }

  async deliveries(t: TenantRequestContext, id: string) {
    authorize(t, 'reports.view', 'read');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.editable(tx, t, id);
      const rows = (await tx.execute<{ id: string; recipient_id: string; display_name: string; run_at: Date | string; status: 'sent' | 'skipped' | 'failed'; reason: string | null; rows: number; attached: boolean }>(sql`
        SELECT d.id, d.recipient_id, u.display_name, d.run_at, d.status, d.reason, d.rows, d.attached FROM report_deliveries d JOIN users u ON u.id = d.recipient_id
        WHERE d.report_id = ${id} ORDER BY d.created_at DESC LIMIT 200`)).rows;
      return { data: rows.map((r) => ({ id: r.id, recipient: { id: r.recipient_id, displayName: r.display_name }, runAt: iso(r.run_at), status: r.status, reason: r.reason, rows: r.rows, attached: r.attached })) };
    });
  }

  // ------------------------------------------------------------------ sending (reporting.scheduled.send)
  /** Sends every due schedule once (a conditional update claims it, so two processes never both send). */
  async runDue(limit = 50): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.report_schedules_due(${limit})`)).rows);
    let sent = 0;
    for (const d of due) {
      sent += await this.runOne(d.tenant_id, d.id).catch((e: unknown) => {
        this.log.warn(`schedule ${d.id} failed: ${(e as Error).message}`);
        return 0;
      });
    }
    return sent;
  }

  private async runOne(tenantId: string, scheduleId: string): Promise<number> {
    const ctx = { tenantId, userId: null };
    // The run is the due time it claims (exact, as stored): a second process finds the row moved on or locked.
    const claimed = await this.db.withTenant(ctx, async (tx) => {
      const s = (await tx.execute<ScheduleRow & { name: string; definition: unknown; tenant_name: string; due: string }>(sql`
        SELECT s.id, s.report_id, s.frequency, s.hour, s.weekday, s.day_of_month, s.timezone, s.recipients, s.format, s.next_run_at, to_char(s.next_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS due,
          sr.name, sr.definition, tn.name AS tenant_name
        FROM report_schedules s JOIN saved_reports sr ON sr.id = s.report_id CROSS JOIN tenants tn
        WHERE s.id = ${scheduleId} AND s.active AND s.next_run_at <= now() FOR UPDATE OF s SKIP LOCKED`)).rows[0];
      if (!s) return null;
      const next = nextRun({ frequency: s.frequency, hour: s.hour, weekday: s.weekday, dayOfMonth: s.day_of_month, timezone: s.timezone }, new Date());
      await tx.execute(sql`UPDATE report_schedules SET next_run_at = ${next.toISOString()}::timestamptz, last_run_at = now() WHERE id = ${scheduleId}`);
      return s;
    });
    if (!claimed) return 0;
    const dueAt = claimed.due;
    const definition = SavedReportDefinition.parse(claimed.definition);
    const outcomes: { recipient: string; status: 'sent' | 'skipped' | 'failed'; reason: string | null; rows: number; attached: boolean }[] = [];
    for (const recipient of claimed.recipients) {
      outcomes.push(await this.deliver(tenantId, claimed, definition, recipient, dueAt).catch((e: unknown) => {
        this.log.warn(`schedule ${scheduleId} to ${recipient} failed: ${(e as Error).message}`);
        return { recipient, status: 'failed' as const, reason: 'error', rows: 0, attached: false };
      }));
    }
    await this.db.withTenant(ctx, async (tx) => {
      for (const o of outcomes) {
        await tx.execute(sql`
          INSERT INTO report_deliveries (tenant_id, schedule_id, report_id, recipient_id, run_at, status, reason, rows, attached)
          VALUES (${tenantId}, ${scheduleId}, ${claimed.report_id}, ${o.recipient}, ${dueAt}::timestamptz, ${o.status}, ${o.reason}, ${o.rows}, ${o.attached})
          ON CONFLICT (tenant_id, schedule_id, run_at, recipient_id) DO NOTHING`);
      }
      await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, actor, payload, correlation_id)
        VALUES (${tenantId}, 'report.scheduled_sent', ${JSON.stringify({ type: 'system', id: null })}::jsonb,
          ${JSON.stringify({ scheduleId, reportId: claimed.report_id, runAt: dueAt, sent: outcomes.filter((o) => o.status === 'sent').length, skipped: outcomes.filter((o) => o.status === 'skipped').length })}::jsonb, gen_random_uuid())`);
    });
    return outcomes.filter((o) => o.status === 'sent').length;
  }

  /** One recipient: their own context, their own result; skipped when they may not see reports. */
  private async deliver(tenantId: string, s: ScheduleRow & { name: string; tenant_name: string }, definition: Definition, recipient: string, dueAt: string) {
    const skip = (reason: string) => ({ recipient, status: 'skipped' as const, reason, rows: 0, attached: false });
    let t: TenantRequestContext;
    try {
      t = await buildTenantContext(this.db, { userId: recipient, sessionId: 'report-schedule', tenantId, amr: [] });
    } catch {
      return skip('not_member');
    }
    if (!t.authz.enabledModules.has('reporting_advanced')) return skip('module_disabled');
    if (!can(t.authz, 'reports.view', 'read').allow) return skip('no_permission');
    let result: Result;
    try {
      result = await this.reports.runDefinition(t, definition);
    } catch (e) {
      if (e instanceof ProblemError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN' || e.code === 'MODULE_DISABLED' || e.code === 'UNKNOWN_FIELD')) return skip('not_available');
      throw e;
    }
    const user = await this.db.withUser(recipient, async (tx) => (await tx.execute<{ email: string; locale: string }>(sql`SELECT email::text AS email, locale FROM users WHERE id = ${recipient}`)).rows[0]);
    if (!user) return skip('not_member');
    const locale: Locale = user.locale === 'en-US' ? 'en-US' : 'tr-TR';
    const rows = rowsOf(result);
    let attachment: { fileName: string; mime: 'text/csv'; base64: string } | undefined;
    let noAttachment: 'not_allowed' | 'too_many_rows' | null = null;
    if (s.format === 'csv') {
      const policy = await this.db.withTenant(dbCtx(t), (tx) => exportPolicy(tx));
      if (exportRefusal(t)) noAttachment = 'not_allowed';
      else if (rows > policy.maxRows) noAttachment = 'too_many_rows';
      else {
        const mark = policy.watermark ? await this.db.withTenant(dbCtx(t), (tx) => watermark(tx, t, new Date(), locale)) : null;
        attachment = { fileName: `report-${dueAt.slice(0, 10)}.csv`, mime: 'text/csv', base64: (await reportCsv(result, locale, mark)).toString('base64') };
      }
    }
    await this.mailer.send({
      template: 'scheduled_report', to: user.email, locale,
      vars: {
        tenantName: s.tenant_name, reportName: s.name, period: periodText(result, locale), sections: mailSections(result, locale), noAttachment,
        url: new URL(`/reports/saved/${s.report_id}`, this.env.WEB_BASE_URL).toString(),
      },
      ...(attachment ? { attachment } : {}),
    }, { jobId: `report-${s.id}-${dueAt.replace(/[^0-9]/g, '')}-${recipient}` });
    return { recipient, status: 'sent' as const, reason: null, rows, attached: attachment !== undefined };
  }
}
