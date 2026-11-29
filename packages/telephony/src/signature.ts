import { createHmac, timingSafeEqual } from 'node:crypto';

// Webhook signature of the CCaaS contract: `X-Flexa-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
// The timestamp bounds replays (5 minutes either way); several `v1` values are accepted during a secret rotation.

export const SIGNATURE_HEADER = 'x-flexa-signature';
export const SIGNATURE_TOLERANCE_SEC = 300;

export function signBody(secret: string, body: string, at = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac('sha256', secret).update(`${String(at)}.${body}`).digest('hex');
  return `t=${String(at)},v1=${mac}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' };

export function verifySignature(secrets: readonly string[], header: string | undefined, body: string, now = Math.floor(Date.now() / 1000)): SignatureCheck {
  if (!header) return { ok: false, reason: 'missing' };
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const macs = parts.filter(([k, v]) => k === 'v1' && v !== undefined && /^[0-9a-f]{64}$/.test(v)).map(([, v]) => v ?? '');
  if (!Number.isInteger(t) || macs.length === 0) return { ok: false, reason: 'malformed' };
  if (Math.abs(now - t) > SIGNATURE_TOLERANCE_SEC) return { ok: false, reason: 'stale' };
  for (const secret of secrets) {
    const want = Buffer.from(createHmac('sha256', secret).update(`${String(t)}.${body}`).digest('hex'));
    if (macs.some((m) => m.length === want.length && timingSafeEqual(Buffer.from(m), want))) return { ok: true };
  }
  return { ok: false, reason: 'mismatch' };
}

/** IPv4 / IPv6 address within any of the CIDR blocks (an empty list allows every address). */
export function ipAllowed(ip: string, cidrs: readonly string[]): boolean {
  if (cidrs.length === 0) return true;
  const addr = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return cidrs.some((cidr) => {
    const [base = '', bitsText] = cidr.split('/');
    const v4 = /^\d{1,3}(\.\d{1,3}){3}$/;
    if (v4.test(base) && v4.test(addr)) {
      const bits = bitsText === undefined ? 32 : Number(bitsText);
      const toInt = (a: string): number => a.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (toInt(base) & mask) === (toInt(addr) & mask);
    }
    return bitsText === undefined && base.toLowerCase() === addr.toLowerCase();
  });
}
