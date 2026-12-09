#!/usr/bin/env node
// P13b (docs/p13-plan.md §12): line and branch coverage of the packages every decision runs through (authorization,
// the query language, workflows, SLA clocks, encryption, the AI gateway). Each package's unit tests run with V8
// coverage; a package under its floor in docs/quality/coverage-thresholds.json fails the run.
//   node scripts/coverage.mjs [--write docs/quality/coverage.md]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thresholds = JSON.parse(readFileSync(resolve(root, 'docs/quality/coverage-thresholds.json'), 'utf8'));
const writeAt = process.argv.indexOf('--write');
const target = writeAt > 0 ? process.argv[writeAt + 1] : null;

const rows = [];
let failed = false;
for (const [pkg, floor] of Object.entries(thresholds.packages)) {
  const dir = resolve(root, 'packages', pkg);
  const out = resolve(dir, 'coverage');
  rmSync(out, { recursive: true, force: true });
  const args = ['exec', 'vitest', 'run', '--coverage.enabled', '--coverage.provider=v8', '--coverage.reporter=json-summary',
    '--coverage.include=src/**/*.ts', '--coverage.exclude=src/**/*.test.ts', '--coverage.exclude=src/generated/**', `--coverage.reportsDirectory=${out}`];
  const r = spawnSync('pnpm', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', shell: process.platform === 'win32' });
  const summaryFile = resolve(out, 'coverage-summary.json');
  if (r.status !== 0 || !existsSync(summaryFile)) {
    console.error(`FAIL ${pkg}: the tests did not finish (exit ${r.status})\n${(r.stdout ?? '').slice(-2000)}\n${(r.stderr ?? '').slice(-2000)}`);
    failed = true;
    rows.push(`| ${pkg} | — | — | ${floor.lines} / ${floor.branches} | ❌ |`);
    continue;
  }
  const total = JSON.parse(readFileSync(summaryFile, 'utf8')).total;
  const lines = total.lines.pct;
  const branches = total.branches.pct;
  const ok = lines >= floor.lines && branches >= floor.branches;
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${pkg}: lines ${lines}% (floor ${floor.lines}), branches ${branches}% (floor ${floor.branches})`);
  rows.push(`| ${pkg} | ${lines.toFixed(1)} | ${branches.toFixed(1)} | ${floor.lines} / ${floor.branches} | ${ok ? '✅' : '❌'} |`);
}

if (target) {
  const file = resolve(root, target);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [
    '# Test kapsamı (P13b)',
    '',
    `> Üretildi: ${new Date().toISOString()} · \`pnpm test:coverage\` · paketlerin birim testleri, V8 kapsamı (\`src/**/*.ts\`, testler ve üretilen dosyalar hariç).`,
    '> Eşikler `docs/quality/coverage-thresholds.json` dosyasındadır; altına düşen paket CI\'ı kırar. API ve web, birim kapsamı yerine entegrasyon ve E2E testleriyle doğrulanır.',
    '',
    '| Paket | Satır (%) | Dal (%) | Eşik (satır / dal) | Sonuç |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n'));
}
process.exit(failed ? 1 : 0);
