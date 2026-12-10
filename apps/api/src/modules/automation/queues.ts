import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { DomainEvent, eventQueueFor, EVENTS_QUEUE, eventShardQueue } from '@flexa/contracts';
import { sql, type DbHandle } from '@flexa/db';
import { Queue, Worker, type Job } from 'bullmq';
import { DB, ENV, REDIS, type ApiEnv, type Redis } from '../../infra/tokens';
import { ApprovalsService } from '../approvals/approvals.service';
import { TargetsService } from '../approvals/targets.service';
import { QuotesService } from '../quotes/quotes.service';
import { B2bService } from '../quotes/b2b.service';
import { ForecastService } from '../quotes/forecast.service';
import { RfmService } from '../customers/rfm.service';
import { CallCenterService } from '../telephony/call-center.service';
import { CallsService } from '../telephony/calls.service';
import { ReconcileService } from '../telephony/reconcile.service';
import { RecordingsService } from '../telephony/recordings.service';
import { AriGatewayService } from '../telephony/ari-gateway.service';
import { DsClientsService } from '../dataservice/clients.service';
import { DsIngestService } from '../dataservice/ingest.service';
import { DsLookupService } from '../dataservice/lookup.service';
import { RecordImportService } from '../transfer/record-import.service';
import { UserPrivacyService } from '../privacy/user-privacy.service';
import { SlaService } from '../integrations/sla.service';
import { WebhooksService } from '../integrations/webhooks.service';
import { DeliveryService } from '../records/delivery.service';
import { PushService } from '../records/push.service';
import { DigestService } from '../records/digest.service';
import { StreamService } from '../records/stream.service';
import { DeletionService } from '../privacy/deletion.service';
import { ExportsService } from '../privacy/exports.service';
import { QuotaService } from '../usage/quota.service';
import { UsageService } from '../usage/usage.service';
import { eventBackoff } from './backoff';
import { fairProcessor, TenantSemaphore } from './fairness';
import { AutomationRunner, EVENT_ATTEMPTS } from './runner.service';
import { SavedReportsService } from '../reports/saved.service';
import { ReportSummaryService } from '../reports/summary.service';
import { DialerCampaignsService } from '../dialer/campaigns.service';
import { AiJobsService } from '../ai/ai-jobs.service';
import { AiReportDefinitionsService } from '../ai/report-definitions.service';
import { blockingConnection } from '../../infra/redis';

export const SCHEDULE_QUEUE = 'automation-schedule';
export const SLA_CHECK_QUEUE = 'sla-check';

export { eventBackoff };

export const EVENT_JOB_OPTIONS = {
  attempts: EVENT_ATTEMPTS,
  backoff: { type: 'custom' },
  removeOnComplete: { age: 24 * 3600, count: 100_000 },
  removeOnFail: { age: 14 * 24 * 3600 },
} as const;

