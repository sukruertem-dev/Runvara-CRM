import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rotateTenantKeys } from '@flexa/db';
import { superQuery } from '@flexa/db/testing';
import { decrypt, KeyRing } from '@flexa/security';
import { Simulator } from '@flexa/telephony';
import { SsoProvidersService } from '../src/modules/sso/sso-providers.service';
import { Client, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P13c (docs/p13-plan.md §20): a tenant key (DEK) rotation moves every secret encrypted with the tenant key to a new
// key version and retires the old one; everything still opens through the API afterwards — the telephony webhook
// secret (a signed callback is accepted), its API token (the connection test), the OIDC client secret, the webhook
// signing secrets (current and previous) — and a call recording stored under the old version still plays.

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

type Json = Record<string, unknown>;
const T = '/v1/telephony';
const sql = <R extends Json = Json>(text: string, values: unknown[] = []) => superQuery<R>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};

describe('tenant key rotation (G10)', () => {
  it('moves every secret to the new key version; secrets, recordings and later writes keep working', async () => {
    const w = await signupAndLogin(h);
    for (const m of ['crm', 'call_center', 'api_webhooks']) ok(await w.c.post(`/v1/modules/${m}/enable`));

    // Telephony: a simulator signs its callbacks with the webhook secret and checks the API token on commands.
    const credentials = { accountId: 'AC1', apiToken: uniq('tok') };
    const hook = new Client(h.app);
    let providerId = '';
    const post = async (body: string, headers: Record<string, string>) => (await hook.req('POST', `${T}/webhooks/${providerId}`, body, headers)).status;
    const created = ok(await w.c.post(`${T}/providers`, { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', ...credentials }), 201);
    providerId = String((created.provider as Json).id);
    const sim = new Simulator({ secret: String(created.webhookSecret), credentials, post });
    ok(await w.c.req('PATCH', `${T}/providers/${providerId}`, { baseUrl: await sim.listen() }));
    const did = `+90216${String(5_000_000 + (process.pid % 1000) * 100).padStart(7, '0')}`;
    ok(await w.c.post(`${T}/numbers`, { providerId, number: did, label: 'Ana hat' }), 201);
    const policy = ok(await w.c.get('/v1/config/call_center.recording_policy?scope=tenant'));
    ok(await w.c.req('PUT', '/v1/config/call_center.recording_policy?scope=tenant',
      { value: { record: true, announce: true, retentionDays: 30, listenTeam: true, listenOwn: false } }, { 'if-match': String((policy.version as number | undefined) ?? 0) }));

    try {
      // A recording stored under key version 1.
      const call = sim.incoming({ from: '+905321112233', did });
      await call.ring();
      await call.answer(2);
      await call.end(10);
      const audio = Buffer.from('ID3 döndürmeden önceki kayıt');
      expect((await call.recorded(audio, 10)).status).toBe(202);
      const [rec] = await sql<{ id: string; key_version: number }>(`SELECT id::text, key_version FROM call_recordings WHERE tenant_id = $1 AND status = 'stored'`, [w.tenantId]);
      expect(rec?.key_version).toBe(1);

      // Webhook signing secret, rotated once so the previous secret is in the row too; an OIDC client secret.
      const sub = ok(await w.c.post('/v1/webhooks', { name: 'Döndürme', url: 'https://example.com/hook', eventTypes: ['task.created'] }), 201);
      const previousSecret = String(sub.secret);
      const currentSecret = String(ok(await w.c.post(`/v1/webhooks/${String(sub.id)}/rotate-secret`)).secret);
      const sso = ok(await w.c.post('/v1/sso-providers', { kind: 'oidc', name: 'Kurumsal', issuer: 'http://127.0.0.1:9', clientId: 'flexa', clientSecret: 'istemci-sirri', emailDomains: ['firma.test'] }), 201);
      const ssoId = String((sso.provider as Json | undefined)?.id ?? sso.id);

      // The rotation.
      const [result] = await rotateTenantKeys(process.env.TEST_OWNER_DATABASE_URL!, process.env.TEST_MASTER_KEY!, null, w.tenantId);
      expect(result).toEqual({ tenantId: w.tenantId, version: 2, secrets: 5, retired: 1 });
      expect(await sql(`SELECT version, retired_at IS NOT NULL AS retired FROM tenant_keys WHERE tenant_id = $1 ORDER BY version`, [w.tenantId]))
        .toEqual([{ version: 1, retired: true }, { version: 2, retired: false }]);
      for (const table of ['telephony_providers', 'webhook_subscriptions', 'tenant_sso_providers']) {
        expect(await sql(`SELECT DISTINCT key_version FROM ${table} WHERE tenant_id = $1`, [w.tenantId])).toEqual([{ key_version: 2 }]);
      }

      // Telephony: a signed callback is accepted and the API token still reaches the PBX.
      const next = sim.incoming({ from: '+905321114455', did });
      expect(await next.ring()).toEqual([202]);
      expect(ok(await w.c.post(`${T}/providers/${providerId}/test`))).toEqual({ ok: true, error: null });
      // OIDC: the login reads the client secret.
      const loaded = await h.app.get(SsoProvidersService).load(ssoId);
      expect(loaded).toMatchObject({ kind: 'oidc', clientSecret: 'istemci-sirri' });
      // Webhook: both secrets open with the new key version.
      const [key2] = await sql<{ wrapped_dek: Buffer }>(`SELECT wrapped_dek FROM tenant_keys WHERE tenant_id = $1 AND version = 2`, [w.tenantId]);
      const dek = new KeyRing(process.env.TEST_MASTER_KEY!).unwrapTenantKey(w.tenantId, key2!.wrapped_dek);
      const [hookRow] = await sql<{ secret_enc: Buffer; previous_secret_enc: Buffer }>(`SELECT secret_enc, previous_secret_enc FROM webhook_subscriptions WHERE id = $1`, [sub.id]);
      expect(decrypt(dek, hookRow!.secret_enc, `webhook:${String(sub.id)}`).toString()).toBe(currentSecret);
      expect(decrypt(dek, hookRow!.previous_secret_enc, `webhook:${String(sub.id)}`).toString()).toBe(previousSecret);

      // The recording stored under the retired version still plays.
      const link = ok(await w.c.post(`/v1/recordings/${String(rec?.id)}/listen`));
      const played = await new Client(h.app).raw('GET', String(link.url));
      expect(played.statusCode).toBe(200);
      expect(Buffer.from(played.rawPayload).equals(audio)).toBe(true);

      // Writes after the rotation: a new telephony secret (the row keeps one version for all its secrets).
      const rotated = ok(await w.c.post(`${T}/providers/${providerId}/rotate-secret`));
      const later = sim.incoming({ from: '+905321116677', did });
      expect(await sim.deliver(later.event('ringing'), { secret: String(rotated.webhookSecret) })).toBe(202);
      // The previous secret still signs during the overlap.
      expect(await sim.deliver(later.event('in-progress'))).toBe(202);
      // A second rotation retires version 2 and leaves the recording readable.
      expect((await rotateTenantKeys(process.env.TEST_OWNER_DATABASE_URL!, process.env.TEST_MASTER_KEY!, null, w.tenantId))[0]).toMatchObject({ version: 3, retired: 1 });
      const again = ok(await w.c.post(`/v1/recordings/${String(rec?.id)}/listen`));
      expect((await new Client(h.app).raw('GET', String(again.url))).statusCode).toBe(200);
      expect(ok(await w.c.post(`${T}/providers/${providerId}/test`))).toEqual({ ok: true, error: null });
    } finally {
      await sim.close();
    }
  }, 120_000);
});
