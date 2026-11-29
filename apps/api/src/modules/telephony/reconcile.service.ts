import { Inject, Injectable, Logger } from '@nestjs/common';
import { can } from '@flexa/authz';
import { sql, type DbHandle } from '@flexa/db';
import { TELEPHONY_SCHEMA, TelephonyEvent, type CdrRecord } from '@flexa/telephony';
import { authorize } from '../../common/authorize';
import { ProblemError } from '../../common/problem';
import { dbCtx, type TenantRequestContext } from '../../common/request-context';
import { DB } from '../../infra/tokens';
import { CallsService, SYSTEM_SEGMENTS } from './calls.service';
import { TelephonyService, type ProviderRow } from './telephony.service';

// P10b (docs/p10-plan.md §13–14, CC-21, ADR-0015 §6): the PBX connection and reconciliation. Every minute each active
// provider's health is checked: a lost connection tells its agents (manual mode); when it comes back the CDR of the gap
// is reconciled at once, otherwise every 15 minutes. A CDR call we do not have is created, one we have without its end
// is completed, a call logged by hand (same agent or number, ±2 min) is joined to it, and differing figures are reported.

type Provider = ProviderRow & { connection_status: 'connected' | 'lost'; connection_changed_at: string | null; last_reconciled_at: string | null };
type Trigger = 'schedule' | 'reconnect' | 'manual' | 'import';
const SCHEDULE_MS = 15 * 60_000;
const OVERLAP_MS = 10 * 60_000;
const FIRST_WINDOW_MS = 60 * 60_000;
const OPEN_CALL_LOOKBACK_MS = 24 * 3600_000;
const MANUAL_MATCH_SEC = 120;
const MISMATCH_SEC = 5;
const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);
type ReconRow = {
  id: string; provider_id: string; trigger: Trigger; window_from: string; window_to: string; ran_at: string; cdr_count: number; created_calls: number;
  completed_calls: number; merged_manual: number; mismatches: { callId: string; field: string; ours: number | null; cdr: number | null }[]; error: string | null;
};

@Injectable()
export class ReconcileService {
  private readonly log = new Logger('reconcile');

  constructor(@Inject(DB) private readonly db: DbHandle, private readonly telephony: TelephonyService, private readonly calls: CallsService) {}

