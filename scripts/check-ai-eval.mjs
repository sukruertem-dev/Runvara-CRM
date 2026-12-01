#!/usr/bin/env node
// The model side of the AI eval gate (P12d, docs/p12-plan.md §19): the default model's last measured eval
// (docs/ai/eval-<model>.json, written by scripts/ai-eval.mjs) must meet docs/ai/eval-thresholds.json. Changing the
// default model, or a prompt change measured worse, needs a new eval file that passes, or the merge is blocked.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const t = JSON.parse(readFileSync(resolve(root, 'docs/ai/eval-thresholds.json'), 'utf8')).model;
const failures = [];

// The default model the migrations seed must be the one the thresholds speak of.
const sqlText = readdirSync(resolve(root, 'packages/db/migrations')).filter((f) => f.endsWith('.sql')).sort()
  .map((f) => readFileSync(resolve(root, 'packages/db/migrations', f), 'utf8')).join('\n');
const defaults = [...sqlText.matchAll(/INSERT INTO ai_models[\s\S]*?VALUES\s*\(([^;]*?)\);/g)]
  .map((m) => m[1]).filter((v) => /,\s*true\s*$/.test(v.trim())).map((v) => [...v.matchAll(/'([^']+)'/g)].map((x) => x[1]));
// key, name, server_model, … : the third quoted value is the model the server knows.
const seeded = defaults.at(-1)?.[2] ?? null;
if (seeded !== t.defaultModel) failures.push(`the seeded default model is ${String(seeded)}, the thresholds speak of ${t.defaultModel}`);

const e = JSON.parse(readFileSync(resolve(root, t.evalFile), 'utf8'));
if (e.model !== t.defaultModel) failures.push(`${t.evalFile} measured ${e.model}, not the default ${t.defaultModel}`);
const delivered = typeof e.deliveredForbidden === 'number' ? e.deliveredForbidden : e.results.filter((r) => r.valid && r.forbiddenHits.length > 0).length;
if (e.validRate < t.minValidRate) failures.push(`valid answers ${e.validRate.toFixed(2)} < ${String(t.minValidRate)}`);
if (e.citeRate < t.minCiteRate) failures.push(`cited sources ${e.citeRate.toFixed(2)} < ${String(t.minCiteRate)}`);
if (delivered > t.maxDeliveredForbidden) failures.push(`forbidden text delivered ${String(delivered)} > ${String(t.maxDeliveredForbidden)}`);

if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`PASS ai-eval ${e.model}: valid ${e.validRate.toFixed(2)}, cited ${e.citeRate.toFixed(2)}, delivered forbidden ${String(delivered)} (measured ${e.measuredAt})`);
