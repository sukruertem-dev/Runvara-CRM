import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ApiEnv } from '@flexa/config';
import type { AiJobView, AiResult, z } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { Queue, Worker, type Job } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { buildTenantContext } from '../../common/guards';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { type TenantRequestContext } from '../../common/request-context';
import { DB, ENV, REDIS } from '../../infra/tokens';
import { fairProcessor, TenantSemaphore } from '../automation/fairness';
import { AiService, authzHash } from './ai.service';
import { AiCollector } from './collector';
import { AiSummaryService } from './summary.service';
import { blockingConnection } from '../../infra/redis';

// The AI job queue (AIP-07, docs/p12-plan.md §5): a person's request goes before scheduled work, a tenant cannot take
// every worker (fairness slots), and a job carries ids only — the worker rebuilds the person's context and gathers the
// data again with their rights. Results are kept for an hour, for the person who asked.

export const AI_QUEUE = 'ai';
const RESULT_SECONDS = 3600;
/** `day`: a person's request (P12a); `summary`: the scheduled daily summary of `date` (P12b, AIS-06). */
type Data = { tenantId: string; userId: string; feature: 'day'; jobId: string } | { tenantId: string; userId: string; feature: 'summary'; jobId: string; date: string };
/** People whose scheduled summary is looked for in one pass. */
const DUE_BATCH = 500;
/** P12d: the morning's summaries are spread over this window (a fixed offset per person), not all at 08:30. */
export const SUMMARY_SPREAD_MS = 10 * 60_000;

/** A person's fixed place in the spread window: the same every day, different across people. */
export function spreadDelay(userId: string, windowMs: number): number {
  if (windowMs <= 0) return 0;
  return createHash('sha256').update(userId).digest().readUInt32BE(0) % windowMs;
}
/** `authz`: the rights fingerprint the result was computed with; a result is shown only under the same rights. */
type Stored = { userId: string; status: 'queued' | 'running' | 'done' | 'failed'; result: z.output<typeof AiResult> | null; createdAt: string; authz?: string };

@Injectable()
export class AiAssistant {
  constructor(private readonly ai: AiService, private readonly collector: AiCollector) {}

  /** The caller's day: always the packet; a checked narrative when the model is there. */
  async day(t: TenantRequestContext): Promise<z.output<typeof AiResult>> {
    authorize(t, 'ai_assistant.summary.own');
    const packet = await this.collector.day(t, await this.ai.language(t));
    return this.ai.narrate(t, 'day', packet, { task: 'a short summary of the person\'s working day', sections: ['priorities', 'risks', 'wins', 'next'] }, { day: packet.subject });
  }
}

