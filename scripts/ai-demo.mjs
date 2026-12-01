#!/usr/bin/env node
// The AI demo in one command (P12d, docs/ai/demo.md): brings the Compose stack up — with the model server of the `ai`
// profile (`--model on`) or without one (`--model off`, the fallback demo) — and seeds a mixed workspace with the
// assistant on, printing the sign-in addresses, the password and what the assistant produced.
//
//   pnpm demo:ai -- --model off        no model: every answer is the report engine's figures with the reason stated
//   pnpm demo:ai -- --model on         Ollama (qwen3:1.7b on CPU: slow; the 8B on GPU in production, ADR-0025)
//   SEED_TENANT_SLUG=demo-ai-2 pnpm demo:ai -- --model off     another demo workspace beside the first
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--model');
const model = i >= 0 ? process.argv[i + 1] : 'off';
if (model !== 'on' && model !== 'off') {
  console.error('usage: node scripts/ai-demo.mjs --model on|off');
  process.exit(2);
}
const env = { ...process.env, AI_BASE_URL: model === 'on' ? 'http://ollama:11434' : '', AI_TIMEOUT_MS: model === 'on' ? '300000' : (process.env.AI_TIMEOUT_MS ?? '30000') };
const run = (args, opts = {}) => {
  console.log(`> docker ${args.join(' ')}`);
  const r = spawnSync('docker', args, { cwd: root, env, stdio: 'inherit', ...opts });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

if (model === 'on') {
  // The model server first, its model pulled once (a few GB on the first run).
  run(['compose', '--profile', 'ai', 'up', '-d', '--wait', 'ollama']);
  run(['compose', '--profile', 'ai', 'run', '--rm', 'ollama-pull']);
}
run(['compose', ...(model === 'on' ? ['--profile', 'ai'] : []), 'up', '-d', '--wait', '--wait-timeout', '600']);
run(['compose', 'exec', '-T', ...(process.env.SEED_TENANT_SLUG ? ['-e', `SEED_TENANT_SLUG=${process.env.SEED_TENANT_SLUG}`] : []), 'api', 'node', 'dist/seed-demo.js', '--ai']);
console.log(`\nWeb: http://localhost:${process.env.FLEXA_WEB_PORT ?? '3000'}  ·  AI model: ${model === 'on' ? 'qwen3:1.7b (Ollama)' : 'none (fallback demo)'}`);
