import { Inject, Injectable, Logger } from '@nestjs/common';
import { configKey, mergeLayer, type JsonObject } from '@flexa/config';
import type { AiResult, AiSummaryView, z } from '@flexa/contracts';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { authorize } from '../../common/authorize';
import { notify } from '../../common/notify';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB, ENV, MAILER, type ApiEnv, type Mailer } from '../../infra/tokens';
import { personalDelivery } from '../records/delivery.service';
import { todayIn } from '../reports/engine';
import type { Locale } from '../reports/report-export';
import { AiService, authzHash, formatMetric } from './ai.service';
import { AiCollector, summaryTemplate, type SummaryTemplate } from './collector';

// The daily summary (AIS-01…10, docs/p12-plan.md §9): one per person and local day, made with their rights from the
// role template's packet; kept, and made again only when asked or when the person's rights changed (the stored rights
// fingerprint). The scheduled one is made in the morning of the person's own time zone and delivered once.

type Result = z.output<typeof AiResult>;
type View = z.output<typeof AiSummaryView>;
type Row = { id: string; day: string; template: SummaryTemplate; content: Result; authz_hash: string; created_at: string; updated_at: string };

const SECTIONS = ['priorities', 'risks', 'wins', 'next'] as const;
const SECTION_TITLES: Record<'tr' | 'en', Record<(typeof SECTIONS)[number], string>> = {
  tr: { priorities: 'Öncelikler', risks: 'Riskler', wins: 'Başarılar', next: 'Sonraki adımlar' },
  en: { priorities: 'Priorities', risks: 'Risks', wins: 'Wins', next: 'Next steps' },
};
const TASK: Record<SummaryTemplate, string> = {
  personal: 'a short summary of the person\'s working day',
  sales: 'a short morning summary for a sales representative: hot and untouched opportunities, targets, tasks',
  agent: 'a short morning summary for a call-centre agent: calls, handling time, callbacks, tasks',
  manager: 'a short morning summary for a team manager: the team\'s figures, the people who need attention, approvals waiting',
  admin: 'a short morning summary of the whole workspace for its administrator: figures, people who need attention, approvals waiting',
};

const view = (r: Row): View => ({
  id: r.id, day: r.day, template: r.template, result: r.content,
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
});

