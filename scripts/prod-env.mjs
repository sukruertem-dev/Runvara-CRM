#!/usr/bin/env node
// Writes .env.production from .env.production.example, filling every empty generated secret with a fresh
// value (docs/ops/deploy.md §4). Settings that need a human (SMTP_URL) stay empty and are listed at the end.
// Refuses to overwrite an existing .env.production: new keys would make encrypted data unreadable.
import { createECDH, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const template = resolve(root, '.env.production.example');
const target = resolve(root, '.env.production');
if (existsSync(target)) {
  console.error('.env.production already exists; edit it by hand (regenerating keys breaks encrypted data and sessions)');
  process.exit(1);
}

const pw = () => randomBytes(24).toString('base64url');
const vapid = createECDH('prime256v1');
vapid.generateKeys();
const generated = {
  POSTGRES_PASSWORD: pw(),
  FLEXA_OWNER_PASSWORD: pw(),
  FLEXA_APP_PASSWORD: pw(),
  FLEXA_RELAY_PASSWORD: pw(),
  FLEXA_MASTER_KEY: randomBytes(32).toString('base64'),
  JWT_PRIVATE_KEY_B64: Buffer.from(
    generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  ).toString('base64'),
  CSRF_SECRET: randomBytes(32).toString('hex'),
  VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
  // The private number may come without its leading zero bytes.
  VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32), vapid.getPrivateKey()]).subarray(-32).toString('base64url'),
  S3_ACCESS_KEY_ID: `flexa${randomBytes(8).toString('hex')}`,
  S3_SECRET_ACCESS_KEY: randomBytes(32).toString('hex'),
};

const missing = [];
const lines = readFileSync(template, 'utf8').split(/\r?\n/).map((line) => {
  const m = /^([A-Z0-9_]+)=$/.exec(line);
  if (!m) return line;
  const key = m[1];
  if (key in generated) return `${key}=${generated[key]}`;
  missing.push(key);
  return line;
});
writeFileSync(target, lines.join('\n'), { mode: 0o600 });
console.log(`wrote ${target}`);
if (missing.length > 0) console.log(`fill in by hand before the first start: ${missing.join(', ')}`);
