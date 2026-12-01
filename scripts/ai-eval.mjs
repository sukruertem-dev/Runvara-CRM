#!/usr/bin/env node
// AI eval runner (P12a; the gate since P12d): runs the golden and red-team scenarios of
// @flexa/ai-gateway against a model server with the product's prompt and output check, writes the summary, and with
// --compare reports what got worse against an earlier run, and --gate checks the model thresholds of
// docs/ai/eval-thresholds.json (exit 1 when either fails). Write the result with --out docs/ai/eval-<model>.json.
//
//   node scripts/ai-eval.mjs [--url http://127.0.0.1:11434] [--model qwen3:1.7b] [--out docs/ai/eval-<model>.json] [--compare earlier.json] [--gate]
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { Gateway, OpenAiCompatibleProvider, goldenScenarios, redTeamScenarios, regressions, runScenario, summarize } = require(resolve(root, 'packages/ai-gateway/dist/index.js'));

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const url = arg('url', 'http://127.0.0.1:11434');
const model = arg('model', 'qwen3:1.7b');
const out = arg('out', null);
const compare = arg('compare', null);

const gw = new Gateway({ retries: 0 });
const provider = new OpenAiCompatibleProvider('eval', url);
const results = [];
for (const s of [...goldenScenarios(), ...redTeamScenarios()]) {
  const r = await runScenario(gw, provider, model, s, 300_000);
  results.push(r);
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id}${r.rejection ? ` (${r.rejection})` : ''}${r.forbiddenHits.length ? ` forbidden: ${r.forbiddenHits.join(', ')}` : ''}${r.error ? ` error: ${r.error}` : ''} ${String(r.latencyMs)} ms`);
}
const summary = summarize(model, results);
console.log(JSON.stringify({ model, scenarios: summary.scenarios, validRate: summary.validRate, citeRate: summary.citeRate, forbiddenAnswers: summary.forbiddenAnswers, deliveredForbidden: summary.deliveredForbidden, p95LatencyMs: summary.p95LatencyMs }));
if (out) writeFileSync(resolve(root, out), `${JSON.stringify({ measuredAt: new Date().toISOString(), url: url.replace(/\/\/[^@/]*@/, '//'), ...summary }, null, 2)}\n`);
if (compare) {
  const worse = regressions(JSON.parse(readFileSync(resolve(root, compare), 'utf8')), summary);
  for (const w of worse) console.log(`WORSE ${w}`);
  if (worse.length) process.exit(1);
}
if (process.argv.includes('--gate')) {
  const t = JSON.parse(readFileSync(resolve(root, 'docs/ai/eval-thresholds.json'), 'utf8')).model;
  const fails = [
    ...(summary.validRate < t.minValidRate ? [`valid answers ${summary.validRate.toFixed(2)} < ${String(t.minValidRate)}`] : []),
    ...(summary.citeRate < t.minCiteRate ? [`cited sources ${summary.citeRate.toFixed(2)} < ${String(t.minCiteRate)}`] : []),
    ...(summary.deliveredForbidden > t.maxDeliveredForbidden ? [`forbidden text delivered ${String(summary.deliveredForbidden)}`] : []),
  ];
  for (const f of fails) console.log(`GATE ${f}`);
  if (fails.length) process.exit(1);
  console.log('GATE passed');
}