@Injectable()
export class AiSummaryService {
  private readonly log = new Logger('ai-summary');

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(ENV) private readonly env: ApiEnv,
    @Inject(MAILER) private readonly mailer: Mailer,
    private readonly ai: AiService,
    private readonly collector: AiCollector,
  ) {}

  /** The person's local day (their time zone, else the workspace's). */
  private async localDay(tx: Db, t: TenantRequestContext): Promise<string> {
    return todayIn((await personalDelivery(tx, t.tenant.id, t.principal.userId)).timezone);
  }

  private async stored(tx: Db, day: string): Promise<Row | null> {
    const [r] = (await tx.execute<Row>(sql`
      SELECT id, to_char(day, 'YYYY-MM-DD') AS day, template, content, authz_hash, created_at, updated_at FROM ai_summaries WHERE day = ${day}::date`)).rows;
    return r ?? null;
  }

  /** Today's summary when one was made under the caller's current rights (AIS-10); else none. */
  async today(t: TenantRequestContext): Promise<View> {
    authorize(t, 'ai_assistant.summary.own');
    const row = await this.db.withTenant(dbCtx(t), async (tx) => this.stored(tx, await this.localDay(tx, t)));
    if (!row || row.authz_hash !== authzHash(t)) throw new ProblemError('NOT_FOUND');
    return view(row);
  }

  /** Makes today's summary, or returns the one already made under the same rights unless `refresh` (AIS-06, AIS-10). */
  async make(t: TenantRequestContext, refresh: boolean): Promise<View> {
    authorize(t, 'ai_assistant.summary.own');
    const hash = authzHash(t);
    const { day, existing } = await this.db.withTenant(dbCtx(t), async (tx) => {
      const d = await this.localDay(tx, t);
      return { day: d, existing: await this.stored(tx, d) };
    });
    if (existing && existing.authz_hash === hash && !refresh) return view(existing);
    const template = summaryTemplate(t);
    const language = await this.ai.language(t);
    const packet = await this.collector.summary(t, language, template);
    const result = await this.ai.narrate(t, 'summary', packet, { task: TASK[template], sections: [...SECTIONS] }, { day, template }, { fresh: refresh });
    const row = await this.db.withTenant(dbCtx(t), async (tx) => (await tx.execute<Row>(sql`
      INSERT INTO ai_summaries (tenant_id, user_id, day, template, content, authz_hash)
      VALUES (${t.tenant.id}, ${t.principal.userId}, ${day}::date, ${template}, ${JSON.stringify(result)}::jsonb, ${hash})
      ON CONFLICT (tenant_id, user_id, day) DO UPDATE SET template = EXCLUDED.template, content = EXCLUDED.content, authz_hash = EXCLUDED.authz_hash
      RETURNING id, to_char(day, 'YYYY-MM-DD') AS day, template, content, authz_hash, created_at, updated_at`)).rows[0]);
    if (!row) throw new Error('the summary was not stored');
    const withModel = result.aiGenerated;
    await this.db.withTenant(dbCtx(t), (tx) => tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, actor, payload, correlation_id)
      VALUES (${t.tenant.id}, 'ai.summary.generated', ${JSON.stringify({ type: 'user', id: t.principal.userId })}::jsonb,
        ${JSON.stringify({ summaryId: row.id, userId: t.principal.userId, day, template, aiGenerated: withModel })}::jsonb, gen_random_uuid())`));
    return view(row);
  }

  /** The scheduled summary of `day` (AIS-06, AIS-07): made (or reused), then delivered once — the notification
   *  through the person's ai_summary channels, and the e-mail when they asked for it. */
  async deliverScheduled(t: TenantRequestContext, day: string): Promise<'delivered' | 'already' | 'other_day' | 'off'> {
    // The job was queued earlier: the person's choice and the switches are read again now. A summary turned off, a
    // later time, or AI stopped for the platform or the workspace since then cancels it.
    const now = await this.db.withTenant(dbCtx(t), async (tx) => {
      const p = await personalDelivery(tx, t.tenant.id, t.principal.userId);
      const pref = await this.preference(tx, t);
      const ai = await this.ai.settings(tx);
      const on = pref.enabled && ai.enabled && ai.features.includes('summary') && (await this.ai.platformEnabled(tx));
      const clock = new Intl.DateTimeFormat('en-GB', { timeZone: p.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
      return { today: todayIn(p.timezone), due: on && clock >= pref.time };
    });
    if (now.today !== day) return 'other_day';
    if (!now.due) return 'off';
    const summary = await this.make(t, false);
    const claimed = await this.db.withTenant(dbCtx(t), async (tx) => {
      const [c] = (await tx.execute<{ id: string }>(sql`
        UPDATE ai_summaries SET scheduled_at = now() WHERE id = ${summary.id} AND scheduled_at IS NULL RETURNING id`)).rows;
      if (!c) return false;
      await notify(tx, t, { users: [t.principal.userId], kind: 'ai_summary', sourceType: 'ai_summary', sourceId: summary.id, recordType: 'ai_summary', recordId: summary.id, includeActor: true });
      return true;
    });
    if (!claimed) return 'already';
    const prefs = await this.db.withTenant(dbCtx(t), (tx) => this.preference(tx, t));
    if (prefs.email) await this.email(t, summary).catch((e: unknown) => { this.log.warn(`summary e-mail failed: ${(e as Error).message}`); });
    return 'delivered';
  }

  /** The person's `ai_assistant.summary` (the workspace layer under their own). */
  private async preference(tx: Db, t: TenantRequestContext): Promise<{ enabled: boolean; time: string; email: boolean }> {
    const def = configKey('ai_assistant.summary');
    if (!def) throw new Error('ai_assistant.summary is not registered');
    const rows = (await tx.execute<{ scope_type: 'tenant' | 'user'; value: JsonObject }>(sql`
      SELECT h.scope_type, s.value FROM tenant_settings_head h JOIN tenant_settings s USING (tenant_id, scope_type, scope_id, key, version)
      WHERE h.key = 'ai_assistant.summary' AND ((h.scope_type = 'tenant' AND h.scope_id = ${t.tenant.id}) OR (h.scope_type = 'user' AND h.scope_id = ${t.principal.userId}))`)).rows;
    const v = (['tenant', 'user'] as const).reduce((acc, scope) => mergeLayer(acc, rows.find((r) => r.scope_type === scope)?.value ?? {}), def.default);
    return v as unknown as { enabled: boolean; time: string; email: boolean };
  }

  private async email(t: TenantRequestContext, s: View): Promise<void> {
    const user = await this.db.withUser(t.principal.userId, async (tx) => (await tx.execute<{ email: string; locale: string }>(sql`SELECT email::text AS email, locale FROM users WHERE id = ${t.principal.userId}`)).rows[0]);
    if (!user) return;
    const locale: Locale = user.locale === 'en-US' ? 'en-US' : 'tr-TR';
    const lang = locale === 'en-US' ? 'en' : 'tr';
    const r = s.result;
    const titles = SECTION_TITLES[lang];
    await this.mailer.send({
      template: 'ai_summary', to: user.email, locale,
      vars: {
        tenantName: t.tenant.name,
        day: new Intl.DateTimeFormat(lang === 'tr' ? 'tr-TR' : 'en-GB', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(`${s.day}T00:00:00Z`)),
        metrics: r.packet.metrics.slice(0, 20).map((m) => ({ label: m.label, value: formatMetric({ label: m.label, value: m.value, ...(m.unit ? { unit: m.unit } : {}) }, lang, t.tenant.currency) })),
        sections: (r.narrative?.sections ?? []).slice(0, 4).map((x) => ({
          title: (titles as Record<string, string | undefined>)[x.key] ?? x.key, lines: x.items.slice(0, 10).map((i) => i.text),
        })),
        fallback: r.narrative === null,
        url: new URL('/ai', this.env.WEB_BASE_URL).toString(),
      },
    }, { jobId: `ai-summary-${s.id}` });
  }
}
