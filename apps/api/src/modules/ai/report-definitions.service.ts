import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AiReportDefinitionInput, AiReportDefinitionView, AiReportRunView, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { createRequire } from 'node:module';
import PDFDocument from 'pdfkit';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { buildTenantContext } from '../../common/guards';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB, ENV, MAILER, type ApiEnv, type Mailer } from '../../infra/tokens';
import { personalDelivery } from '../records/delivery.service';
import { resolvePeriod } from '../reports/engine';
import { exportPolicy, watermark, type Locale } from '../reports/report-export';
import { nextRun } from '../reports/saved.service';
import { AiReportService } from './report.service';

// Saved and scheduled AI person reports (AIR-07) and their export (AIR-08), docs/p12-plan.md §15. A definition is its
// owner's; when it comes due it is produced with the owner's rights of that moment, under the person-report rules
// (subject in scope, policy on, transparency). Export follows the report export policy: permission, watermark, audit.

type Input = z.output<typeof AiReportDefinitionInput>;
type View = z.output<typeof AiReportDefinitionView>;
type Run = z.output<typeof AiReportRunView>;
type Row = {
  id: string; name: string; subject_user_id: string; subject_name: string | null; period: Input['period']; scope: Input['scope']; detail: Input['detail'];
  frequency: Input['frequency']; hour: number; weekday: number | null; day_of_month: number | null; timezone: string; active: boolean;
  next_run_at: string; last_run_at: string | null; last_status: 'generated' | 'skipped' | null; last_reason: string | null; last_run_id: string | null;
};

const font = createRequire(__filename);
const REGULAR = font.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
const BOLD = font.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf');
const SECTION: Record<'tr' | 'en', Record<string, string>> = {
  tr: { summary: 'Özet', completed: 'Tamamlananlar', pending: 'Bekleyen ve geciken', notes: 'Önemli notlar', sales: 'Satış', calls: 'Çağrı', risks: 'Riskler', suggestions: 'AI önerileri (öneri)' },
  en: { summary: 'Summary', completed: 'Completed', pending: 'Pending and overdue', notes: 'Notable notes', sales: 'Sales', calls: 'Calls', risks: 'Risks', suggestions: 'AI suggestions (suggestions only)' },
};
const DUE_BATCH = 50;
// PDF readers ignore CSS variables: these mirror tokens.json (light theme), as the quote document does.
const INK = '#1A1B1F';
const MUTED = '#646B7E';

const view = (r: Row): View => ({
  id: r.id, name: r.name, subject: { id: r.subject_user_id, displayName: r.subject_name ?? '' }, period: r.period, scope: r.scope, detail: r.detail,
  frequency: r.frequency, hour: r.hour, weekday: r.weekday, dayOfMonth: r.day_of_month, timezone: r.timezone, active: r.active,
  nextRunAt: new Date(r.next_run_at).toISOString(), lastRunAt: r.last_run_at ? new Date(r.last_run_at).toISOString() : null,
  lastStatus: r.last_status, lastReason: r.last_reason, lastRunId: r.last_run_id,
});
const SELECT = sql`SELECT d.id, d.name, d.subject_user_id, u.display_name AS subject_name, d.period, d.scope, d.detail, d.frequency, d.hour, d.weekday, d.day_of_month,
  d.timezone, d.active, d.next_run_at, d.last_run_at, d.last_status, d.last_reason, d.last_run_id FROM ai_report_definitions d LEFT JOIN users u ON u.id = d.subject_user_id`;

