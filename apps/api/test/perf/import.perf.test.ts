import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { signupAndLogin, startHarness, type Harness } from '../harness';

// AC-F7-3 (docs/p11-plan.md §3): a 50 000-row CSV import completes in the background and its bad rows are reported.
// The rows go through the record API with the uploader's rights (validation, contact points, timeline, events).
// Written to docs/perf/p11-import.md.
const N = 50_000;
const BAD_EVERY = 1000;

let h: Harness;
beforeAll(async () => { h = await startHarness(); }, 600_000);
afterAll(async () => { await h.close(); });

describe(`import of ${N} rows`, () => {
  it('completes in the background and reports the bad rows', async () => {
    const a = await signupAndLogin(h);
    await a.c.post('/v1/modules/crm/enable');
    // A trial plan allows fewer records than the file holds (the import would stop at the quota).
    await superQuery(process.env.TEST_SUPER_DATABASE_URL!, `UPDATE tenant_plans SET limit_overrides = limit_overrides || '{"records": 1000000}'::jsonb WHERE tenant_id = $1`, [a.tenantId]);
    const lines = ['Ad;Soyad;E-posta;Telefon'];
    for (let i = 1; i <= N; i++) lines.push(`Kişi${String(i)};Toplu;${i % BAD_EVERY === 0 ? 'bozuk' : `k${String(i)}@ornek.test`};+90532${String(1_000_000 + i)}`);
    const upload = await h.app.getHttpAdapter().getInstance().inject({
      method: 'POST', url: '/v1/imports?type=contact&name=elli-bin.csv', payload: lines.join('\n'),
      headers: { authorization: `Bearer ${a.c.accessToken ?? ''}`, 'content-type': 'text/csv' },
    });
    expect(upload.statusCode).toBe(201);
    const id = (JSON.parse(upload.body) as { id: string }).id;
    const mapping = (JSON.parse(upload.body) as { mapping: Record<string, string> }).mapping;
    const t0 = performance.now();
    const run = await a.c.post(`/v1/imports/${id}/run`, { mapping, duplicatePolicy: 'create' });
    expect(run.status).toBe(202);
    let state: Record<string, unknown> = {};
    for (;;) {
      state = (await a.c.get(`/v1/imports/${id}`)).body;
      if (state.status === 'done' || state.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    const seconds = (performance.now() - t0) / 1000;
    expect(state).toMatchObject({ status: 'done', processed: N, created: N - N / BAD_EVERY, failed: N / BAD_EVERY });
    const [counted] = await superQuery<{ n: number }>(process.env.TEST_SUPER_DATABASE_URL!, `SELECT count(*)::int AS n FROM contacts WHERE tenant_id = $1 AND last_name = 'Toplu'`, [a.tenantId]);
    expect(counted?.n).toBe(N - N / BAD_EVERY);
    const out = resolve(__dirname, '../../../../docs/perf');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'p11-import.md'), [
      '# İçe aktarma: 50 000 satır (P11a, AC-F7-3)',
      '',
      `> Üretildi: ${new Date().toISOString()} · \`pnpm --filter @flexa/api test:perf\` · PostgreSQL 18 kapsayıcıda, tek API süreci.`,
      '',
      '| Satır | Oluşturulan | Hatalı (raporlandı) | Süre (sn) | Satır/sn |',
      '|---|---|---|---|---|',
      `| ${String(N)} | ${String(state.created)} | ${String(state.failed)} | ${seconds.toFixed(0)} | ${(N / seconds).toFixed(0)} |`,
      '',
      'Her satır kayıt API’sinden yazılır: doğrulama, iletişim noktaları (telefon E.164), zaman çizelgesi ve olay dahil. İş 500 satırlık parçalarla, 4 eşzamanlı yazımla ilerler; kirasını her parçada yeniler.',
      '',
    ].join('\n'));
  }, 3_600_000);
});
