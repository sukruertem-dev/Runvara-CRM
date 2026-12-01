#!/usr/bin/env node
// Secret scan (P13a, docs/p13-plan.md §5): every tracked file is searched for private keys, cloud and SaaS tokens and
// committed environment files. High-confidence patterns only, so a hit is worth stopping for. Known test fixtures are
// listed in docs/security/secret-scan-allow.json with the reason.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const allow = JSON.parse(readFileSync(resolve(root, 'docs/security/secret-scan-allow.json'), 'utf8')).allow;

const PATTERNS = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{60,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe live key', /\b[sr]k_live_[0-9A-Za-z]{20,}\b/],
  ['OpenAI or Anthropic key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
];

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const findings = [];
for (const f of files) {
  if (/(^|\/)\.env(\.[^/]*)?$/.test(f) && !/\.example$/.test(f)) findings.push(`${f}: a committed environment file`);
  if (/\.(png|jpe?g|gif|ico|woff2?|ttf|pdf|zip|gz|webp|svg)$/i.test(f) || f.endsWith('pnpm-lock.yaml')) continue;
  const path = resolve(root, f);
  let text;
  try {
    if (statSync(path).size > 2_000_000) continue;
    text = readFileSync(path, 'utf8');
  } catch {
    continue;
  }
  for (const [name, re] of PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    if (allow.some((a) => a.path === f && a.pattern === name)) continue;
    const line = text.slice(0, m.index).split('\n').length;
    findings.push(`${f}:${String(line)}: ${name}`);
  }
}
if (findings.length) {
  for (const x of findings) console.error(`FAIL ${x}`);
  process.exit(1);
}
console.log(`PASS secrets: ${String(files.length)} tracked files, no key or token`);
