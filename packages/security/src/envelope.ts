import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

// ADR-0003 §7: per-tenant data encryption keys (DEK) wrapped by the platform key (KEK).
// Ciphertext format: version(1) | iv(12) | tag(16) | ciphertext. AAD binds the ciphertext to its owner.
const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;

function assertKey(key: Buffer, name: string): void {
  if (key.length !== 32) throw new TypeError(`${name} must be 32 bytes`);
}

export function encrypt(key: Buffer, plaintext: Buffer | string, aad: string): Buffer {
  assertKey(key, 'key');
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ct]);
}

export function decrypt(key: Buffer, blob: Buffer, aad: string): Buffer {
  assertKey(key, 'key');
  if (blob.length < 1 + IV_LEN + TAG_LEN || blob[0] !== VERSION) throw new Error('unsupported ciphertext');
  const iv = blob.subarray(1, 1 + IV_LEN);
  const tag = blob.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(1 + IV_LEN + TAG_LEN)), decipher.final()]);
}

/** The platform key (KEK). During a rotation (P13a, docs/security/key-rotation.md) the previous key is given too: what
 *  it wrapped or encrypted is still read, everything new is written with the current key, and `rotate-master-key`
 *  rewraps the stored keys so the previous one can be dropped. */
const derive = (kek: Buffer, purpose: string): Buffer => Buffer.from(hkdfSync('sha256', kek, Buffer.alloc(0), `flexa/${purpose}`, 32));

export class KeyRing {
  private readonly kek: Buffer;
  private readonly previous: Buffer | null;

  constructor(masterKeyBase64: string, previousMasterKeyBase64?: string | null) {
    this.kek = Buffer.from(masterKeyBase64, 'base64');
    assertKey(this.kek, 'FLEXA_MASTER_KEY');
    this.previous = previousMasterKeyBase64 ? Buffer.from(previousMasterKeyBase64, 'base64') : null;
    if (this.previous) assertKey(this.previous, 'FLEXA_MASTER_KEY_PREVIOUS');
  }

  /** A fresh tenant DEK and its wrapped form (store only the wrapped form). */
  newTenantKey(tenantId: string): { dek: Buffer; wrapped: Buffer } {
    const dek = randomBytes(32);
    return { dek, wrapped: encrypt(this.kek, dek, `tenant-dek:${tenantId}`) };
  }

  unwrapTenantKey(tenantId: string, wrapped: Buffer): Buffer {
    return this.withEither((kek) => decrypt(kek, wrapped, `tenant-dek:${tenantId}`));
  }

  /** A tenant key wrapped with the current KEK (the rotation rewraps with it). */
  wrapTenantKey(tenantId: string, dek: Buffer): Buffer {
    return encrypt(this.kek, dek, `tenant-dek:${tenantId}`);
  }

  /** Purpose-bound platform key for secrets that belong to no tenant (e.g. a user's TOTP secret). New data only. */
  platformKey(purpose: string): Buffer {
    return derive(this.kek, purpose);
  }

  /** Reads a platform-key secret written under the current key or, during a rotation, the previous one. */
  decryptPlatform(purpose: string, blob: Buffer, aad: string): Buffer {
    return this.withEither((kek) => decrypt(derive(kek, purpose), blob, aad));
  }

  private withEither<T>(read: (kek: Buffer) => T): T {
    try {
      return read(this.kek);
    } catch (e) {
      if (!this.previous) throw e;
      return read(this.previous);
    }
  }
}
