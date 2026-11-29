import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { sql, type DbHandle } from '@flexa/db';
import { AriEventNormalizer, AsteriskAriProvider, type AriAction } from '@flexa/telephony';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { randomUUID } from 'node:crypto';
import { DB, REDIS, type Redis } from '../../infra/tokens';
import { phoneCountry } from '../crm/crm.service';
import { CallsService, SYSTEM_SEGMENTS } from './calls.service';
import { settingValue } from './settings';
import { TelephonyService } from './telephony.service';

// P10c (docs/p10-plan.md §22, ADR-0027): the Asterisk ARI gateway inside the API process. Each active ARI provider's
// event WebSocket is held by exactly one process: the one holding its Redis lease (30 s, renewed every 10 s). A dropped
// connection is opened again with exponential backoff (1 s → 30 s); a lost lease or a changed provider closes it.
// Events of one connection are handled in order and go down the webhook path (DID routing, idempotent store).

const LEASE_MS = 30_000;
const TICK_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;

interface Conn {
  tenantId: string;
  providerId: string;
  version: number;
  adapter: AsteriskAriProvider;
  normalizer: AriEventNormalizer;
  ws: WebSocket | null;
  backoff: number;
  closed: boolean;
  chain: Promise<void>;
  retry: NodeJS.Timeout | null;
  connectedAt: number | null;
}
/** Node's WebSocket (undici) takes request headers as an extension of the standard init. */
type WsInit = { headers: Record<string, string> };

@Injectable()
export class AriGatewayService implements OnApplicationShutdown {
  private readonly log = new Logger('ari-gateway');
  private readonly instance = randomUUID();
  private readonly conns = new Map<string, Conn>();
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;