  // ------------------------------------------------------------------ connection
  /** Every minute (all tenants). Answers the number of providers checked. */
  async sweep(): Promise<number> {
    const providers = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.telephony_active_providers()`)).rows);
    for (const p of providers) {
      try {
        await this.check(p.tenant_id, p.id);
      } catch (e) {
        this.log.warn(`provider ${p.id}: ${(e as Error).message}`);
      }
    }
    return providers.length;
  }

  /** One provider: health, connection change (told to its agents), reconciliation when due or back. */
  async check(tenantId: string, providerId: string): Promise<void> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const { p, adapter } = await this.db.withTenant(ctx, async (tx) => {
      const row = (await tx.execute<Provider>(sql`SELECT * FROM telephony_providers WHERE id = ${providerId}`)).rows[0];
      if (!row) throw new Error('provider gone');
      return { p: row, adapter: await this.telephony.adapter(tx, row) };
    });
    const health = await adapter.health();
    const now: Provider['connection_status'] = health.ok ? 'connected' : 'lost';
    if (now !== p.connection_status) {
      await this.db.withTenant(ctx, async (tx) => {
        await tx.execute(sql`UPDATE telephony_providers SET connection_status = ${now}, connection_changed_at = now() WHERE id = ${providerId}`);
        const agents = (await tx.execute<{ user_id: string }>(sql`SELECT user_id FROM agent_extensions WHERE provider_id = ${providerId}`)).rows.map((r) => r.user_id);
        await tx.execute(sql`INSERT INTO outbox_events (tenant_id, type, resource_type, resource_id, actor, payload, correlation_id)
          VALUES (${tenantId}, ${now === 'lost' ? 'telephony.connection_lost' : 'telephony.connection_restored'}, 'telephony_provider', ${providerId},
            ${JSON.stringify({ type: 'system', id: null })}::jsonb, ${JSON.stringify({ userIds: agents })}::jsonb, gen_random_uuid())`);
      });
    }
    if (now === 'lost') return;
    // A provider without a CDR API (Asterisk) is reconciled from the CDR it imports through the Data Service.
    if (!adapter.capabilities().cdrPull) return;
    if (p.connection_status === 'lost') await this.reconcile(tenantId, providerId, 'reconnect');
    else if (!p.last_reconciled_at || new Date(p.last_reconciled_at).getTime() < Date.now() - SCHEDULE_MS) await this.reconcile(tenantId, providerId, 'schedule');
  }

  // ------------------------------------------------------------------ reconciliation
  /** The provider's CDR since the last run (with overlap) against our calls. */
  async reconcile(tenantId: string, providerId: string, trigger: Trigger): Promise<ReconRow> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const { p, adapter, openSince } = await this.db.withTenant(ctx, async (tx) => {
      const row = (await tx.execute<Provider>(sql`SELECT * FROM telephony_providers WHERE id = ${providerId}`)).rows[0];
      if (!row) throw new ProblemError('NOT_FOUND');
      // Calls still not ended (up to a day back) keep the window open from their start: their CDR is filtered by start
      // time, so a lost end would otherwise never be found once the window moved past it.
      const [open] = (await tx.execute<{ since: string | null }>(sql`
        SELECT min(ringing_at) AS since FROM calls WHERE provider_id = ${providerId} AND status <> 'ended' AND ringing_at > now() - make_interval(secs => ${OPEN_CALL_LOOKBACK_MS / 1000})`)).rows;
      return { p: row, adapter: await this.telephony.adapter(tx, row), openSince: open?.since ?? null };
    });
    const to = new Date();
    const base = (p.last_reconciled_at ? new Date(p.last_reconciled_at).getTime() : to.getTime() - FIRST_WINDOW_MS) - OVERLAP_MS;
    const from = new Date(openSince ? Math.min(base, new Date(openSince).getTime() - 1000) : base);
    const out = { cdr: 0, created: 0, completed: 0, merged: 0, mismatches: [] as ReconRow['mismatches'], error: null as string | null };
    const cdr = await adapter.fetchCdr(from, to);
    if (!Array.isArray(cdr)) {
      out.error = `${cdr.code}${cdr.message ? `: ${cdr.message}` : ''}`.slice(0, 500);
    } else {
      out.cdr = cdr.length;
      for (const record of cdr) {
        try {
          await this.one(tenantId, providerId, record, out);
        } catch (e) {
          this.log.warn(`CDR ${record.providerCallId}: ${(e as Error).message}`);
        }
      }
    }
    return this.db.withTenant(ctx, async (tx) => {
      const [row] = (await tx.execute<ReconRow>(sql`
        INSERT INTO telephony_reconciliations (tenant_id, provider_id, trigger, window_from, window_to, cdr_count, created_calls, completed_calls, merged_manual, mismatches, error)
        VALUES (${tenantId}, ${providerId}, ${trigger}, ${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz, ${out.cdr}, ${out.created}, ${out.completed},
          ${out.merged}, ${JSON.stringify(out.mismatches)}::jsonb, ${out.error}) RETURNING *`)).rows;
      // A failed fetch keeps the window open: the next run starts from the last good one.
      if (!out.error) await tx.execute(sql`UPDATE telephony_providers SET last_reconciled_at = ${to.toISOString()}::timestamptz WHERE id = ${providerId}`);
      if (!row) throw new ProblemError('INTERNAL');
      return row;
    });
  }

  /** CDR imported through the Data Service (DS-05): reconciled like a pulled CDR, recorded as an `import` run.
   *  Answers the run with how many records were taken and which failed. */
  async applyCdr(tenantId: string, providerId: string, records: readonly CdrRecord[], heartbeat?: () => Promise<void>): Promise<{ run: ReconRow; failed: { index: number; message: string }[] }> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const out = { cdr: records.length, created: 0, completed: 0, merged: 0, mismatches: [] as ReconRow['mismatches'] };
    const failed: { index: number; message: string }[] = [];
    for (const [index, record] of records.entries()) {
      // A long file keeps its run's lease (the caller's lease renewal) every 200 records.
      if (heartbeat && index > 0 && index % 200 === 0) await heartbeat();
      try {
        await this.one(tenantId, providerId, record, out);
      } catch (e) {
        failed.push({ index, message: (e as Error).message.slice(0, 200) });
      }
    }
    const starts = records.map((r) => new Date(r.startedAt).getTime());
    const from = new Date(starts.length ? Math.min(...starts) : Date.now());
    const to = new Date(starts.length ? Math.max(...starts) : Date.now());
    const run = await this.db.withTenant(ctx, async (tx) => (await tx.execute<ReconRow>(sql`
      INSERT INTO telephony_reconciliations (tenant_id, provider_id, trigger, window_from, window_to, cdr_count, created_calls, completed_calls, merged_manual, mismatches, error)
      VALUES (${tenantId}, ${providerId}, 'import', ${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz, ${out.cdr}, ${out.created}, ${out.completed},
        ${out.merged}, ${JSON.stringify(out.mismatches)}::jsonb, ${failed.length ? `${String(failed.length)} records failed` : null}) RETURNING *`)).rows[0]);
    if (!run) throw new ProblemError('INTERNAL');
    return { run, failed };
  }

  private async one(tenantId: string, providerId: string, r: CdrRecord, out: { created: number; completed: number; merged: number; mismatches: ReconRow['mismatches'] }): Promise<void> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    // An inbound call belongs here only through one of our DIDs (B1), as for the webhook.
    if (r.direction === 'in') {
      const [route] = await this.db.withAnonymous(async (tx) => (await tx.execute<{ did_tenant: string | null }>(sql`SELECT did_tenant FROM app.telephony_route(${providerId}, ${r.to})`)).rows);
      if (route?.did_tenant !== tenantId) return;
    }
    const known = await this.db.withTenant(ctx, async (tx) => {
      let [call] = (await tx.execute<{ id: string; status: string; duration_sec: number | null; talk_sec: number | null }>(sql`
        SELECT id, status, duration_sec, talk_sec FROM calls WHERE provider_id = ${providerId} AND provider_call_id = ${r.providerCallId}`)).rows;
      let merged = false;
      if (!call) {
        // A call logged by hand during the outage: the same agent (or the same customer number) within two minutes.
        const number = r.direction === 'in' ? r.from : r.to;
        const [ext] = r.agentExtension ? (await tx.execute<{ user_id: string }>(sql`SELECT user_id FROM agent_extensions WHERE provider_id = ${providerId} AND extension = ${r.agentExtension}`)).rows : [];
        const [manual] = (await tx.execute<{ id: string }>(sql`
          SELECT id FROM calls WHERE provider_id = ${providerId} AND source = 'manual' AND reconciled_at IS NULL AND direction = ${r.direction}
            AND abs(extract(epoch FROM ringing_at - ${r.startedAt}::timestamptz)) <= ${MANUAL_MATCH_SEC}
            AND (${r.direction === 'in' ? sql`from_e164` : sql`to_e164`} = ${number} OR agent_user_id = ${ext?.user_id ?? null}::uuid)
          ORDER BY abs(extract(epoch FROM ringing_at - ${r.startedAt}::timestamptz)) LIMIT 1 FOR UPDATE`)).rows;
        if (manual) {
          await tx.execute(sql`UPDATE calls SET provider_call_id = ${r.providerCallId}, reconciled_at = now(), version = version + 1 WHERE id = ${manual.id}`);
          [call] = (await tx.execute<{ id: string; status: string; duration_sec: number | null; talk_sec: number | null }>(sql`
            SELECT id, status, duration_sec, talk_sec FROM calls WHERE id = ${manual.id}`)).rows;
          merged = true;
        }
      }
      const types = call ? (await tx.execute<{ type: string }>(sql`SELECT DISTINCT type FROM call_events WHERE provider_id = ${providerId} AND provider_call_id = ${r.providerCallId}`)).rows.map((x) => x.type) : [];
      return { call: call ?? null, merged, types };
    });
    if (known.merged) out.merged += 1;
    // Only what is missing is added: events we received stay the source of truth (their timestamps, holds).
    const events = this.eventsFrom(r).filter((e) => !known.types.includes(e.type));
    if (events.length > 0) {
      await this.calls.storeEvents(tenantId, providerId, events);
      if (!known.call) out.created += 1;
      else if (known.call.status !== 'ended' && events.some((e) => e.type === 'call.ended')) out.completed += 1;
    }
    await this.db.withTenant(ctx, async (tx) => {
      if (!known.call) {
        await tx.execute(sql`UPDATE calls SET source = 'reconciliation' WHERE provider_id = ${providerId} AND provider_call_id = ${r.providerCallId} AND source = 'webhook'`);
      }
      const [after] = (await tx.execute<{ id: string; duration_sec: number | null }>(sql`
        UPDATE calls SET reconciled_at = now() WHERE provider_id = ${providerId} AND provider_call_id = ${r.providerCallId} RETURNING id, duration_sec`)).rows;
      // Figures that differ from the CDR are reported, not overwritten (B131).
      if (after && known.call && !known.merged && r.durationSec !== null && after.duration_sec !== null && Math.abs(after.duration_sec - r.durationSec) > MISMATCH_SEC) {
        out.mismatches.push({ callId: after.id, field: 'durationSec', ours: after.duration_sec, cdr: r.durationSec });
      }
    });
  }

  /** The normalized events a CDR stands for (ids derived from the CDR, so a rerun adds nothing). */
  private eventsFrom(r: CdrRecord): TelephonyEvent[] {
    const base = {
      schema: TELEPHONY_SCHEMA, providerCallId: r.providerCallId, receivedAt: new Date().toISOString(), direction: r.direction, from: r.from, to: r.to,
      agentExtension: r.agentExtension, queueRef: r.queueRef, cause: null, durationSec: null, transferTo: null, raw: { source: 'cdr' },
    } as const;
    const out: TelephonyEvent[] = [TelephonyEvent.parse({ ...base, providerEventId: `cdr:${r.providerCallId}:ringing`, type: 'call.ringing', occurredAt: r.startedAt })];
    if (r.answeredAt) out.push(TelephonyEvent.parse({ ...base, providerEventId: `cdr:${r.providerCallId}:answered`, type: 'call.answered', occurredAt: r.answeredAt }));
    if (r.endedAt) {
      out.push(TelephonyEvent.parse({ ...base, providerEventId: `cdr:${r.providerCallId}:ended`, type: 'call.ended', occurredAt: r.endedAt, cause: r.cause ?? (r.answeredAt ? 'completed' : 'no_answer'), durationSec: r.durationSec }));
    }
    return out;
  }

  // ------------------------------------------------------------------ API
  private view(r: ReconRow) {
    return {
      id: r.id, providerId: r.provider_id, trigger: r.trigger, windowFrom: iso(r.window_from) ?? '', windowTo: iso(r.window_to) ?? '', ranAt: iso(r.ran_at) ?? '',
      cdrCount: r.cdr_count, createdCalls: r.created_calls, completedCalls: r.completed_calls, mergedManual: r.merged_manual, mismatches: r.mismatches, error: r.error,
    };
  }

  async reconcileNow(t: TenantRequestContext, providerId: string) {
    authorize(t, 'call_center.telephony.configure');
    await this.db.withTenant(dbCtx(t), (tx) => this.telephony.providerRow(tx, providerId));
    return this.view(await this.reconcile(t.tenant.id, providerId, 'manual'));
  }

  async list(t: TenantRequestContext) {
    authorize(t, 'call_center.telephony.configure');
    return this.db.withTenant(dbCtx(t), async (tx) => ({
      data: (await tx.execute<ReconRow>(sql`SELECT * FROM telephony_reconciliations ORDER BY ran_at DESC, id DESC LIMIT 50`)).rows.map((r) => this.view(r)),
    }));
  }

  /** Whether calls are logged by hand right now: every active provider is unreachable. */
  async status(t: TenantRequestContext) {
    if (!can(t.authz, 'call_center.call.receive').allow && !can(t.authz, 'call_center.call.place').allow) authorize(t, 'call_center.telephony.configure');
    return this.db.withTenant(dbCtx(t), async (tx) => {
      const rows = (await tx.execute<Provider>(sql`SELECT * FROM telephony_providers WHERE status = 'active' ORDER BY created_at, id`)).rows;
      return {
        manualMode: rows.length > 0 && rows.every((p) => p.connection_status === 'lost'),
        providers: rows.map((p) => ({ id: p.id, name: p.name, connection: p.connection_status, changedAt: iso(p.connection_changed_at), lastReconciledAt: iso(p.last_reconciled_at) })),
      };
    });
  }
}
