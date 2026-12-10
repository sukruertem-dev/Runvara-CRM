#!/usr/bin/env node
// One version for the whole product (P13d): the root package.json. `--write` copies it to every app and package;
// without it, a difference fails (`pnpm check`). The API reports its own package version (apps/api/src/app.ts).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const wrong = [];
for (const dir of ['apps', 'packages']) {
  for (const name of readdirSync(resolve(root, dir))) {
    const file = resolve(root, dir, name, 'package.json');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (JSON.parse(text).version === version) continue;
    if (process.argv.includes('--write')) writeFileSync(file, text.replace(/"version": "[^"]*"/, `"version": "${version}"`));
    else wrong.push(`${dir}/${name}`);
  }
}
const changelog = readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8');
if (!changelog.includes(`## [${version}]`)) wrong.push(`CHANGELOG.md (no "## [${version}]" section)`);
if (wrong.length) {
  console.error(`FAIL version ${version} (root package.json) is missing in: ${wrong.join(', ')}`);
  process.exit(1);
}
console.log(`Version ${version}: PASS`);
