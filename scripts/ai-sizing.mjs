#!/usr/bin/env node
// AI sizing (P12a, G11 "boyutlandırma ölçümü"): measures a model server — latency, tokens per second and how often the
// answer passes the output check — at several concurrency levels, with the prompt the daily summary uses. Measured, not
// estimated; the result goes to docs/ai/sizing.md.
//
//   node scripts/ai-sizing.mjs [--url http://127.0.0.1:11434] [--model qwen3:1.7b] [--runs 6] [--levels 1,2,4] [--write]
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { Gateway, OpenAiCompatibleProvider, buildMessages, validateNarrative } = require(resolve(root, 'packages/ai-gateway/dist/index.js'));

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const url = arg('url', 'http://127.0.0.1:11434');
const model = arg('model', 'qwen3:1.7b');
const runs = Number(arg('runs', '6'));
const levels = arg('levels', '1,2,4').split(',').map(Number);
const write = process.argv.includes('--write');

// A typical day packet: six metrics, ten tasks (as the collector builds it).
const packet = {
  subject: 'Ayşe Yılmaz · 2026-11-30',
  truncated: 4,
  metrics: {
    open_tasks: { label: 'Açık görevler', value: 14, unit: 'count' },
    overdue_tasks: { label: 'Geciken görevler', value: 3, unit: 'count' },
    closed_today: { label: 'Bugün kapanan görevler', value: 5, unit: 'count' },
    open_opps: { label: 'Açık fırsatlar', value: 7, unit: 'count' },
    pipeline: { label: 'Açık fırsat tutarı', value: '184500.00', unit: 'money' },
    calls_today: { label: 'Bugün cevaplanan çağrılar', value: 11, unit: 'count' },
  },
  items: Array.from({ length: 10 }, (_, i) => ({
    id: `task:${String(i)}`, type: 'task', recordId: `00000000-0000-4000-8000-00000000000${String(i % 10)}`,
    title: ['Teklifi gönder', 'Müşteriyi ara', 'Sözleşme taslağı', 'Demo hazırlığı', 'Fiyat onayı', 'Toplantı notları', 'Ödeme hatırlatması', 'Sipariş kontrolü', 'Şikâyet yanıtı', 'Haftalık rapor'][i],
    fields: { due: i < 3 ? '2026-11-28' : '2026-12-02', overdue: i < 3, priority: (i % 4) + 1 },
  })),
};
const sections = ['priorities', 'risks', 'wins', 'next'];
const messages = buildMessages({ task: 'a short summary of the person\'s working day', sections, language: 'tr', glossary: [] }, packet);

const gw = new Gateway({ retries: 0 });
const provider = new OpenAiCompatibleProvider('sizing', url);
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : null;
};

async function one() {
  const started = performance.now();
  try {
    const r = await gw.complete(provider, { model, messages, maxTokens: 700, temperature: 0.2, json: true, noReasoning: true, timeoutMs: 600_000 });
    const ms = performance.now() - started;
    const v = validateNarrative(r.text, packet, sections);
    return { ok: true, ms, tokens: r.usage.completionTokens, prompt: r.usage.promptTokens, valid: v.ok, reason: v.ok ? null : v.reason };
  } catch (e) {
    return { ok: false, ms: performance.now() - started, error: e.code ?? e.message };
  }
}

console.log(`model ${model} at ${url}; ${String(runs)} requests per level`);
await one(); // warm-up: loads the model into memory
const results = [];
for (const c of levels) {
  const out = [];
  const started = performance.now();
  for (let i = 0; i < runs; i += c) out.push(...(await Promise.all(Array.from({ length: Math.min(c, runs - i) }, one))));
  const wall = (performance.now() - started) / 1000;
  const good = out.filter((x) => x.ok);
  const tokens = good.reduce((a, x) => a + x.tokens, 0);
  const row = {
    concurrency: c, requests: out.length, failed: out.length - good.length,
    p50: pct(good.map((x) => x.ms), 50), p95: pct(good.map((x) => x.ms), 95),
    tokensPerSecond: tokens / wall, promptTokens: good[0]?.prompt ?? null, completionTokens: good.length ? Math.round(tokens / good.length) : null,
    valid: good.filter((x) => x.valid).length, reasons: [...new Set(good.filter((x) => !x.valid).map((x) => x.reason))],
    errors: [...new Set(out.filter((x) => !x.ok).map((x) => x.error))],
  };
  results.push(row);
  console.log(JSON.stringify(row));
}

if (write) {
  const s = (ms) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} sn`);
  const cpu = os.cpus()[0]?.model ?? 'unknown';
  const lines = [
    '# AI boyutlandırma ölçümü (P12a)',
    '',
    `> Ölçüm: ${new Date().toISOString().slice(0, 10)}, \`node scripts/ai-sizing.mjs --write\`. Tahmin değil ölçümdür; donanım değişince yeniden çalıştırılır.`,
    '',
    '## Ortam',
    `- Model: \`${model}\` (Ollama, Compose \`ai\` profili, CPU, 2,5 GB bellek sınırı, \`OLLAMA_NUM_PARALLEL=2\`).`,
    `- Makine: ${cpu}, ${String(os.cpus().length)} mantıksal çekirdek (Docker Desktop sanal makinesi, yaklaşık 3,7 GB bellek).`,
    `- İstem: günlük özet istemi; altı metrik ve on görev, ${String(results[0]?.promptTokens ?? '–')} istem tokeni. En çok 700 yanıt tokeni, JSON kipi.`,
    `- Her düzeyde ${String(runs)} istek; ilk ısınma isteği ölçüme girmez.`,
    '',
    '## Sonuç',
    '| Eşzamanlılık | İstek | Hata | p50 | p95 | Token/sn (toplam) | Ort. yanıt tokeni | Doğrulamadan geçen |',
    '|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${String(r.concurrency)} | ${String(r.requests)} | ${String(r.failed)} | ${s(r.p50)} | ${s(r.p95)} | ${r.tokensPerSecond.toFixed(1)} | ${String(r.completionTokens ?? '–')} | ${String(r.valid)}/${String(r.requests - r.failed)}${r.reasons.length ? ` (${r.reasons.join(', ')})` : ''} |`),
    '',
    '## Yorum',
    'SIZING_NOTES',
    '',
  ];
  writeFileSync(resolve(root, 'docs/ai/sizing.md'), lines.join('\n'));
  console.log('written docs/ai/sizing.md');
}
