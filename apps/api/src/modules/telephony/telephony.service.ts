import { Injectable, Inject } from '@nestjs/common';
import type { DncCreate, ExtensionSet, NumberCreate, ProviderCreate, ProviderPatch, TelephonyQueueCreate, z } from '@flexa/contracts';
import { decrypt, encrypt } from '@flexa/security';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { AsteriskAriProvider, DEFAULT_ARI_OPTIONS, WebhookCcaasProvider, type AriOptions, type TelephonyProvider } from '@flexa/telephony';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { randomBytes } from 'node:crypto';
import { audit } from '../../common/audit';
import { authorize } from '../../common/authorize';
import { isUniqueViolation, ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { phoneCountry } from '../crm/crm.service';
import { ProvisioningService } from '../tenancy/provisioning.service';

// P10a (docs/p10-plan.md §1–2): the workspace's telephony configuration (A33, Admin): providers with encrypted
// credentials and webhook secret, DIDs (one workspace per number), queues, extension ↔ user mapping, do-not-call list.

export type ProviderRow = {
  id: string; tenant_id: string; kind: 'webhook_ccaas' | 'asterisk_ari'; name: string; base_url: string; account_id: string; api_token_enc: Buffer; webhook_secret_enc: Buffer;
  previous_secret_enc: Buffer | null; previous_valid_until: string | null; key_version: number; ip_allowlist: string[]; status: 'active' | 'disabled'; last_event_at: string | null;
  last_test_at: string | null; last_test_ok: boolean | null; last_test_error: string | null; version: number;
  connection_status: 'connected' | 'lost'; last_reconciled_at: string | null; options: Record<string, string>;
};
/** An ARI provider's options, with the defaults for anything not set. */
export const ariOptions = (row: Pick<ProviderRow, 'options'>): AriOptions => ({ ...DEFAULT_ARI_OPTIONS, ...row.options });
const SECRET_OVERLAP_HOURS = 24;
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);

/** A number as E.164 in the workspace's country, or 422. */
export function toE164(t: TenantRequestContext, raw: string): string {
  const p = parsePhoneNumberFromString(raw, phoneCountry(t.tenant.locale));
  if (!p?.isValid()) throw new ProblemError('PHONE_INVALID', `"${raw}" is not a valid phone number`);
  return p.number;
}

@Injectable()
export class TelephonyService {
  constructor(@Inject(DB) private readonly db: DbHandle, private readonly provisioning: ProvisioningService) {}

  private admin(t: TenantRequestContext): void {
    authorize(t, 'call_center.telephony.configure');
  }

  // ------------------------------------------------------------------ providers
  /** The adapter for a provider row, its credentials decrypted with the tenant key (in memory only). */
  async adapter(tx: Db, row: ProviderRow): Promise<TelephonyProvider> {
    return this.adapterOf(tx, row);
  }

  /** The adapter with its concrete type (the ARI gateway needs the ARI-only commands). */
  async adapterOf(tx: Db, row: ProviderRow): Promise<WebhookCcaasProvider | AsteriskAriProvider> {
    const { key } = await this.provisioning.tenantKey(tx, row.tenant_id, row.key_version);
    const apiToken = decrypt(key, row.api_token_enc, `telephony:${row.id}:token`).toString();
    const cfg = { baseUrl: row.base_url.endsWith('/') ? row.base_url : `${row.base_url}/`, accountId: row.account_id, apiToken };
    return row.kind === 'asterisk_ari' ? new AsteriskAriProvider(cfg, ariOptions(row)) : new WebhookCcaasProvider(cfg);
  }

  /** Current secret, plus the previous one while a rotation overlaps. */
  async secrets(tx: Db, row: ProviderRow): Promise<string[]> {
    const { key } = await this.provisioning.tenantKey(tx, row.tenant_id, row.key_version);
    const out = [decrypt(key, row.webhook_secret_enc, `telephony:${row.id}:secret`).toString()];
    if (row.previous_secret_enc && row.previous_valid_until && new Date(row.previous_valid_until) > new Date()) {
      out.push(decrypt(key, row.previous_secret_enc, `telephony:${row.id}:secret`).toString());
    }
    return out;
  }

