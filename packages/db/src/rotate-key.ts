import { decrypt, encrypt, KeyRing } from '@flexa/security';
import pg from 'pg';

// Master key (KEK) rotation (P13a, docs/security/key-rotation.md). Runs as the owner, in one transaction: every tenant
// key (DEK) is unwrapped with whichever master key wrapped it and wrapped again with the new one; every TOTP secret is
// re-encrypted under the new key's MFA key. The DEKs themselves do not change, so nothing encrypted with them (webhook,
// SSO and telephony secrets, recordings) is touched. Safe to run again: rows already under the new key are skipped.

export interface RotationResult { tenantKeys: number; mfaSecrets: number; alreadyCurrent: number }

export async function rotateMasterKey(ownerUrl: string, newKeyBase64: string, previousKeyBase64: string): Promise<RotationResult> {
  if (newKeyBase64 === previousKeyBase64) throw new Error('the new master key is the old one');
  const current = new KeyRing(newKeyBase64);
  const during = new KeyRing(newKeyBase64, previousKeyBase64);
  const c = new pg.Client({ connectionString: ownerUrl, application_name: 'flexa-rotate-key' });
  await c.connect();
  const out: RotationResult = { tenantKeys: 0, mfaSecrets: 0, alreadyCurrent: 0 };
  try {
    await c.query('BEGIN');
    const keys = await c.query<{ tenant_id: string; version: number; wrapped_dek: Buffer }>('SELECT tenant_id, version, wrapped_dek FROM tenant_keys FOR UPDATE');
    for (const k of keys.rows) {
      try {
        current.unwrapTenantKey(k.tenant_id, k.wrapped_dek);
        out.alreadyCurrent += 1;
        continue;
      } catch {
        // wrapped by the previous key: rewrap below
      }
      const dek = during.unwrapTenantKey(k.tenant_id, k.wrapped_dek);
      await c.query('UPDATE tenant_keys SET wrapped_dek = $3 WHERE tenant_id = $1 AND version = $2', [k.tenant_id, k.version, current.wrapTenantKey(k.tenant_id, dek)]);
      out.tenantKeys += 1;
    }
    const mfa = await c.query<{ user_id: string; totp_secret_enc: Buffer }>('SELECT user_id, totp_secret_enc FROM user_mfa FOR UPDATE');
    for (const m of mfa.rows) {
      const aad = `mfa:${m.user_id}`;
      try {
        decrypt(current.platformKey('mfa'), m.totp_secret_enc, aad);
        out.alreadyCurrent += 1;
        continue;
      } catch {
        // under the previous key
      }
      const secret = during.decryptPlatform('mfa', m.totp_secret_enc, aad);
      await c.query('UPDATE user_mfa SET totp_secret_enc = $2 WHERE user_id = $1', [m.user_id, encrypt(current.platformKey('mfa'), secret, aad)]);
      out.mfaSecrets += 1;
    }
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}
