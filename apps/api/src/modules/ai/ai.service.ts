import { Inject, Injectable, Logger } from '@nestjs/common';
import { AiError, buildMessages, Gateway, OpenAiCompatibleProvider, renderNarrative, validateNarrative, type Packet, type PacketMetric, type PromptSpec, type Provider } from '@flexa/ai-gateway';
import type { ApiEnv } from '@flexa/config';
import { configKey } from '@flexa/config';
import type { AI_FALLBACK_REASONS, AI_FEATURES, AiResult, AiStatus, z } from '@flexa/contracts';

type AiFeature = (typeof AI_FEATURES)[number];
type AiFallbackReason = (typeof AI_FALLBACK_REASONS)[number];
import { sql, type Db, type DbHandle } from '@flexa/db';
import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB, ENV, REDIS } from '../../infra/tokens';
import { ConfigService } from '../config/config.service';
import { settingValue } from '../telephony/settings';
import { UsageService } from '../usage/usage.service';
import { measure } from '../usage/measure';

// The AI hat (ADR-0022 §3, docs/p12-plan.md §4–5): gates (platform and workspace switches, feature, rate, model, quota),
// the gateway, the output check, and the record of what happened. The deterministic packet is always the answer's
// base; the narrative is an addition that can be missing for a stated reason (AIP-08). Nothing here keeps a prompt or a
// model answer: `ai_requests` holds metadata only (AIG-05).

type Result = z.output<typeof AiResult>;
type Settings = { enabled: boolean; features: AiFeature[]; modelKey: string | null; monthlyTokenLimit: number | null; language: 'auto' | 'tr' | 'en'; externalConsent: boolean };
export type ModelRow = { id: string; key: string; name: string; server_model: string; version: string; license: string; kind: 'internal' | 'external'; base_url: string | null; status: string; context_tokens: number };

/** Narratives answered from the cache for this long (the key carries the rights fingerprint and the model). */
const CACHE_SECONDS = 600;
const NARRATIVE_TOKENS = 700;

/** The caller's rights fingerprint: a change of role, segment, policy or rights version makes another key (AIS-10). */
export function authzHash(t: TenantRequestContext): string {
  return createHash('sha256').update(JSON.stringify({
    t: t.tenant.id, u: t.principal.userId, v: t.authz.authzVersion, e: t.authz.tenantAuthzEpoch, s: [...t.segments].sort(),
    p: [...(t.authz.enabledPolicies ?? [])].sort(), r: [...t.authz.roleKeys].sort(),
  })).digest('hex').slice(0, 32);
}

export function formatMetric(m: PacketMetric, locale: 'tr' | 'en', currency: string): string {
  if (m.value === null) return '–';
  const n = typeof m.value === 'number' ? m.value : Number(m.value);
  const tag = locale === 'tr' ? 'tr-TR' : 'en-GB';
  switch (m.unit) {
    case 'money': return new Intl.NumberFormat(tag, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
    case 'percent': return new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 1 }).format(n / 100);
    case 'seconds': return `${new Intl.NumberFormat(tag, { maximumFractionDigits: 0 }).format(n)} ${locale === 'tr' ? 'sn' : 's'}`;
    case 'hours': return `${new Intl.NumberFormat(tag, { maximumFractionDigits: 1 }).format(n)} ${locale === 'tr' ? 'sa' : 'h'}`;
    default: return new Intl.NumberFormat(tag, { maximumFractionDigits: 2 }).format(n);
  }
}

