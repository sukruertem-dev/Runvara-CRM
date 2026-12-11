import { Controller, Get, Headers, Inject, Res, type OnModuleDestroy } from '@nestjs/common';
import { eventShardQueue, EVENTS_QUEUE, MAIL_QUEUE } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { safeEqual } from '@flexa/security';
import { Queue } from 'bullmq';
import type { FastifyReply } from 'fastify';
import { ProblemError } from '../../common/problem';
import { gauge, type HttpMetrics } from '../../infra/metrics';
import { DB, ENV, HTTP_METRICS, REDIS, type ApiEnv, type Redis } from '../../infra/tokens';
import { AI_QUEUE } from '../ai/ai-jobs.service';
import { SCHEDULE_QUEUE, SLA_CHECK_QUEUE } from '../automation/queues';
import { DELIVERY_QUEUE } from '../integrations/webhooks.service';
import { EXPORTS_QUEUE } from '../privacy/exports.service';
import { PUSH_QUEUE } from '../records/push.service';

const OPS_HELP: Record<string, string> = {
  outbox_backlog: 'Domain events not yet published by the relay.',
  outbox_oldest_seconds: 'Age of the oldest unpublished domain event.',
  dead_letters_open: 'Automation dead letters not replayed.',
  webhook_deliveries_dead_24h: 'Webhook deliveries given up in the last 24 hours.',
  webhook_deliveries_failing_24h: 'Webhook deliveries failing and being retried, created in the last 24 hours.',
  call_events_unprocessed: 'PBX events older than a minute still waiting to be applied.',
  telephony_unrouted_1h: 'PBX events that matched no tenant in the last hour.',
};

/** GET /metrics (P13c §21, docs/ops/observability.md): Prometheus text. Off (404) unless METRICS_TOKEN is set; then
 *  only with `Authorization: Bearer <METRICS_TOKEN>`. Totals over the platform: no tenant, user or record appears. */
@Controller()
export class MetricsController implements OnModuleDestroy {
  private readonly queues: Queue[];
  private readonly slaQueue: Queue;

  constructor(
    @Inject(DB) private readonly db: DbHandle,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: ApiEnv,
    @Inject(HTTP_METRICS) private readonly http: HttpMetrics,
  ) {
    const names = [EVENTS_QUEUE, ...Array.from({ length: env.EVENT_SHARDS }, (_, i) => eventShardQueue(i)), SCHEDULE_QUEUE, SLA_CHECK_QUEUE,
      MAIL_QUEUE, DELIVERY_QUEUE, PUSH_QUEUE, EXPORTS_QUEUE, AI_QUEUE];
    this.queues = names.map((name) => new Queue(name, { connection: redis }));
    this.slaQueue = this.queues[names.indexOf(SLA_CHECK_QUEUE)] ?? new Queue(SLA_CHECK_QUEUE, { connection: redis });
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.queues.map((q) => q.close()));
  }

  @Get('metrics')
  async metrics(@Headers('authorization') authorization: string | undefined, @Res({ passthrough: true }) reply: FastifyReply): Promise<string> {
    const token = this.env.METRICS_TOKEN;
    if (!token) throw new ProblemError('NOT_FOUND');
    if (!authorization?.startsWith('Bearer ') || !safeEqual(authorization.slice(7), token)) throw new ProblemError('UNAUTHENTICATED');

    const out: string[] = [...this.http.render()];
    const dbUp = await this.db.ping().then(() => 1, () => 0);
    const redisUp = await this.redis.ping().then(() => 1, () => 0);
    out.push(...gauge('flexa_dependency_up', 'Whether the API reaches the dependency (1) or not (0).', [
      { labels: { dependency: 'postgres' }, value: dbUp }, { labels: { dependency: 'redis' }, value: redisUp }]));

    if (dbUp) {
      const rows = await this.db.withAnonymous(async (tx) => (await tx.execute<{ name: string; value: number }>(sql`SELECT name, value FROM app.ops_metrics()`)).rows);
      for (const r of rows) out.push(...gauge(`flexa_${r.name}`, OPS_HELP[r.name] ?? r.name, [{ value: r.value }]));
    }

    if (redisUp) {
      const counts = await Promise.all(this.queues.map(async (q) => ({ name: q.name, c: await q.getJobCounts('wait', 'active', 'delayed', 'failed') })));
      const series = counts.flatMap(({ name, c }) => Object.entries(c).map(([state, n]) => ({ labels: { queue: name, state }, value: n })));
      out.push(...gauge('flexa_queue_jobs', 'Jobs per queue and state (BullMQ).', series));
      // The SLA check runs every minute. Its queue also carries the digest, usage and call jobs: only the `check` job
      // says whether SLA clocks are being looked at (the queue keeps its last 100 completed jobs).
      const last = (await this.slaQueue.getJobs(['completed'], 0, 99, false)).find((j) => j.name === 'check');
      const age = last?.finishedOn ? (Date.now() - last.finishedOn) / 1000 : Number.NaN;
      out.push(...gauge('flexa_sla_check_last_success_age_seconds', 'Seconds since the SLA check last completed (NaN: never).', [{ value: age }]));
    }

    void reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').header('cache-control', 'no-store');
    return `${out.join('\n')}\n`;
  }
}