  async providerRow(tx: Db, id: string): Promise<ProviderRow> {
    const [p] = (await tx.execute<ProviderRow>(sql`SELECT * FROM telephony_providers WHERE id = ${id}`)).rows;
    if (!p) throw new ProblemError('NOT_FOUND');
    return p;
  }

  private providerView(p: ProviderRow) {
    const stub = { baseUrl: 'http://localhost/', accountId: 'x', apiToken: 'x' };
    const caps = (p.kind === 'asterisk_ari' ? new AsteriskAriProvider(stub) : new WebhookCcaasProvider(stub)).capabilities();
    return {
      id: p.id, kind: p.kind, name: p.name, baseUrl: p.base_url, accountId: p.account_id, ipAllowlist: p.ip_allowlist, status: p.status,
      webhookPath: `/v1/telephony/webhooks/${p.id}`, lastEventAt: iso(p.last_event_at),
      lastTest: p.last_test_at ? { at: iso(p.last_test_at) ?? '', ok: p.last_test_ok === true, error: p.last_test_error } : null,
      capabilities: { ...caps }, connection: p.connection_status, lastReconciledAt: iso(p.last_reconciled_at),
      options: p.kind === 'asterisk_ari' ? { ...ariOptions(p) } : {}, version: p.version,
    };
  }