@Injectable()
export class AiService {
  private readonly log = new Logger('ai');
  private readonly gateway = new Gateway();

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: ApiEnv,
    private readonly usage: UsageService,
    private readonly config: ConfigService,
  ) {}

  // ------------------------------------------------------------------ settings and switches
  async settings(tx: Db): Promise<Settings> {
    return (await settingValue(tx, 'ai_assistant.settings')) as unknown as Settings;
  }

  /** The output language: the workspace's choice, else the person's interface language (AI 11.2.4). */
  async language(t: TenantRequestContext): Promise<'tr' | 'en'> {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const s = await this.settings(tx);
      if (s.language !== 'auto') return s.language;
      const [u] = (await tx.execute<{ locale: string | null }>(sql`SELECT locale FROM users WHERE id = ${t.principal.userId}`)).rows;
      return (u?.locale ?? t.tenant.locale).startsWith('en') ? 'en' : 'tr';
    });
  }

  /** The platform switch (operator, platform_flags.ai_enabled). */
  async platformEnabled(tx: Db): Promise<boolean> {
    const [f] = (await tx.execute<{ value: unknown }>(sql`SELECT value FROM platform_flags WHERE key = 'ai_enabled'`)).rows;
    return f?.value !== false;
  }

  /** The model a workspace uses: its choice if active, else the platform default. */
  async model(tx: Db, s: Settings): Promise<ModelRow | null> {
    const rows = (await tx.execute<ModelRow>(sql`
      SELECT id, key, name, server_model, version, license, kind, base_url, status, context_tokens FROM ai_models
      WHERE status = 'active' AND (key = ${s.modelKey ?? ''} OR is_default) ORDER BY (key = ${s.modelKey ?? ''}) DESC LIMIT 1`)).rows;
    return rows[0] ?? null;
  }

  /** The provider of a model (internal: our model server; external: its URL with the platform's key). */
  provider(m: ModelRow): Provider | null {
    const base = m.kind === 'internal' ? this.env.AI_BASE_URL : m.base_url;
    if (!base) return null;
    return new OpenAiCompatibleProvider(`${m.key}@${base}`, base, m.kind === 'external' && this.env.AI_EXTERNAL_API_KEY ? { apiKey: this.env.AI_EXTERNAL_API_KEY } : {});
  }

  private async monthTokens(tx: Db, tenantId: string): Promise<number> {
    return measure(tx, this.redis, tenantId, 'ai_tokens');
  }

  async status(t: TenantRequestContext): Promise<z.output<typeof AiStatus>> {
    authorize(t, 'ai_assistant.summary.own');
    const s = await this.db.withTenant(dbCtx(t), async (tx) => {
      const settings = await this.settings(tx);
      const m = await this.model(tx, settings);
      return { settings, model: m, platform: await this.platformEnabled(tx), used: await this.monthTokens(tx, t.tenant.id) };
    });
    const provider = s.model ? this.provider(s.model) : null;
    const ctl = new AbortController();
    const timer = setTimeout(() => { ctl.abort(); }, 2_000);
    const healthy = provider ? await provider.health(ctl.signal).finally(() => { clearTimeout(timer); }) : false;
    clearTimeout(timer);
    const planLimit = t.plan.limits.ai_tokens;
    const limit = s.settings.monthlyTokenLimit === null ? planLimit : Math.min(planLimit, s.settings.monthlyTokenLimit);
    return {
      platformEnabled: s.platform, tenantEnabled: s.settings.enabled, features: s.settings.features,
      model: s.model ? { key: s.model.key, name: s.model.name, version: s.model.version, license: s.model.license, kind: s.model.kind } : null,
      healthy, usage: { monthTokens: s.used, limit },
    };
  }

  /** AI03: the workspace switch, at once and audited. */
  async killSwitch(t: TenantRequestContext, enabled: boolean, ip: string) {
    authorize(t, 'ai_assistant.kill_switch');
    const def = configKey('ai_assistant.settings');
    if (!def) throw new Error('ai_assistant.settings is not registered');
    await this.db.withTenant(dbCtx(t), async (tx) => {
      const current = await this.settings(tx);
      await this.config.writeTx(tx, t, def, 'tenant', { ...current, enabled }, null, enabled ? 'AI turned on' : 'AI kill switch', ip);
      await audit(tx, t.tenant.id, { action: enabled ? 'ai.enabled' : 'ai.kill_switch', actorId: t.principal.userId, targetType: 'tenant', targetId: t.tenant.id, ip });
    });
    return this.status(t);
  }

  // ------------------------------------------------------------------ the hat
  /** Gates, then the model, then the check; records what happened. `packet` is the caller's data, already within their
   *  rights. Returns the result with or without a narrative. `fresh`: the person asked for a new one (no cached answer). */
  async narrate(t: TenantRequestContext, feature: AiFeature, packet: Packet, spec: Omit<PromptSpec, 'language' | 'glossary'>, params: unknown = {}, opts: { fresh?: boolean } = {}): Promise<Result> {
    const hash = authzHash(t);
    const base = (fallback: AiFallbackReason | null, narrative: Result['narrative'], model: Result['model'], cached = false): Result => ({
      feature, generatedAt: new Date().toISOString(), cached, aiGenerated: narrative !== null, model, fallback, narrative,
      packet: {
        subject: packet.subject, truncated: packet.truncated,
        metrics: Object.entries(packet.metrics).map(([key, m]) => ({ key, label: m.label, value: m.value, ...(m.unit ? { unit: m.unit } : {}) })),
        items: packet.items.map((i) => ({ id: i.id, type: i.type, recordId: i.recordId, title: i.title, ...(i.link ? { link: i.link } : {}) })),
      },
    });
    const gate = await this.gate(t, feature);
    if (gate.reason !== null) {
      await this.record(t, feature, null, gate.reason === 'quota' ? 'blocked' : 'fallback', gate.reason, hash, packet.items.length);
      return base(gate.reason, null, null);
    }
    const { model: m, glossary, language } = gate;
    // The cache key: tenant, person, rights, feature, parameters, the packet itself, model and language (AIS-10,
    // AIG-01): new data or other rights never get an old narrative.
    const cacheKey = `tenant:${t.tenant.id}:ai:${createHash('sha256').update(JSON.stringify({ u: t.principal.userId, h: hash, f: feature, p: params, d: packet, m: `${m.key}@${m.version}`, l: language, g: glossary })).digest('hex')}`;
    const hit = opts.fresh === true ? null : await this.redis.get(cacheKey);
    if (hit) {
      const cached = JSON.parse(hit) as Result;
      return { ...cached, cached: true };
    }
    if (!(await this.allowRate(t))) {
      await this.record(t, feature, m, 'blocked', 'rate_limited', hash, packet.items.length);
      return base('rate_limited', null, null);
    }
    const provider = this.provider(m);
    if (!provider) {
      await this.record(t, feature, m, 'fallback', 'unavailable', hash, packet.items.length);
      return base('unavailable', null, null);
    }
    const fullSpec: PromptSpec = { ...spec, language, glossary };
    try {
      const r = await this.gateway.complete(provider, {
        model: m.server_model, messages: buildMessages(fullSpec, packet), maxTokens: NARRATIVE_TOKENS, temperature: 0.2, json: true, noReasoning: true, timeoutMs: this.env.AI_TIMEOUT_MS,
      });
      await this.usage.count(t.tenant.id, 'ai_tokens', r.usage.promptTokens + r.usage.completionTokens);
      const checked = validateNarrative(r.text, packet, spec.sections);
      if (!checked.ok) {
        await this.record(t, feature, m, 'rejected', checked.reason, hash, packet.items.length, r);
        return base('rejected', null, { key: m.key, version: m.version });
      }
      const narrative = renderNarrative(checked.narrative, packet, (x) => formatMetric(x, language, t.tenant.currency));
      await this.record(t, feature, m, 'ok', null, hash, packet.items.length, r);
      const result = base(null, narrative, { key: m.key, version: m.version });
      await this.redis.set(cacheKey, JSON.stringify(result), 'EX', CACHE_SECONDS);
      return result;
    } catch (e) {
      const reason: AiFallbackReason = e instanceof AiError && e.code === 'AI_TIMEOUT' ? 'timeout' : 'unavailable';
      if (!(e instanceof AiError)) this.log.warn(`AI call failed: ${(e as Error).message}`);
      await this.record(t, feature, m, e instanceof AiError ? 'fallback' : 'error', reason, hash, packet.items.length);
      return base(reason, null, null);
    }
  }

  /** The switches, the feature, the model, consent and quota, in this order; the glossary and language when open. */
  private async gate(t: TenantRequestContext, feature: AiFeature): Promise<{ reason: AiFallbackReason } | { reason: null; settings: Settings; model: ModelRow; glossary: { term: string; meaning: string }[]; language: 'tr' | 'en' }> {
    return this.db.withTenant(dbCtx(t), async (tx) => {
      if (!(await this.platformEnabled(tx))) return { reason: 'platform_off' as const };
      const s = await this.settings(tx);
      if (!s.enabled) return { reason: 'disabled' as const };
      if (!s.features.includes(feature)) return { reason: 'feature_off' as const };
      const m = await this.model(tx, s);
      if (!m) return { reason: 'no_model' as const };
      if (m.kind === 'external' && !s.externalConsent) return { reason: 'consent_required' as const };
      const planLimit = t.plan.limits.ai_tokens;
      const limit = s.monthlyTokenLimit === null ? planLimit : Math.min(planLimit, s.monthlyTokenLimit);
      if ((await this.monthTokens(tx, t.tenant.id)) >= limit) return { reason: 'quota' as const };
      const glossary = (await tx.execute<{ term: string; meaning: string }>(sql`SELECT term, meaning FROM ai_glossary ORDER BY lower(term)`)).rows;
      // The output language: the workspace's choice, else the person's interface language (AI 11.2.4).
      const [u] = (await tx.execute<{ locale: string | null }>(sql`SELECT locale FROM users WHERE id = ${t.principal.userId}`)).rows;
      const language: 'tr' | 'en' = s.language !== 'auto' ? s.language : (u?.locale ?? t.tenant.locale).startsWith('en') ? 'en' : 'tr';
      return { reason: null, settings: s, model: m, glossary, language };
    });
  }

  /** One model call that is not a narrative (the smart-query planner, P12c): the same gates, rate limit, quota count
   *  and request record as `narrate`; the caller checks what comes back. Never cached: the plan is cheap to redo. */
  async plan(t: TenantRequestContext, feature: AiFeature, build: (language: 'tr' | 'en') => { role: 'system' | 'user'; content: string }[]): Promise<{ ok: true; text: string; model: ModelRow; language: 'tr' | 'en' } | { ok: false; reason: AiFallbackReason }> {
    const hash = authzHash(t);
    const gate = await this.gate(t, feature);
    if (gate.reason !== null) {
      await this.record(t, feature, null, gate.reason === 'quota' ? 'blocked' : 'fallback', gate.reason, hash, 0);
      return { ok: false, reason: gate.reason };
    }
    const m = gate.model;
    if (!(await this.allowRate(t))) {
      await this.record(t, feature, m, 'blocked', 'rate_limited', hash, 0);
      return { ok: false, reason: 'rate_limited' };
    }
    const provider = this.provider(m);
    if (!provider) {
      await this.record(t, feature, m, 'fallback', 'unavailable', hash, 0);
      return { ok: false, reason: 'unavailable' };
    }
    try {
      const r = await this.gateway.complete(provider, {
        model: m.server_model, messages: build(gate.language), maxTokens: 400, temperature: 0, json: true, noReasoning: true, timeoutMs: this.env.AI_TIMEOUT_MS,
      });
      await this.usage.count(t.tenant.id, 'ai_tokens', r.usage.promptTokens + r.usage.completionTokens);
      await this.record(t, feature, m, 'ok', 'plan', hash, 0, r);
      return { ok: true, text: r.text, model: m, language: gate.language };
    } catch (e) {
      const reason: AiFallbackReason = e instanceof AiError && e.code === 'AI_TIMEOUT' ? 'timeout' : 'unavailable';
      await this.record(t, feature, m, e instanceof AiError ? 'fallback' : 'error', reason, hash, 0);
      return { ok: false, reason };
    }
  }

  /** At most AI_USER_RPM requests a minute per person (AIG-09). */
  private async allowRate(t: TenantRequestContext): Promise<boolean> {
    const key = `tenant:${t.tenant.id}:ai:rate:${t.principal.userId}:${String(Math.floor(Date.now() / 60_000))}`;
    const n = await this.redis.multi().incr(key).expire(key, 120).exec();
    const count = Number(n?.[0]?.[1] ?? 0);
    return count <= this.env.AI_USER_RPM;
  }

  /** Metadata of one request; never its text (AIG-05). */
  private async record(t: TenantRequestContext, feature: AiFeature, m: ModelRow | null, status: 'ok' | 'fallback' | 'rejected' | 'error' | 'blocked', reason: string | null, hash: string, sources: number,
    r?: { usage: { promptTokens: number; completionTokens: number }; latencyMs: number }): Promise<void> {
    await this.db.withTenant(dbCtx(t), (tx) => tx.execute(sql`
      INSERT INTO ai_requests (tenant_id, user_id, feature, model_key, model_version, status, reason, prompt_tokens, completion_tokens, latency_ms, authz_hash, source_count)
      VALUES (${t.tenant.id}, ${t.principal.userId}, ${feature}, ${m?.key ?? null}, ${m?.version ?? null}, ${status}, ${reason}, ${r?.usage.promptTokens ?? 0}, ${r?.usage.completionTokens ?? 0},
        ${r?.latencyMs ?? null}, ${hash}, ${sources})`));
  }

  // ------------------------------------------------------------------ glossary and usage
  async glossary(t: TenantRequestContext) {
    authorize(t, 'ai_assistant.summary.own');
    return this.db.withTenant(dbCtx(t), async (tx) => ({ entries: (await tx.execute<{ term: string; meaning: string }>(sql`SELECT term, meaning FROM ai_glossary ORDER BY lower(term)`)).rows }));
  }

  async putGlossary(t: TenantRequestContext, entries: { term: string; meaning: string }[], ip: string) {
    authorize(t, 'ai_assistant.glossary.manage');
    await this.db.withTenant(dbCtx(t), async (tx) => {
      await tx.execute(sql`DELETE FROM ai_glossary`);
      for (const e of entries) await tx.execute(sql`INSERT INTO ai_glossary (tenant_id, term, meaning) VALUES (${t.tenant.id}, ${e.term}, ${e.meaning})`);
      await audit(tx, t.tenant.id, { action: 'ai.glossary_changed', actorId: t.principal.userId, targetType: 'tenant', targetId: t.tenant.id, ip, details: { terms: entries.length } });
    });
    return this.glossary(t);
  }

  async usageLog(t: TenantRequestContext, days: number) {
    const d = authorize(t, 'ai_assistant.audit.read', 'read');
    const team = d.grant.scope !== 'all' ? t.access.teamMemberIds : null;
    if (team && team.length === 0) return { totals: { requests: 0, ok: 0, fallback: 0, promptTokens: 0, completionTokens: 0 }, data: [] };
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const scope = team ? sql`r.user_id = ANY(${`{${team.join(',')}}`}::uuid[])` : sql`TRUE`;
      const since = sql`r.created_at > now() - make_interval(days => ${days})`;
      const [tot] = (await tx.execute<{ n: number; ok: number; fb: number; p: string; c: string }>(sql`
        SELECT count(*)::int AS n, count(*) FILTER (WHERE r.status = 'ok')::int AS ok, count(*) FILTER (WHERE r.status <> 'ok')::int AS fb,
          COALESCE(sum(r.prompt_tokens), 0)::text AS p, COALESCE(sum(r.completion_tokens), 0)::text AS c FROM ai_requests r WHERE ${scope} AND ${since}`)).rows;
      const rows = (await tx.execute<{ id: string; user_id: string | null; name: string | null; feature: string; status: string; reason: string | null; model_key: string | null;
        prompt_tokens: number; completion_tokens: number; latency_ms: number | null; source_count: number; created_at: string }>(sql`
        SELECT r.id, r.user_id, u.display_name AS name, r.feature, r.status, r.reason, r.model_key, r.prompt_tokens, r.completion_tokens, r.latency_ms, r.source_count, r.created_at
        FROM ai_requests r LEFT JOIN users u ON u.id = r.user_id WHERE ${scope} AND ${since} ORDER BY r.created_at DESC LIMIT 200`)).rows;
      return {
        totals: { requests: tot?.n ?? 0, ok: tot?.ok ?? 0, fallback: tot?.fb ?? 0, promptTokens: Number(tot?.p ?? 0), completionTokens: Number(tot?.c ?? 0) },
        data: rows.map((r) => ({
          id: r.id, user: r.user_id ? { id: r.user_id, displayName: r.name ?? '' } : null, feature: r.feature, status: r.status, reason: r.reason, model: r.model_key,
          promptTokens: r.prompt_tokens, completionTokens: r.completion_tokens, latencyMs: r.latency_ms, sources: r.source_count, at: new Date(r.created_at).toISOString(),
        })),
      };
    });
  }

  /** For the module gate: the feature is not there without the AI module (route prefix) — callers need this only for jobs. */
  assertModule(t: TenantRequestContext): void {
    if (!t.authz.enabledModules.has('ai_assistant')) throw new ProblemError('MODULE_DISABLED');
  }
}
