import { randomBytes } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { blockingConnection } from '../src/infra/redis';
import { SLA_CHECK_QUEUE } from '../src/modules/automation/queues';
import { signupAndLogin, startHarness, type Harness } from './harness';

// P13c (docs/p13-plan.md §21): GET /metrics exists only with METRICS_TOKEN set and answers only to that bearer token;
// it carries platform totals (error rate, latency, outbox, dead letters, queues, SLA worker, dependencies) and nothing
// that names a tenant, a person or a record.

const TOKEN = randomBytes(24).toString('hex');
let off: Harness;
let on: Harness;
beforeAll(async () => {
  [off, on] = await Promise.all([startHarness(), startHarness({ METRICS_TOKEN: TOKEN })]);
});
afterAll(async () => {
  await Promise.all([off.close(), on.close()]);
});

const scrape = async (h: Harness, auth?: string) => {
  const r = await h.app.getHttpAdapter().getInstance().inject({ method: 'GET', url: '/metrics', headers: auth ? { authorization: auth } : {} });
  return { status: r.statusCode, text: r.payload, type: String(r.headers['content-type']) };
};
const value = (text: string, series: string): number => {
  const line = text.split('\n').find((l) => l.startsWith(`${series} `));
  if (!line) throw new Error(`no series ${series}`);
  return Number(line.slice(series.length + 1));
};

describe('GET /metrics', () => {
  it('does not exist without METRICS_TOKEN; with it, answers only to the token', async () => {
    expect((await scrape(off, `Bearer ${TOKEN}`)).status).toBe(404);
    expect((await scrape(on)).status).toBe(401);
    expect((await scrape(on, `Bearer ${TOKEN}x`)).status).toBe(401);
    expect((await scrape(on, TOKEN)).status).toBe(401);
    const ok = await scrape(on, `Bearer ${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(ok.type).toContain('text/plain; version=0.0.4');
  });

  it('carries the platform totals and nothing about a tenant, a person or a record', async () => {
    const w = await signupAndLogin(on);
    const created = await w.c.post('/v1/tasks', { title: 'Metrik dışında kalmalı' });
    expect(created.status).toBe(201);
    expect((await w.c.get('/v1/tasks/00000000-0000-7000-8000-000000000000')).status).toBe(404);
    const [event] = await superQuery<{ id: string }>(process.env.TEST_SUPER_DATABASE_URL!, `SELECT id::text FROM outbox_events WHERE tenant_id = $1 LIMIT 1`, [w.tenantId]);
    await superQuery(process.env.TEST_SUPER_DATABASE_URL!, `INSERT INTO dead_letters (tenant_id, consumer, event_id, event, error, attempts) VALUES ($1, 'metrics-test', $2, '{}', 'x', 5)`, [w.tenantId, event?.id]);

    const { text } = await scrape(on, `Bearer ${TOKEN}`);
    expect(value(text, 'flexa_dependency_up{dependency="postgres"}')).toBe(1);
    expect(value(text, 'flexa_dependency_up{dependency="redis"}')).toBe(1);
    expect(value(text, 'flexa_http_requests_total{status_class="2xx"}')).toBeGreaterThan(0);
    expect(value(text, 'flexa_http_requests_total{status_class="4xx"}')).toBeGreaterThan(0);
    expect(value(text, 'flexa_http_request_duration_seconds_count{status_class="2xx"}')).toBe(value(text, 'flexa_http_requests_total{status_class="2xx"}'));
    expect(value(text, 'flexa_dead_letters_open')).toBeGreaterThanOrEqual(1);
    expect(value(text, 'flexa_outbox_backlog')).toBeGreaterThanOrEqual(0);
    expect(value(text, 'flexa_outbox_oldest_seconds')).toBeGreaterThanOrEqual(0);
    for (const s of ['webhook_deliveries_dead_24h', 'webhook_deliveries_failing_24h', 'call_events_unprocessed', 'telephony_unrouted_1h']) {
      expect(value(text, `flexa_${s}`)).toBeGreaterThanOrEqual(0);
    }
    expect(value(text, 'flexa_queue_jobs{queue="mail",state="wait"}')).toBeGreaterThanOrEqual(0);
    expect(value(text, 'flexa_queue_jobs{queue="sla-check",state="failed"}')).toBeGreaterThanOrEqual(0);
    expect(text).toMatch(/^flexa_sla_check_last_success_age_seconds (NaN|[0-9.]+)$/m);

    // Nothing that names a tenant, a person or a record.
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(text).not.toContain(w.email);
    expect(text).not.toContain('Metrik dışında');
    // Every line is a comment or a series of the flexa_ namespace.
    for (const line of text.trim().split('\n')) expect(line).toMatch(/^(# (HELP|TYPE) flexa_|flexa_)/);
  });

  it('takes the SLA age from the SLA check only, not from the other jobs of its queue', async () => {
    const age = async () => value((await scrape(on, `Bearer ${TOKEN}`)).text, 'flexa_sla_check_last_success_age_seconds');
    const queue = new Queue(SLA_CHECK_QUEUE, { connection: on.redis });
    await queue.obliterate({ force: true });
    const worker = new Worker(SLA_CHECK_QUEUE, () => Promise.resolve(), { connection: blockingConnection(on.redis) });
    const run = async (name: string) => {
      const done = new Promise<void>((resolve) => { worker.once('completed', () => { resolve(); }); });
      await queue.add(name, {});
      await done;
    };
    try {
      await run('usage-flush');
      expect(await age()).toBeNaN();
      await run('check');
      await run('usage-flush');
      expect(await age()).toBeLessThan(30);
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });
});
