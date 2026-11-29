#!/usr/bin/env node
// DS-09 (docs/p10-plan.md §21, ADR-0016): the Data Service API (/dataservice/v1) only ever grows. The OpenAPI document
// built from the contracts is compared with the published copy docs/api/dataservice-v1.openapi.json:
//   - every path, method, parameter, response code and schema property of the copy must still be there;
//   - an enum value must not disappear, a type must not change;
//   - nothing that was optional (or absent) may become required (a request that worked must keep working).
// Additions pass. `--write` stores the current document as the new published copy (after a reviewed, additive change).
// Usage: node scripts/check-dataservice-contract.mjs [--write]   (needs `pnpm --filter @flexa/contracts build`)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { buildDataServiceOpenApi } = require(resolve(root, 'packages/contracts/dist/index.js'));
const published = resolve(root, 'docs/api/dataservice-v1.openapi.json');
// The server URL is environment-specific and not part of the contract.
const current = JSON.parse(JSON.stringify(buildDataServiceOpenApi('https://api.flexacrm.net')));

if (process.argv.includes('--write')) {
  mkdirSync(dirname(published), { recursive: true });
  writeFileSync(published, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`WROTE ${published}`);
  process.exit(0);
}

const base = JSON.parse(readFileSync(published, 'utf8'));
const errors = [];
const ref = (doc, s) => (s && s.$ref ? doc.components?.schemas?.[s.$ref.split('/').pop()] ?? {} : s ?? {});

function compare(b, c, at, seen = new Set()) {
  const bs = ref(base, b);
  const cs = ref(current, c);
  const key = `${at}|${b?.$ref ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (bs.type !== undefined && JSON.stringify(bs.type) !== JSON.stringify(cs.type)) errors.push(`${at}: type ${JSON.stringify(bs.type)} → ${JSON.stringify(cs.type)}`);
  if (Array.isArray(bs.enum)) {
    for (const v of bs.enum) if (!(cs.enum ?? []).includes(v)) errors.push(`${at}: enum value ${JSON.stringify(v)} removed`);
  }
  if (bs.properties) {
    const before = new Set(bs.required ?? []);
    for (const [name, sub] of Object.entries(bs.properties)) {
      if (!cs.properties?.[name]) errors.push(`${at}.${name}: property removed`);
      else compare(sub, cs.properties[name], `${at}.${name}`, seen);
    }
    for (const r of cs.required ?? []) if (!before.has(r)) errors.push(`${at}.${r}: became required`);
  }
  if (bs.items) compare(bs.items, cs.items, `${at}[]`, seen);
  for (const k of ['anyOf', 'oneOf', 'allOf']) {
    (bs[k] ?? []).forEach((s, i) => { if (!cs[k]?.[i]) errors.push(`${at}.${k}[${i}]: removed`); else compare(s, cs[k][i], `${at}.${k}[${i}]`, seen); });
  }
  if (bs.additionalProperties && typeof bs.additionalProperties === 'object') compare(bs.additionalProperties, cs.additionalProperties, `${at}{}`, seen);
}

for (const [path, ops] of Object.entries(base.paths ?? {})) {
  for (const [method, op] of Object.entries(ops)) {
    const cur = current.paths?.[path]?.[method];
    const at = `${method.toUpperCase()} ${path}`;
    if (!cur) { errors.push(`${at}: removed`); continue; }
    const curParams = new Map((cur.parameters ?? []).map((p) => [`${p.in}:${p.name}`, p]));
    const baseParams = new Set((op.parameters ?? []).map((p) => `${p.in}:${p.name}`));
    for (const p of op.parameters ?? []) {
      const q = curParams.get(`${p.in}:${p.name}`);
      if (!q) errors.push(`${at}: parameter ${p.in} ${p.name} removed`);
      else {
        if (!p.required && q.required) errors.push(`${at}: parameter ${p.name} became required`);
        compare(p.schema, q.schema, `${at} param ${p.name}`);
      }
    }
    for (const [k, q] of curParams) if (!baseParams.has(k) && q.required) errors.push(`${at}: new required parameter ${q.name}`);
    for (const [type, body] of Object.entries(op.requestBody?.content ?? {})) {
      const cb = cur.requestBody?.content?.[type];
      if (!cb) errors.push(`${at}: request body ${type} removed`);
      else compare(body.schema, cb.schema, `${at} body`);
    }
    for (const [status, res] of Object.entries(op.responses ?? {})) {
      const cr = cur.responses?.[status];
      if (!cr) { errors.push(`${at}: response ${status} removed`); continue; }
      for (const [type, body] of Object.entries(res.content ?? {})) {
        const cb = cr.content?.[type];
        if (!cb) errors.push(`${at} ${status}: content ${type} removed`);
        else compare(body.schema, cb.schema, `${at} ${status}`);
      }
    }
  }
}
if (base.info?.version && current.info?.version && current.info.version.split('.')[0] !== base.info.version.split('.')[0]) {
  errors.push(`major version ${base.info.version} → ${current.info.version}: a breaking change is a new API (/dataservice/v2), not this one`);
}
const added = Object.keys(current.paths ?? {}).filter((p) => !base.paths?.[p]);
console.log(errors.length
  ? `FAIL (${errors.length})\n${errors.join('\n')}`
  : `PASS dataservice v${current.info.version}: ${Object.keys(current.paths).length} paths${added.length ? `, ${added.length} new` : ''}; nothing removed or tightened`);
process.exit(errors.length ? 1 : 0);
