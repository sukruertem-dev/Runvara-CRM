import { decrypt, encrypt, KeyRing } from '@flexa/security';
import pg from 'pg';

// Tenant key (DEK) rotation (P13c §20, docs/security/key-rotation.md). Runs as the owner, one transaction per tenant:
// a new key version is made; every secret encrypted with the tenant key (webhook signing secrets, OIDC client
// secrets, telephony API tokens and webhook secrets) is decrypted with the version it carries and encrypted again
// with the new one; older versions are retired: not used for new ciphertext, still readable. Call recordings are
// large objects and keep their version (they are read with it). The additional data of each ciphertext is the one
// the API uses for it; the rotation test reads every secret back through the API.

interface SecretColumn { table: string; columns: readonly string[]; aad: (id: string, column: string) => string; where?: string }

const SECRETS: readonly SecretColumn[] = [
  { table: 'webhook_subscriptions', columns: ['secret_enc', 'previous_secret_enc'], aad: (id) => `webhook:${id}` },
  { table: 'tenant_sso_providers', columns: ['client_secret_enc'], aad: (id) => `sso:${id}`, where: 'key_version IS NOT NULL' },
  {
    table: 'telephony_providers',
    columns: ['api_token_enc', 'webhook_secret_enc', 'previous_secret_enc'],
    aad: (id, column) => (column === 'api_token_enc' ? `telephony:${id}:token` : `telephony:${id}:secret`),
  },
];

export interface TenantKeyRotation { tenantId: string; version: number; secrets: number; retired: number }

export async function rotateTenantKeys(ownerUrl: string, masterKeyBase64: string, previousMasterKeyBase64: string | null, tenantId: string | null): Promise<TenantKeyRotation[]> {
  const ring = new KeyRing(masterKeyBase64, previousMasterKeyBase64);
  const c = new pg.Client({ connectionString: ownerUrl, application_name: 'flexa-rotate-tenant-key' });
  await c.connect();
  try {
    const ids = tenantId
      ? [tenantId]
      : (await c.query<{ id: string }>(`SELECT DISTINCT tenant_id::text AS id FROM tenant_keys ORDER BY 1`)).rows.map((r) => r.id);
    const out: TenantKeyRotation[] = [];
    for (const id of ids) out.push(await rotateOne(c, ring, id));
    return out;
  } finally {
    await c.end();
  }
}

async function rotateOne(c: pg.Client, ring: KeyRing, tenantId: string): Promise<TenantKeyRotation> {
  await c.query('BEGIN');
  try {
    // Locks the tenant's keys: a second rotation of the same tenant waits for this one.
    const keys = (await c.query<{ version: number; wrapped_dek: Buffer }>('SELECT version, wrapped_dek FROM tenant_keys WHERE tenant_id = $1 ORDER BY version FOR UPDATE', [tenantId])).rows;
    if (keys.length === 0) throw new Error(`tenant ${tenantId} has no key`);
    const deks = new Map(keys.map((k) => [k.version, ring.unwrapTenantKey(tenantId, k.wrapped_dek)]));
    const version = Math.max(...keys.map((k) => k.version)) + 1;
    const { dek, wrapped } = ring.newTenantKey(tenantId);
    await c.query('INSERT INTO tenant_keys (tenant_id, version, wrapped_dek) VALUES ($1, $2, $3)', [tenantId, version, wrapped]);

    let secrets = 0;
    for (const s of SECRETS) {
      const rows = (await c.query<Record<string, unknown> & { id: string; key_version: number }>(
        `SELECT id::text, key_version, ${s.columns.join(', ')} FROM ${s.table} WHERE tenant_id = $1${s.where ? ` AND ${s.where}` : ''} FOR UPDATE`, [tenantId])).rows;
      for (const row of rows) {
        const old = deks.get(row.key_version);
        if (!old) throw new Error(`${s.table} ${row.id}: key version ${String(row.key_version)} does not exist`);
        const values = s.columns.map((col) => {
          const blob = row[col] as Buffer | null;
          if (blob === null) return null;
          secrets += 1;
          return encrypt(dek, decrypt(old, blob, s.aad(row.id, col)), s.aad(row.id, col));
        });
        const set = s.columns.map((col, i) => `${col} = $${String(i + 3)}`).join(', ');
        await c.query(`UPDATE ${s.table} SET ${set}, key_version = $2 WHERE id = $1`, [row.id, version, ...values]);
      }
    }
    const retired = (await c.query('UPDATE tenant_keys SET retired_at = now() WHERE tenant_id = $1 AND version < $2 AND retired_at IS NULL', [tenantId, version])).rowCount ?? 0;
    await c.query('COMMIT');
    return { tenantId, version, secrets, retired };
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  }
}