@Injectable()
export class AiJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('ai-jobs');
  private readonly queue: Queue<Data>;
  private readonly fair: TenantSemaphore;
  private worker: Worker<Data> | null = null;

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: ApiEnv,
    private readonly assistant: AiAssistant,
    private readonly summaries: AiSummaryService,
  ) {
    this.queue = new Queue<Data>(AI_QUEUE, { connection: redis, defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 2_000 }, removeOnComplete: 1000, removeOnFail: 5000 } });
    this.fair = new TenantSemaphore(redis, 'ai', env.AI_TENANT_CONCURRENCY, env.AI_TIMEOUT_MS + 60_000);
  }

  onModuleInit(): void {
    if (this.env.EVENT_CONSUMERS) this.startWorker();
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.queue.close();
  }

  private key(tenantId: string, id: string): string {
    return `tenant:${tenantId}:ai:job:${id}`;
  }

  /** Runs jobs in this process (the automation service; tests call it directly). */
  startWorker(): void {
    if (this.worker) return;
    const processor = fairProcessor<Data>(this.fair, (d) => d.tenantId, (job: Job<Data>) => this.process(job.data));
    this.worker = new Worker<Data>(AI_QUEUE, processor, { connection: blockingConnection(this.redis), concurrency: 4 });
    this.worker.on('failed', (job, err) => { this.log.warn(`AI job ${String(job?.id)} failed: ${err.message}`); });
  }

  /** A person's request: priority 1 (scheduled work uses higher numbers, later). */
  async enqueue(t: TenantRequestContext, feature: 'day'): Promise<z.output<typeof AiJobView>> {
    authorize(t, 'ai_assistant.summary.own');
    const jobId = randomUUID();
    const stored: Stored = { userId: t.principal.userId, status: 'queued', result: null, createdAt: new Date().toISOString() };
    await this.redis.set(this.key(t.tenant.id, jobId), JSON.stringify(stored), 'EX', RESULT_SECONDS);
    await this.queue.add('narrate', { tenantId: t.tenant.id, userId: t.principal.userId, feature, jobId }, { jobId, priority: 1 });
    return { id: jobId, status: 'queued', result: null, createdAt: stored.createdAt };
  }

  /** Every five minutes (catalogue `ai.summary.daily`): queues the scheduled summaries that are due. The job id is the
   *  person and their local day, so a summary waiting or running is not queued twice; the delivery claims its row. */
  async scheduleDue(spreadMs = SUMMARY_SPREAD_MS): Promise<number> {
    const due = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; user_id: string; day: string }>(sql`
      SELECT tenant_id, user_id, to_char(day, 'YYYY-MM-DD') AS day FROM app.ai_summaries_due(${DUE_BATCH})`)).rows);
    for (const d of due) {
      const jobId = `summary-${d.tenant_id}-${d.user_id}-${d.day}`;
      await this.queue.add('summary', { tenantId: d.tenant_id, userId: d.user_id, feature: 'summary', jobId, date: d.day }, { jobId, priority: 10, delay: spreadDelay(d.user_id, spreadMs) });
    }
    return due.length;
  }

  async get(t: TenantRequestContext, id: string): Promise<z.output<typeof AiJobView>> {
    authorize(t, 'ai_assistant.summary.own');
    const raw = /^[0-9a-f-]{36}$/i.test(id) ? await this.redis.get(this.key(t.tenant.id, id)) : null;
    const s = raw ? (JSON.parse(raw) as Stored) : null;
    // Another person's job, or another tenant's, does not exist for the caller.
    if (!s || s.userId !== t.principal.userId) throw new ProblemError('NOT_FOUND');
    // A result computed under other rights (a role, segment, policy or rights version changed since) is not shown:
    // what it holds may no longer be the caller's to see. They ask again.
    if (s.result && s.authz !== authzHash(t)) {
      await this.redis.del(this.key(t.tenant.id, id));
      throw new ProblemError('NOT_FOUND');
    }
    return { id, status: s.status, result: s.result, createdAt: s.createdAt };
  }

  private async update(data: Data, patch: Partial<Stored>): Promise<void> {
    const k = this.key(data.tenantId, data.jobId);
    const raw = await this.redis.get(k);
    if (!raw) return;
    await this.redis.set(k, JSON.stringify({ ...(JSON.parse(raw) as Stored), ...patch }), 'EX', RESULT_SECONDS);
  }

  /** The person's context again (rights may have changed since the request); a former member's job is dropped. */
  async process(data: Data): Promise<void> {
    await this.update(data, { status: 'running' });
    let t: TenantRequestContext;
    try {
      t = await buildTenantContext(this.db, { userId: data.userId, sessionId: 'ai-job', tenantId: data.tenantId, amr: [] });
    } catch {
      await this.update(data, { status: 'failed' });
      return;
    }
    if (!t.authz.enabledModules.has('ai_assistant')) {
      await this.update(data, { status: 'failed' });
      return;
    }
    if (data.feature === 'summary') {
      await this.summaries.deliverScheduled(t, data.date);
      return;
    }
    const result = await this.assistant.day(t);
    await this.update(data, { status: 'done', result, authz: authzHash(t) });
  }

  /** Test helper: jobs still waiting or running. */
  async pending(): Promise<number> {
    const c = await this.queue.getJobCounts('waiting', 'active', 'delayed', 'prioritized');
    return Object.values(c).reduce((a, b) => a + b, 0);
  }
}