  constructor(@Inject(DB) private readonly db: DbHandle, @Inject(REDIS) private readonly redis: Redis, private readonly telephony: TelephonyService, private readonly calls: CallsService) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref();
  }

  /** Providers this process holds a connection to, and whether it is open. */
  status(): { providerId: string; open: boolean }[] {
    return [...this.conns.values()].map((c) => ({ providerId: c.providerId, open: c.connectedAt !== null }));
  }

  /** One pass: take free leases, renew ours, drop what is gone or changed. */
  tick(): Promise<void> {
    this.ticking ??= this.pass().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async pass(): Promise<void> {
    let providers: { tenant_id: string; id: string }[];
    try {
      providers = await this.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.telephony_ari_providers()`)).rows);
    } catch (e) {
      this.log.warn(`provider scan failed: ${(e as Error).message}`);
      return;
    }
    const wanted = new Set(providers.map((p) => p.id));
    for (const [id, c] of this.conns) if (!wanted.has(id)) await this.drop(c, true);
    for (const p of providers) {
      const key = `ari:lease:${p.id}`;
      const held = this.conns.get(p.id);
      try {
        if (held) {
          if ((await this.redis.get(key)) !== this.instance) {
            this.log.warn(`lease of provider ${p.id} lost; closing its connection`);
            await this.drop(held, false);
            continue;
          }
          await this.redis.pexpire(key, LEASE_MS);
          // Settings changed (address, credentials, options): connect again with the new ones.
          const version = await this.db.withTenant({ tenantId: p.tenant_id, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => (await tx.execute<{ version: number }>(sql`
            SELECT version FROM telephony_providers WHERE id = ${p.id}`)).rows[0]?.version ?? held.version);
          if (version !== held.version) {
            await this.drop(held, false);
            await this.connect(p.tenant_id, p.id);
          }
        } else if ((await this.redis.set(key, this.instance, 'PX', LEASE_MS, 'NX')) === 'OK') {
          await this.connect(p.tenant_id, p.id);
        }
      } catch (e) {
        this.log.warn(`provider ${p.id}: ${(e as Error).message}`);
      }
    }
  }

  private async connect(tenantId: string, providerId: string): Promise<void> {
    const ctx = { tenantId, userId: null, segments: SYSTEM_SEGMENTS };
    const { adapter, version, locale } = await this.db.withTenant(ctx, async (tx) => {
      const row = await this.telephony.providerRow(tx, providerId);
      const [t] = (await tx.execute<{ locale: string }>(sql`SELECT locale FROM tenants WHERE id = ${tenantId}`)).rows;
      return { adapter: await this.telephony.adapterOf(tx, row), version: row.version, locale: t?.locale ?? 'tr' };
    });
    if (!(adapter instanceof AsteriskAriProvider)) return;
    // The PBX's numbers in the workspace's country rules (national form → E.164), as everywhere else.
    const country = phoneCountry(locale);
    const toE164 = (raw: string): string => parsePhoneNumberFromString(raw, country)?.number ?? (raw.startsWith('+') ? raw : `+${raw.replace(/\D/g, '')}`);
    const normalizer = new AriEventNormalizer(adapter.options, (callId) => this.resolveCall(tenantId, providerId, callId), toE164);
    const conn: Conn = { tenantId, providerId, version, adapter, normalizer, ws: null, backoff: 1000, closed: false, chain: Promise.resolve(), retry: null, connectedAt: null };
    this.conns.set(providerId, conn);
    this.open(conn);
  }

  private open(conn: Conn): void {
    if (conn.closed) return;
    const ws = new WebSocket(conn.adapter.eventsUrl(), { headers: { authorization: conn.adapter.authorization } } satisfies WsInit);
    conn.ws = ws;
    ws.onopen = () => {
      conn.backoff = 1000;
      conn.connectedAt = Date.now();
      this.log.log(`provider ${conn.providerId}: ARI events connected`);
    };
    ws.onmessage = (m: { data: unknown }) => {
      conn.chain = conn.chain.then(() => this.handle(conn, String(m.data))).catch((e: unknown) => { this.log.warn(`provider ${conn.providerId}: ${(e as Error).message}`); });
    };
    ws.onclose = () => {
      conn.connectedAt = null;
      conn.ws = null;
      if (conn.closed) return;
      const wait = conn.backoff;
      conn.backoff = Math.min(conn.backoff * 2, MAX_BACKOFF_MS);
      conn.retry = setTimeout(() => { conn.retry = null; this.open(conn); }, wait);
      conn.retry.unref();
    };
    ws.onerror = () => { /* followed by close, which reconnects */ };
  }

  private async drop(conn: Conn, release: boolean): Promise<void> {
    conn.closed = true;
    if (conn.retry) clearTimeout(conn.retry);
    conn.ws?.close();
    this.conns.delete(conn.providerId);
    await conn.chain;
    if (release) {
      const key = `ari:lease:${conn.providerId}`;
      if ((await this.redis.get(key)) === this.instance) await this.redis.del(key);
    }
  }

  /** A call we did not see start: our click-to-call (stored once the PBX took it) or one begun before we connected. */
  private async resolveCall(tenantId: string, providerId: string, callId: string): Promise<{ direction: 'in' | 'out'; from: string; to: string } | null> {
    const [c] = await this.db.withTenant({ tenantId, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => (await tx.execute<{ direction: 'in' | 'out'; from_e164: string; to_e164: string }>(sql`
      SELECT direction, from_e164, to_e164 FROM calls WHERE provider_id = ${providerId} AND provider_call_id = ${callId}`)).rows);
    return c ? { direction: c.direction, from: c.from_e164, to: c.to_e164 } : null;
  }

  private async handle(conn: Conn, data: string): Promise<void> {
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    const out = await conn.normalizer.push(event);
    if (out.calls.length || out.recordings.length) await this.calls.ingestParsed(conn.tenantId, conn.providerId, out);
    for (const a of out.actions) await this.act(conn, a);
  }

  private async act(conn: Conn, a: AriAction): Promise<void> {
    if (a.kind === 'monitor_join') {
      const r = await conn.adapter.joinMonitor(a.snoopChannelId, a.supervisorChannelId);
      if (!r.ok) this.log.warn(`monitor join on provider ${conn.providerId}: ${r.code}`);
      return;
    }
    if (a.kind === 'record_channel') {
      const r = await conn.adapter.recordChannel(a.channelId, a.name);
      if (!r.ok) this.log.warn(`recording of call ${a.providerCallId}: ${r.code}`);
      return;
    }
    // Recorded only when the workspace records calls (CC-12): a snoop on the agent's leg hears both parties.
    const policy = await this.db.withTenant({ tenantId: conn.tenantId, userId: null }, (tx) => settingValue(tx, 'call_center.recording_policy')) as { record: boolean };
    if (!policy.record) return;
    const r = await conn.adapter.snoopForRecording(a.channelId, a.providerCallId);
    if (!r.ok) this.log.warn(`recording snoop of call ${a.providerCallId}: ${r.code}`);
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all([...this.conns.values()].map((c) => this.drop(c, true)));
  }
}
