import { Inject, Injectable } from '@nestjs/common';
import type { ApiEnv } from '@flexa/config';
import { sql, type Db, type DbHandle } from '@flexa/db';
import { createHash, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { ENV, REDIS, REPORT_DB } from '../../infra/tokens';
import { TenantSemaphore } from '../automation/fairness';

// Where report queries run (ADR-0028 §4–6): the report pool (a read replica when configured), in a read-only
// transaction with a statement timeout, at most N at a time per tenant, results cached per person and rights.

const WAIT_MS = 2_000;
const POLL_MS = 100;

const isTimeout = (e: unknown): boolean => {
  const err = (e as { cause?: unknown }).cause ?? e;
  return (err as { code?: string }).code === '57014';
};

@Injectable()
export class ReportReadModel {
  private readonly slots: TenantSemaphore;

  constructor(@Inject(REPORT_DB) private readonly db: DbHandle, @Inject(REDIS) private readonly redis: Redis, @Inject(ENV) private readonly env: ApiEnv) {
    this.slots = new TenantSemaphore(redis, 'reports', env.REPORT_TENANT_CONCURRENCY, env.REPORT_STATEMENT_TIMEOUT_MS + 30_000);
  }

  /** Runs `fn` as the caller on the report pool, read-only, under the tenant's concurrency limit. */
  async read<T>(t: TenantRequestContext, fn: (tx: Db) => Promise<T>): Promise<T> {
    const holder = randomUUID();
    const deadline = Date.now() + WAIT_MS;
    while (!(await this.slots.acquire(t.tenant.id, holder))) {
      if (Date.now() >= deadline) throw new ProblemError('REPORT_BUSY', 'other reports of this workspace are running; try again shortly', {}, { 'retry-after': '5' });
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    try {
      return await this.db.withTenant(dbCtx(t), async (tx) => {
        // SET LOCAL equivalents: the transaction cannot write, and no statement runs longer than the limit. JIT is off:
        // the record predicate's subplans inflate the cost estimate past the JIT threshold, and compiling then takes
        // seconds for a query that runs in tens of milliseconds (docs/perf/p11-reports.md).
        await tx.execute(sql`SELECT set_config('transaction_read_only', 'on', true), set_config('statement_timeout', ${String(this.env.REPORT_STATEMENT_TIMEOUT_MS)}, true),
          set_config('jit', 'off', true)`);
        return fn(tx);
      });
    } catch (e) {
      if (isTimeout(e)) throw new ProblemError('REPORT_TIMEOUT', 'the report took too long; narrow the period or the filter');
      throw e;
    } finally {
      await this.slots.release(t.tenant.id, holder);
    }
  }

  /** The cache key of a result: the person, their rights version, segments and the normalized query. */
  key(t: TenantRequestContext, what: unknown): string {
    const h = createHash('sha256').update(JSON.stringify({
      u: t.principal.userId, v: t.authz.authzVersion, e: t.authz.tenantAuthzEpoch, s: [...t.segments].sort(), c: t.tenant.currency, z: t.tenant.timezone, p: [...(t.authz.enabledPolicies ?? [])].sort(), w: what,
    })).digest('hex');
    return `tenant:${t.tenant.id}:report:${h}`;
  }

  async cached<T>(key: string, compute: () => Promise<T>): Promise<{ value: T; cached: boolean }> {
    const ttl = this.env.REPORT_CACHE_SECONDS;
    if (ttl > 0) {
      const hit = await this.redis.get(key);
      if (hit) return { value: JSON.parse(hit) as T, cached: true };
    }
    const value = await compute();
    if (ttl > 0) await this.redis.set(key, JSON.stringify(value), 'EX', ttl);
    return { value, cached: false };
  }
}