@Injectable()
export class AiReportDefinitionsService {
  private readonly log = new Logger('ai-report-definitions');

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(ENV) private readonly env: ApiEnv,
    @Inject(MAILER) private readonly mailer: Mailer,
    private readonly reports: AiReportService,
  ) {}

  // ------------------------------------------------------------------ definitions
  async list(t: TenantRequestContext): Promise<{ data: View[] }> {
    authorize(t, 'ai_assistant.report.schedule');
    return this.db.withTenant(dbCtx(t), async (tx) => ({ data: (await tx.execute<Row>(sql`${SELECT} ORDER BY d.name, d.id`)).rows.map(view) }));
  }

  private async one(tx: Db, id: string): Promise<Row> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ProblemError('NOT_FOUND');
    const [r] = (await tx.execute<Row>(sql`${SELECT} WHERE d.id = ${id}`)).rows;
    if (!r) throw new ProblemError('NOT_FOUND');
    return r;
  }

  /** The owner must be able to report on the subject now (a manager: their managed teams); 404 otherwise. */
  private async checkSubject(t: TenantRequestContext, body: Input): Promise<void> {
    const subjects = await this.reports.subjects(t);
    if (!subjects.data.some((p) => p.id === body.subjectUserId)) {
      throw new ProblemError(subjects.others || body.subjectUserId === t.principal.userId ? 'NOT_FOUND' : 'FORBIDDEN');
    }
    const outside = body.scope.filter((s) => !subjects.scopes.includes(s));
    if (outside.length) throw new ProblemError('VALIDATION_FAILED', `not allowed by the workspace policy: ${outside.join(', ')}`);
  }

  async create(t: TenantRequestContext, body: Input): Promise<View> {
    authorize(t, 'ai_assistant.report.schedule');
    await this.checkSubject(t, body);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const tz = (await personalDelivery(tx, t.tenant.id, t.principal.userId)).timezone;
      const next = nextRun({ frequency: body.frequency, hour: body.hour, weekday: body.weekday, dayOfMonth: body.dayOfMonth, timezone: tz }, new Date());
      const [r] = (await tx.execute<{ id: string }>(sql`
        INSERT INTO ai_report_definitions (tenant_id, owner_user_id, name, subject_user_id, period, scope, detail, frequency, hour, weekday, day_of_month, timezone, active, next_run_at)
        VALUES (${t.tenant.id}, ${t.principal.userId}, ${body.name}, ${body.subjectUserId}, ${body.period}, ${`{${body.scope.join(',')}}`}::text[], ${body.detail},
          ${body.frequency}, ${body.hour}, ${body.weekday}, ${body.dayOfMonth}, ${tz}, ${body.active}, ${next.toISOString()}::timestamptz) RETURNING id`)).rows;
      if (!r) throw new Error('the definition was not stored');
      return view(await this.one(tx, r.id));
    });
  }

  async update(t: TenantRequestContext, id: string, body: Input): Promise<View> {
    authorize(t, 'ai_assistant.report.schedule');
    await this.db.withTenant(dbCtx(t), (tx) => this.one(tx, id));
    await this.checkSubject(t, body);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const tz = (await personalDelivery(tx, t.tenant.id, t.principal.userId)).timezone;
      const next = nextRun({ frequency: body.frequency, hour: body.hour, weekday: body.weekday, dayOfMonth: body.dayOfMonth, timezone: tz }, new Date());
      await tx.execute(sql`
        UPDATE ai_report_definitions SET name = ${body.name}, subject_user_id = ${body.subjectUserId}, period = ${body.period}, scope = ${`{${body.scope.join(',')}}`}::text[],
          detail = ${body.detail}, frequency = ${body.frequency}, hour = ${body.hour}, weekday = ${body.weekday}, day_of_month = ${body.dayOfMonth}, timezone = ${tz},
          active = ${body.active}, next_run_at = ${next.toISOString()}::timestamptz WHERE id = ${id}`);
      return view(await this.one(tx, id));
    });
  }

  async remove(t: TenantRequestContext, id: string): Promise<void> {
    authorize(t, 'ai_assistant.report.schedule');
    await this.db.withTenant(dbCtx(t), async (tx) => {
      await this.one(tx, id);
      await tx.execute(sql`DELETE FROM ai_report_definitions WHERE id = ${id}`);
    });
  }

  // ------------------------------------------------------------------ running (every ten minutes)
  async runDue(): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string; owner_user_id: string }>(sql`
      SELECT tenant_id, id, owner_user_id FROM app.ai_report_definitions_due(${DUE_BATCH})`)).rows);
    let ran = 0;
    for (const d of due) {
      try {
        if (await this.runOne(d.tenant_id, d.owner_user_id, d.id)) ran += 1;
      } catch (e) {
        this.log.warn(`definition ${d.id} failed: ${(e as Error).message}`);
      }
    }
    return ran;
  }

  /** One due definition with its owner's context; claimed by moving its next run (two processes never both run it). */
  async runOne(tenantId: string, ownerId: string, id: string): Promise<boolean> {
    let t: TenantRequestContext;
    try {
      t = await buildTenantContext(this.db, { userId: ownerId, sessionId: 'ai-report-schedule', tenantId, amr: [] });
    } catch {
      return false;
    }
    const claimed = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [r] = (await tx.execute<Row>(sql`${SELECT} WHERE d.id = ${id} AND d.active AND d.next_run_at <= now() FOR UPDATE OF d SKIP LOCKED`)).rows;
      if (!r) return null;
      const next = nextRun({ frequency: r.frequency, hour: r.hour, weekday: r.weekday, dayOfMonth: r.day_of_month, timezone: r.timezone }, new Date());
      await tx.execute(sql`UPDATE ai_report_definitions SET next_run_at = ${next.toISOString()}::timestamptz, last_run_at = now() WHERE id = ${id}`);
      return r;
    });
    if (!claimed) return false;
    const range = resolvePeriod({ preset: claimed.period }, claimed.timezone);
    let outcome: { status: 'generated'; runId: string } | { status: 'skipped'; reason: 'not_allowed' | 'policy_off' };
    if (!t.authz.enabledModules.has('ai_assistant')) outcome = { status: 'skipped', reason: 'not_allowed' };
    else {
      try {
        const run = await this.reports.create(t, { subjectUserId: claimed.subject_user_id, from: range.from, until: range.until, scope: claimed.scope, detail: claimed.detail }, null);
        outcome = { status: 'generated', runId: run.id };
      } catch (e) {
        if (!(e instanceof ProblemError) || !['FORBIDDEN', 'NOT_FOUND', 'VALIDATION_FAILED', 'MODULE_DISABLED'].includes(e.code)) throw e;
        outcome = { status: 'skipped', reason: e.code === 'FORBIDDEN' && /turned off/.test(e.message) ? 'policy_off' : 'not_allowed' };
      }
    }
    await this.db.withTenant(dbCtx(t), (tx) => tx.execute(sql`
      UPDATE ai_report_definitions SET last_status = ${outcome.status}, last_reason = ${outcome.status === 'skipped' ? outcome.reason : null},
        last_run_id = ${outcome.status === 'generated' ? outcome.runId : null} WHERE id = ${id}`));
    await this.notifyOwner(t, claimed, range, outcome).catch((e: unknown) => { this.log.warn(`definition ${id} e-mail failed: ${(e as Error).message}`); });
    return outcome.status === 'generated';
  }

  private async notifyOwner(t: TenantRequestContext, d: Row, range: { from: string; until: string }, outcome: { status: 'generated'; runId: string } | { status: 'skipped'; reason: 'not_allowed' | 'policy_off' }): Promise<void> {
    const user = await this.db.withUser(t.principal.userId, async (tx) => (await tx.execute<{ email: string; locale: string }>(sql`SELECT email::text AS email, locale FROM users WHERE id = ${t.principal.userId}`)).rows[0]);
    if (!user) return;
    const locale: Locale = user.locale === 'en-US' ? 'en-US' : 'tr-TR';
    const fmt = (s: string) => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(`${s}T00:00:00Z`));
    await this.mailer.send({
      template: 'ai_report', to: user.email, locale,
      vars: {
        tenantName: t.tenant.name, reportName: d.name, period: `${fmt(range.from)} – ${fmt(range.until)}`,
        skipped: outcome.status === 'skipped' ? outcome.reason : null,
        url: new URL(outcome.status === 'generated' ? `/ai?report=${outcome.runId}` : '/ai', this.env.WEB_BASE_URL).toString(),
      },
    }, { jobId: `ai-report-${d.id}-${range.until}` });
  }

  // ------------------------------------------------------------------ export (AIR-08)
  /** The report as the caller may see it now (sources checked again), as Markdown or PDF, watermarked and audited. */
  async exportRun(t: TenantRequestContext, id: string, format: 'md' | 'pdf', ip: string): Promise<{ body: Buffer; contentType: string; fileName: string }> {
    // A report the caller cannot open does not exist for them (404) before the export right is asked (403).
    const run = await this.reports.get(t, id);
    authorize(t, 'ai_assistant.report.export');
    const { mark, locale } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [u] = (await tx.execute<{ locale: string | null }>(sql`SELECT locale FROM users WHERE id = ${t.principal.userId}`)).rows;
      const loc: Locale = (u?.locale ?? t.tenant.locale).startsWith('en') ? 'en-US' : 'tr-TR';
      const policy = await exportPolicy(tx);
      const m = policy.watermark ? await watermark(tx, t, new Date(), loc) : null;
      await audit(tx, t.tenant.id, { action: 'ai.report_exported', actorId: t.principal.userId, targetType: 'ai_report', targetId: run.id, ip, details: { format, subject: run.subject.id, version: run.version, watermark: m !== null } });
      return { mark: m, locale: loc };
    });
    const lang = locale === 'en-US' ? 'en' : 'tr';
    const base = `ai-report-${run.period.from}-${run.period.until}-v${String(run.version)}`;
    if (format === 'md') return { body: Buffer.from(this.markdown(run, lang, mark), 'utf8'), contentType: 'text/markdown; charset=utf-8', fileName: `${base}.md` };
    return { body: await this.pdf(run, lang, mark), contentType: 'application/pdf', fileName: `${base}.pdf` };
  }

  private lines(run: Run, lang: 'tr' | 'en'): { title: string; head: string[]; figures: string[]; sections: { title: string; items: string[] }[]; sources: string[] } {
    const r = run.result;
    const fig = (v: number | string | null) => (v === null ? '–' : typeof v === 'number' ? new Intl.NumberFormat(lang === 'tr' ? 'tr-TR' : 'en-GB').format(v) : v);
    return {
      title: `${run.subject.displayName} · ${run.period.from} – ${run.period.until}`,
      head: [
        lang === 'tr' ? `Sürüm ${String(run.version)} · ${run.createdAt.slice(0, 10)}` : `Version ${String(run.version)} · ${run.createdAt.slice(0, 10)}`,
        r.narrative ? (lang === 'tr' ? 'Metin yapay zekâ tarafından üretildi; rakamlar rapor motorundan.' : 'The text was written by AI; the figures come from the report engine.')
          : (lang === 'tr' ? 'AI anlatısı yok; rakamlar rapor motorundan.' : 'No AI narrative; the figures come from the report engine.'),
      ],
      figures: r.packet.metrics.map((m) => `${m.label}: ${fig(m.value)}`),
      sections: (r.narrative?.sections ?? []).map((s) => ({ title: SECTION[lang][s.key] ?? s.key, items: s.items.map((i) => i.text) })),
      sources: r.packet.items.map((i) => `${i.type}: ${i.title}`),
    };
  }

  private markdown(run: Run, lang: 'tr' | 'en', mark: string | null): string {
    const l = this.lines(run, lang);
    const esc = (s: string) => s.replace(/([\\`*_{}[\]<>#|])/g, '\\$1');
    return [
      ...(mark ? [`> ${esc(mark)}`, ''] : []),
      `# ${esc(l.title)}`, '', ...l.head.map((h) => `_${esc(h)}_`), '',
      `## ${lang === 'tr' ? 'Rakamlar' : 'Figures'}`, '', ...l.figures.map((f) => `- ${esc(f)}`), '',
      ...l.sections.flatMap((s) => [`## ${esc(s.title)}`, '', ...s.items.map((i) => `- ${esc(i)}`), '']),
      `## ${lang === 'tr' ? 'Kaynaklar' : 'Sources'}`, '', ...l.sources.map((s) => `- ${esc(s)}`), '',
    ].join('\n');
  }

  private pdf(run: Run, lang: 'tr' | 'en', mark: string | null): Promise<Buffer> {
    const l = this.lines(run, lang);
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: l.title } });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => { resolve(Buffer.concat(chunks)); });
      doc.on('error', reject);
      doc.registerFont('regular', REGULAR).registerFont('bold', BOLD);
      if (mark) doc.font('regular').fontSize(8).fillColor(MUTED).text(mark).moveDown();
      doc.font('bold').fontSize(16).fillColor(INK).text(l.title).moveDown(0.3);
      for (const h of l.head) doc.font('regular').fontSize(9).fillColor(MUTED).text(h);
      const heading = (s: string) => doc.moveDown().font('bold').fontSize(12).fillColor(INK).text(s).moveDown(0.3);
      const bullet = (s: string) => doc.font('regular').fontSize(10).fillColor(INK).text(`• ${s}`, { paragraphGap: 2 });
      heading(lang === 'tr' ? 'Rakamlar' : 'Figures');
      l.figures.forEach(bullet);
      for (const s of l.sections) { heading(s.title); s.items.forEach(bullet); }
      heading(lang === 'tr' ? 'Kaynaklar' : 'Sources');
      l.sources.forEach(bullet);
      doc.end();
    });
  }
}
