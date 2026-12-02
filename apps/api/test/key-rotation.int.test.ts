import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { rotateMasterKey } from '@flexa/db';
import { superQuery } from '@flexa/db/testing';
import { generateTotpCode, KeyRing } from '@flexa/security';
import { Client, PASSWORD, signupAndLogin, startHarness, type Harness, type Res } from './harness';

// Master key rotation (P13a, docs/security/key-rotation.md): during the rotation the API reads with both keys; the
// rotation command rewraps every tenant key and MFA secret under the new key; afterwards the API runs with the new key
// alone and everything still opens — a TOTP sign-in and a webhook secret (its tenant key). The test rotates back at the
// end, so the other test files keep the run's key.

const OLD = process.env.TEST_MASTER_KEY ?? '';
const NEW = randomBytes(32).toString('base64');
const OWNER = process.env.TEST_OWNER_DATABASE_URL ?? '';
const harnesses: Harness[] = [];
afterAll(async () => {
  for (const h of harnesses) await h.close();
  await rotateMasterKey(OWNER, OLD, NEW);
});

const ok = (r: Res, status = 200): Record<string, unknown> => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};

describe('master key rotation (G10)', () => {
  it('reads with both keys during the rotation, rewraps everything, and works with the new key alone', async () => {
    expect(OLD).not.toBe('');
    const before = await startHarness({ FLEXA_MASTER_KEY: OLD });
    harnesses.push(before);
    const { c, email, tenantId } = await signupAndLogin(before);
    ok(await c.post('/v1/modules/api_webhooks/enable'));
    const hook = ok(await c.post('/v1/webhooks', { name: 'Rotasyon', url: 'https://example.com/hook', eventTypes: ['task.created'] }), 201);
    const setup = ok(await c.post('/v1/me/mfa/totp/setup'));
    const secret = setup.secret as string;
    ok(await c.post('/v1/me/mfa/totp/confirm', { code: generateTotpCode(secret) }));

    // During: the API has the new key and the previous one; old data still opens.
    const during = await startHarness({ FLEXA_MASTER_KEY: NEW, FLEXA_MASTER_KEY_PREVIOUS: OLD });
    harnesses.push(during);
    // A TOTP code is good once (replay protection): each sign-in uses the next step's code, inside the ±1 step window.
    const signIn = async (h: Harness) => {
      const s = new Client(h.app);
      const step = ok(await s.post('/v1/auth/login', { email, password: PASSWORD }));
      ok(await s.post('/v1/auth/mfa/verify', { mfaToken: step.mfaToken, code: generateTotpCode(secret, Date.now() + 30_000) }));
      return s;
    };
    const s1 = await signIn(during);
    ok(await s1.post(`/v1/webhooks/${String(hook.id)}/rotate-secret`));

    // The rotation itself, then again: the second run finds everything current.
    const r = await rotateMasterKey(OWNER, NEW, OLD);
    expect(r.tenantKeys).toBeGreaterThan(0);
    expect(r.mfaSecrets).toBeGreaterThan(0);
    expect((await rotateMasterKey(OWNER, NEW, OLD)).tenantKeys).toBe(0);

    // After: the new key alone opens the MFA secret and the tenant key; the old key alone no longer does. One TOTP step
    // passes first, so the next code is a new one.
    await new Promise((resolve) => setTimeout(resolve, 31_000));
    const after = await startHarness({ FLEXA_MASTER_KEY: NEW });
    harnesses.push(after);
    const s2 = await signIn(after);
    ok(await s2.post(`/v1/webhooks/${String(hook.id)}/rotate-secret`));
    // The stored tenant key: the new master key opens it, the old one no longer does.
    const [row] = await superQuery<{ wrapped_dek: Buffer }>(process.env.TEST_SUPER_DATABASE_URL!, 'SELECT wrapped_dek FROM tenant_keys WHERE tenant_id = $1', [tenantId]);
    expect(row).toBeDefined();
    expect(() => new KeyRing(NEW).unwrapTenantKey(tenantId, row!.wrapped_dek)).not.toThrow();
    expect(() => new KeyRing(OLD).unwrapTenantKey(tenantId, row!.wrapped_dek)).toThrow();
  }, 120_000);
});