/** Queues of the automation engine. Consumers run only where EVENT_CONSUMERS=true (the `automation` service). */
@Injectable()
export class AutomationQueues implements OnModuleInit, OnApplicationShutdown {
  private readonly log = new Logger('automation-queues');
  /** Legacy single event queue, still consumed so that events relayed before sharding drain. */
  readonly events: Queue;
  /** Event shards (ADR-0014 §4): a tenant's events always go to the same shard. */
  readonly shards: Queue[];
  readonly schedule: Queue;
  private readonly fair: TenantSemaphore;
  private readonly slaCheckQueue: Queue;
  private workers: Worker[] = [];

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: ApiEnv,
    @Inject(DB) private readonly db: DbHandle,
    private readonly runner: AutomationRunner,
    private readonly sla: SlaService,
    private readonly webhooks: WebhooksService,
    private readonly stream: StreamService,
    private readonly digest: DigestService,
    private readonly usage: UsageService,
    private readonly quota: QuotaService,
    private readonly deletion: DeletionService,
    private readonly exportsService: ExportsService,
    private readonly approvals: ApprovalsService,
    private readonly targets: TargetsService,
    private readonly push: PushService,
    private readonly delivery: DeliveryService,
    private readonly quotes: QuotesService,
    private readonly b2b: B2bService,
    private readonly forecast: ForecastService,
    private readonly rfm: RfmService,
    private readonly calls: CallsService,
    private readonly callCenter: CallCenterService,
    private readonly reconcile: ReconcileService,
    private readonly recordings: RecordingsService,
    private readonly ariGateway: AriGatewayService,
    private readonly dsLookup: DsLookupService,
    private readonly dsIngest: DsIngestService,
    private readonly dsClients: DsClientsService,
    private readonly imports: RecordImportService,
    private readonly userPrivacy: UserPrivacyService,
    private readonly savedReports: SavedReportsService,
    private readonly reportSummary: ReportSummaryService,
    private readonly dialer: DialerCampaignsService,
    private readonly aiJobs: AiJobsService,
    private readonly aiDefinitions: AiReportDefinitionsService,
  ) {
    this.events = new Queue(EVENTS_QUEUE, { connection: redis, defaultJobOptions: EVENT_JOB_OPTIONS });
    this.shards = Array.from({ length: env.EVENT_SHARDS }, (_, i) => new Queue(eventShardQueue(i), { connection: redis, defaultJobOptions: EVENT_JOB_OPTIONS }));
    this.fair = new TenantSemaphore(redis, EVENTS_QUEUE, env.EVENT_TENANT_CONCURRENCY);
    this.schedule = new Queue(SCHEDULE_QUEUE, { connection: redis, defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 1000 } });
    this.slaCheckQueue = new Queue(SLA_CHECK_QUEUE, { connection: redis, defaultJobOptions: { removeOnComplete: 100, removeOnFail: 1000 } });
  }

  async onModuleInit(): Promise<void> {
    if (!this.env.EVENT_CONSUMERS) return;
    this.startConsumers();
    await this.syncAllSchedules();
  }

  /** Registers the schedulers of every enabled schedule rule (idempotent; rules edited elsewhere stay in sync). */
  async syncAllSchedules(): Promise<void> {
    const rows = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; rule_id: string; definition: { trigger: { type: string; cron?: string; timezone?: string } } }>(
      sql`SELECT tenant_id, rule_id, definition FROM app.list_schedule_rules()`)).rows);
    for (const r of rows) {
      const tr = r.definition.trigger;
      if (tr.type === 'schedule' && tr.cron) {
        await this.upsertSchedule(r.tenant_id, r.rule_id, tr.cron, tr.timezone ?? 'Europe/Istanbul').catch((e: unknown) => {
          this.log.warn(`schedule for rule ${r.rule_id} not registered: ${(e as Error).message}`);
        });
      }
    }
  }

  /** Starts the event and schedule consumers in this process (also used by tests). */
  startConsumers(): void {
    if (this.workers.length) return;
    const eventWorkers = [EVENTS_QUEUE, ...this.shards.map((q) => q.name)].map((name) => {
      const processor = fairProcessor<{ tenantId?: unknown }>(this.fair, (d) => (typeof d.tenantId === 'string' ? d.tenantId : null), async (job) => {
        const final = job.attemptsMade + 1 >= (job.opts.attempts ?? EVENT_ATTEMPTS);
        await this.dispatch(job.data, final);
      });
      const w = new Worker(name, processor, { connection: blockingConnection(this.redis), concurrency: 8, settings: { backoffStrategy: eventBackoff } });
      w.on('failed', (job, err) => { this.log.warn(`event ${String(job?.id)} attempt ${String(job?.attemptsMade)} failed: ${err.message}`); });
      return w;
    });
    // A tick writes an `automation.schedule_tick` event to the outbox; the rule then runs like any other.
    const ticks = new Worker(SCHEDULE_QUEUE, async (job: Job<{ tenantId: string; ruleId: string }>) => {
      await this.db.withTenant({ tenantId: job.data.tenantId, userId: null }, (tx) => tx.execute(sql`
        INSERT INTO outbox_events (tenant_id, type, actor, payload, correlation_id)
        VALUES (${job.data.tenantId}, 'automation.schedule_tick', ${JSON.stringify({ type: 'system', id: null })}::jsonb,
                ${JSON.stringify({ ruleId: job.data.ruleId, tick: job.id ?? null })}::jsonb, gen_random_uuid())`));
    }, { connection: blockingConnection(this.redis), concurrency: 2 });
    // SLA clocks are checked every minute (the table is the source of truth; ADR-0020).
    // SLA clocks every minute (ADR-0020); notification e-mail digests every five minutes (ADR-0017 §3).
    const slaCheck = new Worker(SLA_CHECK_QUEUE, async (job: Job) => {
      if (job.name === 'digest') await this.digest.run();
      else if (job.name === 'usage-flush') await this.usage.flushCounters();
      else if (job.name === 'usage-snapshot') await this.usage.snapshotAll();
      else if (job.name === 'tenant-purge') await this.deletion.runDue();
      else if (job.name === 'export-expire') await this.exportsService.expire();
      else if (job.name === 'approval-due') await this.approvals.runDue();
      else if (job.name === 'quote-expire') await this.quotes.expireDue();
      else if (job.name === 'contract-due') await this.b2b.runDue();
      else if (job.name === 'forecast-snapshot') await this.forecast.snapshotAll();
      else if (job.name === 'stale-scan') await this.forecast.scanStale();
      else if (job.name === 'rfm-recompute') await this.rfm.recomputeAll();
      else if (job.name === 'b2c-automations') await this.rfm.runAutomations();
      else if (job.name === 'call-events-retry') await this.calls.retryPending();
      else if (job.name === 'telephony-health') await this.reconcile.sweep();
      else if (job.name === 'call-center-tick') {
        await this.callCenter.remindCallbacks();
        await this.callCenter.wrapUpTimers();
      } else if (job.name === 'recordings-sweep') await this.recordings.sweep();
      else if (job.name === 'ds-imports') await this.dsIngest.sweep();
      else if (job.name === 'ds-log-prune') await this.dsClients.prune();
      else if (job.name === 'record-imports') await this.imports.sweep();
      else if (job.name === 'privacy-retention') await this.userPrivacy.applyRetention();
      else if (job.name === 'report-schedules') await this.savedReports.runDue();
      else if (job.name === 'report-summary') await this.reportSummary.refreshAll();
      else if (job.name === 'dialer-pace') await this.dialer.tick();
      else if (job.name === 'ai-summaries') await this.aiJobs.scheduleDue();
      else if (job.name === 'ai-report-definitions') await this.aiDefinitions.runDue();
      else if (job.name === 'quote-deliver') await this.quotes.deliverDue();
      else if (job.name === 'delivery-watch') await this.delivery.watch();
      else if (job.name === 'target-risk') await this.targets.scanRisk();
      else await this.sla.check();
    }, { connection: blockingConnection(this.redis), concurrency: 1 });
    void this.slaCheckQueue.upsertJobScheduler('sla-check', { every: 60_000 }, { name: 'check' });
    void this.slaCheckQueue.upsertJobScheduler('notification-digest', { every: 300_000 }, { name: 'digest' });
    // Usage (TEN-09): Redis counters into the daily table every minute; gauges and quota alerts hourly.
    void this.slaCheckQueue.upsertJobScheduler('usage-flush', { every: 60_000 }, { name: 'usage-flush' });
    void this.slaCheckQueue.upsertJobScheduler('usage-snapshot', { every: 3_600_000 }, { name: 'usage-snapshot' });
    // TEN-05: tenants past their deletion grace period are purged; expired export files are removed.
    void this.slaCheckQueue.upsertJobScheduler('tenant-purge', { every: 3_600_000 }, { name: 'tenant-purge' });
    void this.slaCheckQueue.upsertJobScheduler('export-expire', { every: 3_600_000 }, { name: 'export-expire' });
    // Approvals past their deadline move up (ADR-0021); running targets are checked hourly (target.at_risk).
    void this.slaCheckQueue.upsertJobScheduler('approval-due', { every: 60_000 }, { name: 'approval-due' });
    void this.slaCheckQueue.upsertJobScheduler('target-risk', { every: 3_600_000 }, { name: 'target-risk' });
    // Contract renewal reminders and ends of terms (B2B-06).
    void this.slaCheckQueue.upsertJobScheduler('contract-due', { every: 3_600_000 }, { name: 'contract-due' });
    // Weekly forecast snapshots (catalogue cron, Monday 01:00 UTC) and the untouched-opportunity scan (TRK-05).
    void this.slaCheckQueue.upsertJobScheduler('forecast-snapshot', { pattern: '0 1 * * 1' }, { name: 'forecast-snapshot' });
    void this.slaCheckQueue.upsertJobScheduler('stale-scan', { every: 3_600_000 }, { name: 'stale-scan' });
    // Nightly RFM (catalogue cron `sales_b2c.rfm.recompute`, then win-back) and the hourly B2C automations (B2C-07).
    void this.slaCheckQueue.upsertJobScheduler('rfm-recompute', { pattern: '0 2 * * *' }, { name: 'rfm-recompute' });
    void this.slaCheckQueue.upsertJobScheduler('b2c-automations', { every: 3_600_000 }, { name: 'b2c-automations' });
    // Telephony events whose processing failed are applied again (P10a, ADR-0015 §5).
    void this.slaCheckQueue.upsertJobScheduler('call-events-retry', { every: 300_000 }, { name: 'call-events-retry' });
    // P10b: PBX health and CDR reconciliation (lost → manual mode, back → reconcile at once; else every 15 min),
    // callback reminders and wrap-up timers, recordings to fetch or past their retention.
    void this.slaCheckQueue.upsertJobScheduler('telephony-health', { every: 60_000 }, { name: 'telephony-health' });
    void this.slaCheckQueue.upsertJobScheduler('call-center-tick', { every: 60_000 }, { name: 'call-center-tick' });
    void this.slaCheckQueue.upsertJobScheduler('recordings-sweep', { every: 300_000 }, { name: 'recordings-sweep' });
    // P10c: CDR imports this process did not finish; the Data Service access log past 90 days (B136).
    void this.slaCheckQueue.upsertJobScheduler('ds-imports', { every: 60_000 }, { name: 'ds-imports' });
    void this.slaCheckQueue.upsertJobScheduler('ds-log-prune', { every: 86_400_000 }, { name: 'ds-log-prune' });
    // P11a: record imports waiting, or left by a process that died.
    void this.slaCheckQueue.upsertJobScheduler('record-imports', { every: 60_000 }, { name: 'record-imports' });
    void this.slaCheckQueue.upsertJobScheduler('privacy-retention', { every: 86_400_000 }, { name: 'privacy-retention' });
    // P11b (ADR-0028): scheduled report e-mails (catalogue `reporting.scheduled.send`, */10) and the daily summary
    // (`reporting.mv.refresh`, */15).
    void this.slaCheckQueue.upsertJobScheduler('report-schedules', { pattern: '*/10 * * * *' }, { name: 'report-schedules' });
    void this.slaCheckQueue.upsertJobScheduler('report-summary', { pattern: '*/15 * * * *' }, { name: 'report-summary' });
    // P11d: dialer campaigns (catalogue `dialer.campaign.pace`): ended calls recorded, progressive calls placed.
    void this.slaCheckQueue.upsertJobScheduler('dialer-pace', { every: 60_000 }, { name: 'dialer-pace' });
    // P12b: scheduled daily summaries (catalogue `ai.summary.daily`): each person's own morning, in their time zone.
    void this.slaCheckQueue.upsertJobScheduler('ai-summaries', { pattern: '*/5 * * * *' }, { name: 'ai-summaries' });
    // P12c: saved AI person reports (catalogue `ai.report.scheduled`), with each owner's rights of that moment.
    void this.slaCheckQueue.upsertJobScheduler('ai-report-definitions', { pattern: '*/10 * * * *' }, { name: 'ai-report-definitions' });
    // P10c: the Asterisk ARI event connections (one process per provider, by lease).
    if (this.env.TELEPHONY_GATEWAY) this.ariGateway.start();
    void this.slaCheckQueue.upsertJobScheduler('quote-expire', { every: 3_600_000 }, { name: 'quote-expire' });
    // E-mails of sent quotes the mail queue did not take.
    void this.slaCheckQueue.upsertJobScheduler('quote-deliver', { every: 60_000 }, { name: 'quote-deliver' });
    void this.slaCheckQueue.upsertJobScheduler('delivery-watch', { every: 300_000 }, { name: 'delivery-watch' });
    this.webhooks.startWorker();
    this.push.startWorker();
    this.workers = [...eventWorkers, ticks, slaCheck];
  }

  /** The queue a tenant's events belong to (replays go there too). */
  queueFor(tenantId: string): Queue {
    const name = eventQueueFor(tenantId, this.shards.length);
    return this.shards.find((q) => q.name === name) ?? this.events;
  }

  /** One delivery of an event to every consumer. Each consumer is idempotent on its own (processed_events),
   *  so a retry after one consumer failed does not repeat what the others already did. */
  async dispatch(raw: unknown, final = false): Promise<void> {
    const event = DomainEvent.parse(raw);
    const errors: unknown[] = [];
    await this.runner.process(event, final).catch((e: unknown) => { errors.push(e); });
    await this.sla.process(event).catch((e: unknown) => { errors.push(e); });
    await this.webhooks.process(event).catch((e: unknown) => { errors.push(e); });
    await this.quota.process(event).catch((e: unknown) => { errors.push(e); });
    await this.push.process(event).catch((e: unknown) => { errors.push(e); });
    await this.dataServiceCache(event).catch((e: unknown) => { errors.push(e); });
    // Realtime fan-out is best effort (at least once): clients refetch through REST.
    await this.stream.publish(event).catch((e: unknown) => { this.log.warn(`realtime publish failed: ${(e as Error).message}`); });
    const first = errors[0];
    if (first !== undefined) throw first instanceof Error ? first : new Error('event consumer failed');
  }

  /** DS-02: a change to what a lookup answers starts a new cache generation of the tenant (answers are rebuilt);
   *  a configuration change reloads the field policy. */
  private async dataServiceCache(event: { tenantId: string; type: string }): Promise<void> {
    if (event.type === 'config.changed') this.dsLookup.forgetTenant(event.tenantId);
    if (/^(contact|account|lead|task|customer|contact_point)\.|^record\.merged$/.test(event.type)) await this.dsLookup.bumpGeneration(event.tenantId);
  }

  async upsertSchedule(tenantId: string, ruleId: string, cron: string, timezone: string): Promise<void> {
    await this.schedule.upsertJobScheduler(`rule:${ruleId}`, { pattern: cron, tz: timezone }, { name: 'tick', data: { tenantId, ruleId } });
  }

  async removeSchedule(ruleId: string): Promise<void> {
    await this.schedule.removeJobScheduler(`rule:${ruleId}`);
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close()));
    await Promise.all([this.events.close(), ...this.shards.map((q) => q.close()), this.schedule.close(), this.slaCheckQueue.close()]);
  }
}
