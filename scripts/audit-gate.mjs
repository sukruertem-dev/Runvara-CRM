#!/usr/bin/env node
// Dependency audit gate (P13a, docs/p13-plan.md §5): a high or critical advisory in a production dependency fails CI,
// unless docs/security/audit-exceptions.json names it with a reason and a review date that has not passed.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { exceptions } = JSON.parse(readFileSync(resolve(root, 'docs/security/audit-exceptions.json'), 'utf8'));
// A fixed command line (no input of anyone in it); Windows needs the shell to find pnpm.cmd.
const opts = { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
const r = process.platform === 'win32' ? spawnSync('pnpm audit --prod --json', { ...opts, shell: true }) : spawnSync('pnpm', ['audit', '--prod', '--json'], opts);
let report;
try {
  report = JSON.parse(r.stdout);
} catch {
  console.error(`FAIL the audit did not answer: ${(r.stderr || r.stdout).slice(0, 400)}`);
  process.exit(1);
}
// A registry failure comes back as JSON too ({ error: … }) or without the report's parts: that is no audit, not a pass.
if (!report || typeof report !== 'object' || report.error || typeof report.advisories !== 'object' || typeof report.metadata?.vulnerabilities !== 'object') {
  console.error(`FAIL the audit returned no report: ${JSON.stringify(report?.error ?? report).slice(0, 400)}`);
  process.exit(1);
}
const today = new Date().toISOString().slice(0, 10);
const open = Object.values(report.advisories).filter((a) => a.severity === 'high' || a.severity === 'critical').filter((a) => {
  const id = a.github_advisory_id ?? String(a.id);
  const ex = exceptions.find((e) => e.id === id);
  return !ex || ex.reviewBy < today;
});
for (const a of open) console.error(`FAIL ${a.severity} ${a.module_name} ${a.vulnerable_versions} (${a.github_advisory_id ?? a.id}): ${a.title}`);
if (open.length) process.exit(1);
const counts = report.metadata.vulnerabilities;
console.log(`PASS audit: no open high or critical advisory (moderate ${String(counts.moderate ?? 0)}, low ${String(counts.low ?? 0)})`);
