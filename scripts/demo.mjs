#!/usr/bin/env node
// The demo in one command (P13d, docs/guides/demo.md).
//   pnpm demo                                  the stack with the fake PBX, and three workspaces: mixed, B2B only, B2C only
//   pnpm demo:call                             a live incoming call for Tuba (mixed workspace)
//   pnpm demo:call -- --to okan | --unknown    another agent, or a caller nobody knows
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = resolve(root, '.env');
const run = (args) => {
  console.log(`> docker ${args.join(' ')}`);
  const r = spawnSync('docker', args, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
const compose = (...args) => run(['compose', '--profile', 'demo', ...args]);

const args = process.argv.slice(2).filter((a) => a !== '--');
if (args[0] === 'call') {
  compose('exec', '-T', 'demo-pbx', 'node', 'dist/demo-pbx.js', 'call', ...args.slice(1));
} else {
  if (!existsSync(envFile)) {
    const r = spawnSync(process.execPath, ['scripts/dev-env.mjs'], { cwd: root, stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
  // Images one at a time: building them together can run a small Docker VM out of memory. Cached after the first run.
  for (const service of ['migrate', 'worker', 'web']) compose('build', service);
  compose('up', '-d', '--wait', '--wait-timeout', '600');
  compose('exec', '-T', 'api', 'node', 'dist/seed-demo.js', '--showcase');
  const port = /^FLEXA_WEB_PORT=(\d+)/m.exec(readFileSync(envFile, 'utf8'))?.[1] ?? '3000';
  console.log(`\nWeb: http://localhost:${port}/login\nLive call: sign in as tuba@karma.demo.flexa.test, then run pnpm demo:call`);
}
