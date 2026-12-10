import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { superQuery } from '@flexa/db/testing';
import { Client, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';
import { TcpProxy } from './support/tcp-proxy';

// P13c (docs/p13-plan.md §17): Redis and PostgreSQL outages. The API's connections go through an in-process TCP proxy
// that either drops them ('reset') or stops answering ('blackhole', a hung network). No request may hang: it answers
// within a bound, with 503 UPSTREAM_UNAVAILABLE and Retry-After when it needs the missing service, and the API is
// whole again as soon as the service is back.

let h: Harness;
let redisProxy: TcpProxy;
let dbProxy: TcpProxy;
type W = Awaited<ReturnType<typeof signupAndLogin>>;
let w: W;
let anon: Client;

beforeAll(async () => {
  const r = new URL(process.env.TEST_REDIS_URL!);
  const d = new URL(process.env.TEST_DATABASE_URL!);
  redisProxy = await new TcpProxy(r.hostname, Number(r.port)).listen();
  dbProxy = await new TcpProxy(d.hostname, Number(d.port)).listen();
  h = await startHarness({ REDIS_URL: redisProxy.url(process.env.TEST_REDIS_URL!), DATABASE_URL: dbProxy.url(process.env.TEST_DATABASE_URL!) });
  w = await signupAndLogin(h);
  anon = new Client(h.app);
});
afterAll(async () => {
  redisProxy.up();
  dbProxy.up();
  await h.close();
  await redisProxy.close();
  await dbProxy.close();
});

const sql = (text: string, values: unknown[] = []) => superQuery<Record<string, unknown>>(process.env.TEST_SUPER_DATABASE_URL!, text, values);

/** The answer and how long it took; a request that does not answer in 10 s fails the test instead of hanging it. */
async function answer(p: Promise<Res>): Promise<{ status: number; code: unknown; retryAfter: string | undefined; ms: number }> {
  const t = Date.now();
  const r = await Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => { reject(new Error('no answer in 10 s')); }, 10_000))]);
  const retry = r.headers['retry-after'];
  return { status: r.status, code: r.body.code, retryAfter: retry === undefined ? undefined : String(retry), ms: Date.now() - t };
}

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('not recovered in time');
    await new Promise((r) => setTimeout(r, 250));
  }
}

const unavailable = { status: 503, code: 'UPSTREAM_UNAVAILABLE', retryAfter: '5' };

describe.each(['reset', 'blackhole'] as const)('Redis outage (%s)', (mode) => {
  it('reads and writes go on; login is refused with 503 (no brute-force protection without Redis); nothing hangs; recovers', async () => {
    const title = uniq('kesinti');
    redisProxy.down(mode);
    try {
      const ready = await answer(anon.get('/readyz'));
      expect(ready).toMatchObject({ status: 503 });
      expect(ready.ms).toBeLessThan(3_000);

      // The per-IP and per-tenant request limits stay open; the records quota is measured in the database.
      const list = await answer(w.c.get('/v1/tasks'));
      expect(list.status).toBe(200);
      expect(list.ms).toBeLessThan(4_000);
      const created = await answer(w.c.post('/v1/tasks', { title }));
      expect(created.status).toBe(201);
      expect(created.ms).toBeLessThan(6_000);

      const login = await answer(anon.post('/v1/auth/login', { email: 'kimse@firma.test', password: 'yanlis-parola-1' }));
      expect(login).toMatchObject(unavailable);
      expect(login.ms).toBeLessThan(4_000);
    } finally {
      redisProxy.up();
    }
    await until(async () => (await anon.get('/readyz')).status === 200);
    expect((await w.c.get('/v1/tasks')).status).toBe(200);
    // The task was written once and its event is in the outbox (Redis is not on the event path).
    const rows = await sql(`SELECT id::text FROM tasks WHERE tenant_id = $1 AND title = $2`, [w.tenantId, title]);
    expect(rows).toHaveLength(1);
    expect(await sql(`SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = $1 AND resource_id = $2`, [w.tenantId, rows[0]?.id])).toEqual([{ n: 1 }]);
    const again = await anon.post('/v1/auth/login', { email: 'kimse@firma.test', password: 'yanlis-parola-1' });
    expect(again.status).toBe(401);
  }, 60_000);
});

describe.each(['reset', 'blackhole'] as const)('database outage (%s)', (mode) => {
  it('answers 503 with Retry-After within seconds, never hangs, and the pool is whole again afterwards', async () => {
    dbProxy.down(mode);
    try {
      const ready = await answer(anon.get('/readyz'));
      expect(ready).toMatchObject({ status: 503 });
      expect(ready.ms).toBeLessThan(3_000);
      // More requests than the pool has connections (5): none of them keeps one.
      const many = await Promise.all(Array.from({ length: 8 }, () => answer(w.c.get('/v1/tasks'))));
      for (const r of many) {
        expect(r).toMatchObject(unavailable);
        expect(r.ms).toBeLessThan(8_000);
      }
    } finally {
      dbProxy.up();
    }
    await until(async () => (await anon.get('/readyz')).status === 200);
    const after = await Promise.all(Array.from({ length: 10 }, () => w.c.get('/v1/tasks')));
    expect(after.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect((await w.c.post('/v1/tasks', { title: uniq('sonra') })).status).toBe(201);
  }, 90_000);
});