  async config(t: TenantRequestContext) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), (tx) => this.configIn(tx));
  }

  private async configIn(tx: Db) {
    const providers = (await tx.execute<ProviderRow>(sql`SELECT * FROM telephony_providers ORDER BY created_at, id`)).rows;
    const numbers = (await tx.execute<{ id: string; provider_id: string; e164: string; label: string; queue_id: string | null }>(sql`
      SELECT id, provider_id, e164, label, queue_id FROM telephony_numbers ORDER BY e164`)).rows;
    const queues = (await tx.execute<{ id: string; provider_id: string; queue_ref: string; name: string; team_id: string | null }>(sql`
      SELECT id, provider_id, queue_ref, name, team_id FROM telephony_queues ORDER BY name, id`)).rows;
    const exts = (await tx.execute<{ provider_id: string; extension: string; user_id: string; display_name: string }>(sql`
      SELECT a.provider_id, a.extension, a.user_id, u.display_name FROM agent_extensions a JOIN users u ON u.id = a.user_id ORDER BY a.extension`)).rows;
    return {
      providers: providers.map((p) => this.providerView(p)),
      numbers: numbers.map((n) => ({ id: n.id, providerId: n.provider_id, e164: n.e164, label: n.label, queueId: n.queue_id })),
      queues: queues.map((q) => ({ id: q.id, providerId: q.provider_id, queueRef: q.queue_ref, name: q.name, teamId: q.team_id })),
      extensions: exts.map((e) => ({ providerId: e.provider_id, extension: e.extension, user: { id: e.user_id, displayName: e.display_name } })),
    };
  }

  async createProvider(t: TenantRequestContext, body: z.infer<typeof ProviderCreate>) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const { key, version } = await this.provisioning.tenantKey(tx, t.tenant.id);
      const id = (await tx.execute<{ id: string }>(sql`SELECT uuidv7() AS id`)).rows[0]?.id ?? '';
      const secret = randomBytes(32).toString('base64url');
      await tx.execute(sql`
        INSERT INTO telephony_providers (id, tenant_id, kind, name, base_url, account_id, api_token_enc, webhook_secret_enc, key_version, ip_allowlist, options, created_by)
        VALUES (${id}, ${t.tenant.id}, ${body.kind}, ${body.name}, ${body.baseUrl}, ${body.accountId}, ${encrypt(key, body.apiToken, `telephony:${id}:token`)},
          ${encrypt(key, secret, `telephony:${id}:secret`)}, ${version}, ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(body.ipAllowlist)}::jsonb)),
          ${JSON.stringify(body.kind === 'asterisk_ari' ? body.options : {})}::jsonb, ${t.principal.userId})`);
      await audit(tx, t.tenant.id, { action: 'telephony.provider_created', actorType: 'user', actorId: t.principal.userId, targetType: 'telephony_provider', targetId: id, details: { kind: body.kind, name: body.name } });
      return { provider: this.providerView(await this.providerRow(tx, id)), webhookSecret: secret };
    });
  }

  async patchProvider(t: TenantRequestContext, id: string, body: z.infer<typeof ProviderPatch>) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const p = await this.providerRow(tx, id);
      if (body.options && p.kind !== 'asterisk_ari') throw new ProblemError('VALIDATION_FAILED', 'options are for Asterisk ARI providers');
      const token = body.apiToken === undefined ? p.api_token_enc : encrypt((await this.provisioning.tenantKey(tx, t.tenant.id, p.key_version)).key, body.apiToken, `telephony:${id}:token`);
      await tx.execute(sql`UPDATE telephony_providers SET name = ${body.name ?? p.name}, base_url = ${body.baseUrl ?? p.base_url}, account_id = ${body.accountId ?? p.account_id},
        api_token_enc = ${token}, ip_allowlist = ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(body.ipAllowlist ?? p.ip_allowlist)}::jsonb)),
        status = ${body.status ?? p.status}, options = ${JSON.stringify(body.options ?? p.options)}::jsonb, version = version + 1 WHERE id = ${id}`);
      await audit(tx, t.tenant.id, { action: 'telephony.provider_updated', actorType: 'user', actorId: t.principal.userId, targetType: 'telephony_provider', targetId: id, details: { fields: Object.keys(body).filter((k) => k !== 'apiToken').concat(body.apiToken ? ['apiToken'] : []) } });
      return this.providerView(await this.providerRow(tx, id));
    });
  }

  async rotateSecret(t: TenantRequestContext, id: string) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const p = await this.providerRow(tx, id);
      // Under the row's key version, like the previous secret it keeps (and the API token beside it).
      const { key } = await this.provisioning.tenantKey(tx, t.tenant.id, p.key_version);
      const secret = randomBytes(32).toString('base64url');
      await tx.execute(sql`UPDATE telephony_providers SET previous_secret_enc = ${p.webhook_secret_enc}, previous_valid_until = now() + make_interval(hours => ${SECRET_OVERLAP_HOURS}),
        webhook_secret_enc = ${encrypt(key, secret, `telephony:${id}:secret`)}, version = version + 1 WHERE id = ${id}`);
      await audit(tx, t.tenant.id, { action: 'telephony.secret_rotated', actorType: 'user', actorId: t.principal.userId, targetType: 'telephony_provider', targetId: id });
      return { provider: this.providerView(await this.providerRow(tx, id)), webhookSecret: secret };
    });
  }

  /** The connection test: the provider answers its health check with these credentials. */
  async testProvider(t: TenantRequestContext, id: string) {
    this.admin(t);
    const adapter = await this.db.withTenant(dbCtx(t), async (tx) => this.adapter(tx, await this.providerRow(tx, id)));
    const r = await adapter.health();
    const error = r.ok ? null : `${r.code}${r.message ? `: ${r.message}` : ''}`.slice(0, 500);
    await this.db.withTenant(dbCtx(t), (tx) => tx.execute(sql`UPDATE telephony_providers SET last_test_at = now(), last_test_ok = ${r.ok}, last_test_error = ${error} WHERE id = ${id}`));
    return { ok: r.ok, error };
  }

  // ------------------------------------------------------------------ numbers, queues, extensions
  async addNumber(t: TenantRequestContext, body: z.infer<typeof NumberCreate>) {
    this.admin(t);
    const e164 = toE164(t, body.number);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.providerRow(tx, body.providerId);
      // Held by any workspace (ours or another): taken. The answer says nothing about the holder.
      if ((await tx.execute<{ taken: boolean }>(sql`SELECT app.telephony_number_taken(${e164}) AS taken`)).rows[0]?.taken) throw new ProblemError('NUMBER_TAKEN');
      try {
        await tx.execute(sql`INSERT INTO telephony_numbers (tenant_id, provider_id, e164, label, queue_id) VALUES (${t.tenant.id}, ${body.providerId}, ${e164}, ${body.label}, ${body.queueId})`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('NUMBER_TAKEN');
        throw e;
      }
      await audit(tx, t.tenant.id, { action: 'telephony.number_added', actorType: 'user', actorId: t.principal.userId, targetType: 'telephony_number', details: { e164 } });
      return this.configIn(tx);
    });
  }

  async removeNumber(t: TenantRequestContext, id: string) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await tx.execute(sql`DELETE FROM telephony_numbers WHERE id = ${id}`);
      if ((r.rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
      return this.configIn(tx);
    });
  }

  async addQueue(t: TenantRequestContext, body: z.infer<typeof TelephonyQueueCreate>) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.providerRow(tx, body.providerId);
      try {
        await tx.execute(sql`INSERT INTO telephony_queues (tenant_id, provider_id, queue_ref, name, team_id) VALUES (${t.tenant.id}, ${body.providerId}, ${body.queueRef}, ${body.name}, ${body.teamId})`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', 'a queue with this reference exists');
        throw e;
      }
      return this.configIn(tx);
    });
  }

  async setExtension(t: TenantRequestContext, body: z.infer<typeof ExtensionSet>) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await this.providerRow(tx, body.providerId);
      const m = await tx.execute(sql`SELECT 1 FROM memberships WHERE user_id = ${body.userId} AND status = 'active'`);
      if ((m.rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
      try {
        await tx.execute(sql`DELETE FROM agent_extensions WHERE provider_id = ${body.providerId} AND user_id = ${body.userId}`);
        await tx.execute(sql`INSERT INTO agent_extensions (tenant_id, provider_id, extension, user_id) VALUES (${t.tenant.id}, ${body.providerId}, ${body.extension}, ${body.userId})`);
      } catch (e) {
        if (isUniqueViolation(e)) throw new ProblemError('CONFLICT', 'the extension belongs to someone else');
        throw e;
      }
      await audit(tx, t.tenant.id, { action: 'telephony.extension_set', actorType: 'user', actorId: t.principal.userId, targetType: 'user', targetId: body.userId, details: { extension: body.extension } });
      return this.configIn(tx);
    });
  }

  async removeExtension(t: TenantRequestContext, providerId: string, extension: string) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await tx.execute(sql`DELETE FROM agent_extensions WHERE provider_id = ${providerId} AND extension = ${extension}`);
      if ((r.rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
      return this.configIn(tx);
    });
  }

  // ------------------------------------------------------------------ do not call
  private async dncIn(tx: Db) {
    const rows = (await tx.execute<{ e164: string; reason: string; created_by: string; display_name: string; created_at: string }>(sql`
      SELECT d.e164, d.reason, d.created_by, u.display_name, d.created_at FROM dnc_numbers d JOIN users u ON u.id = d.created_by ORDER BY d.created_at DESC LIMIT 1000`)).rows;
    return { data: rows.map((r) => ({ e164: r.e164, reason: r.reason, createdBy: { id: r.created_by, displayName: r.display_name }, createdAt: new Date(r.created_at).toISOString() })) };
  }

  async listDnc(t: TenantRequestContext) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), (tx) => this.dncIn(tx));
  }

  async addDnc(t: TenantRequestContext, body: z.infer<typeof DncCreate>) {
    this.admin(t);
    const e164 = toE164(t, body.number);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      await tx.execute(sql`INSERT INTO dnc_numbers (tenant_id, e164, reason, created_by) VALUES (${t.tenant.id}, ${e164}, ${body.reason}, ${t.principal.userId})
        ON CONFLICT (tenant_id, e164) DO UPDATE SET reason = EXCLUDED.reason`);
      await audit(tx, t.tenant.id, { action: 'telephony.dnc_added', actorType: 'user', actorId: t.principal.userId, targetType: 'dnc', details: { e164 } });
      return this.dncIn(tx);
    });
  }

  async removeDnc(t: TenantRequestContext, e164: string) {
    this.admin(t);
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const r = await tx.execute(sql`DELETE FROM dnc_numbers WHERE e164 = ${e164}`);
      if ((r.rowCount ?? 0) === 0) throw new ProblemError('NOT_FOUND');
      await audit(tx, t.tenant.id, { action: 'telephony.dnc_removed', actorType: 'user', actorId: t.principal.userId, targetType: 'dnc', details: { e164 } });
      return this.dncIn(tx);
    });
  }
}
