import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CommandResult, MonitorMode, OriginateCommand, ProviderCapabilities, ProviderConfig, TelephonyProvider } from './provider';
import { RecordingReady, TELEPHONY_SCHEMA, TelephonyEvent, type CdrRecord, type EndCause, type ParsedWebhook } from './schema';

// Asterisk ARI adapter (P10c, docs/p10-plan.md §22, ADR-0027). Commands go to the ARI REST API with Basic auth; events
// come over the ARI WebSocket (`/ari/events?app=<app>&subscribeAll=true`), held open by the gateway, and are turned into
// normalized events by `AriEventNormalizer`. ARI has no agent state and no CDR: agent state sync is unsupported and
// Asterisk CDR reaches us through the Data Service import (DS-05).

export interface AriOptions {
  appName: string;
  /** Channel names of the trunk (the customer's leg) start with this, e.g. `PJSIP/trunk`. */
  trunkPrefix: string;
  /** Dialplan context that dials the customer once the agent's phone answers. */
  outboundContext: string;
  /** Agents' channel technology: an agent channel is `<tech>/<extension>-<n>`. */
  agentTech: string;
}
export const DEFAULT_ARI_OPTIONS: AriOptions = { appName: 'flexa', trunkPrefix: 'PJSIP/trunk', outboundContext: 'from-flexa', agentTech: 'PJSIP' };

/** The recording of a call is named after it, so pause/resume and the finished recording find their call. */
export const ariRecordingName = (providerCallId: string): string => `flexa-${providerCallId}`;

const ChannelJson = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(200).default(''),
  state: z.string().max(40).optional(),
  caller: z.object({ number: z.string().max(80).default('') }).partial().optional(),
  connected: z.object({ number: z.string().max(80).default('') }).partial().optional(),
  dialplan: z.object({ context: z.string().max(80).optional(), exten: z.string().max(80).optional() }).optional(),
  linkedid: z.string().max(200).optional(),
}).loose();
type AriChannel = z.infer<typeof ChannelJson>;

const AriEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ChannelCreated'), timestamp: z.string(), channel: ChannelJson }).loose(),
  z.object({ type: z.literal('StasisStart'), timestamp: z.string(), channel: ChannelJson, args: z.array(z.string()).default([]) }).loose(),
  z.object({ type: z.literal('Dial'), timestamp: z.string(), caller: ChannelJson.optional(), peer: ChannelJson, dialstatus: z.string().default('') }).loose(),
  z.object({ type: z.literal('ChannelHold'), timestamp: z.string(), channel: ChannelJson }).loose(),
  z.object({ type: z.literal('ChannelUnhold'), timestamp: z.string(), channel: ChannelJson }).loose(),
  z.object({ type: z.literal('ChannelEnteredBridge'), timestamp: z.string(), channel: ChannelJson, bridge: z.object({ id: z.string().min(1).max(200), channels: z.array(z.string()).default([]) }).loose() }).loose(),
  z.object({ type: z.literal('ChannelDestroyed'), timestamp: z.string(), channel: ChannelJson, cause: z.number().int().default(0) }).loose(),
  z.object({ type: z.literal('RecordingFinished'), timestamp: z.string(), recording: z.object({ name: z.string().min(1).max(200), duration: z.number().optional(), target_uri: z.string().optional() }).loose() }).loose(),
]);

/** Asterisk writes `+0000` offsets; normalized events want RFC 3339. */
export function ariInstant(ts: string): string {
  const d = new Date(ts.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  if (Number.isNaN(d.getTime())) throw new Error(`invalid ARI timestamp ${ts}`);
  return d.toISOString();
}
const e164 = (v: string): string => (v.startsWith('+') ? v : `+${v.replace(/\D/g, '')}`);
const hash = (v: string): string => createHash('sha256').update(v).digest('hex');

/** Hangup cause (Q.850) as the call's end cause. */
function endCause(cause: number, answered: boolean, direction: 'in' | 'out'): EndCause {
  if (cause === 17) return 'busy';
  if (cause === 18 || cause === 19 || cause === 20) return 'no_answer';
  if (cause === 16 || cause === 31 || cause === 0) return answered ? 'completed' : direction === 'in' ? 'canceled' : 'no_answer';
  return 'failed';
}

/** What the gateway does on the PBX because of an event (recording, monitoring). A call bridged by `Dial()` or a queue
 *  is not a Stasis bridge and cannot be recorded through ARI (409): the call is recorded through a snoop channel on
 *  the agent's leg, which enters our app (`record_snoop`), and that channel is recorded once it does (`record_channel`). */
export type AriAction =
  | { kind: 'record_snoop'; channelId: string; providerCallId: string }
  | { kind: 'record_channel'; channelId: string; name: string; providerCallId: string }
  | { kind: 'monitor_join'; snoopChannelId: string; supervisorChannelId: string };
export interface AriOutput extends ParsedWebhook { actions: AriAction[] }
/** A call we did not see start (originated by us, or begun before the gateway connected): its numbers from our records. */
export type AriCallResolver = (providerCallId: string) => Promise<{ direction: 'in' | 'out'; from: string; to: string } | null>;

interface CallState { direction: 'in' | 'out'; from: string; to: string; agent: string | null; answered: boolean; ended: boolean; recording: boolean }

/** ARI events (subscribeAll) → normalized events. Keeps the calls it follows in memory; a call is the id of its first
 *  channel. The ARI channel model has no `linkedid`, so the other legs join their call through the `Dial` events that
 *  connect them (a `linkedid`, when a PBX passes one, is used too). Repeats produce the same event ids. */
export class AriEventNormalizer {
  private readonly calls = new Map<string, CallState>();
  private readonly channels = new Map<string, string>();
  /** First channels of calls not resolved yet (a click-to-call is stored after the PBX took it): their ringing is
   *  sent once a later event finds the call. */
  private readonly pending = new Map<string, { at: string; channel: string; agent: string | null }>();

  /** `toE164` turns the PBX's numbers (often national: `05321112233`) into E.164; the gateway passes the workspace's
   *  country rules. The default only adds a `+` to digits. */
  constructor(private readonly opts: AriOptions, private readonly resolve: AriCallResolver, private readonly toE164: (raw: string) => string = e164) {}

  private isTrunk(c: AriChannel): boolean {
    return c.name.startsWith(this.opts.trunkPrefix);
  }

  /** `PJSIP/1001-00000002` → `1001` (agent channels only). */
  extensionOf(c: AriChannel): string | null {
    if (this.isTrunk(c) || !c.name.startsWith(`${this.opts.agentTech}/`)) return null;
    const m = /^[^/]+\/([0-9A-Za-z*#_.]+)(?:-[0-9a-f]+)?$/.exec(c.name);
    return m?.[1] ?? null;
  }

  private callOf(c: AriChannel): string {
    const known = this.channels.get(c.id);
    if (known) return known;
    const linked = c.linkedid && c.linkedid.length > 0 ? c.linkedid : c.id;
    this.channels.set(c.id, linked);
    return linked;
  }

  private async state(callId: string, first: AriChannel | null): Promise<CallState | null> {
    const s = this.calls.get(callId);
    if (s) return s;
    // A trunk leg that comes in ringing (state `Ring`; legs opened by `Dial` start `Down`) is an inbound call: caller → DID.
    if (first && first.id === callId && this.isTrunk(first) && first.state === 'Ring' && first.caller?.number && first.dialplan?.exten) {
      const created: CallState = { direction: 'in', from: this.toE164(first.caller.number), to: this.toE164(first.dialplan.exten), agent: null, answered: false, ended: false, recording: false };
      this.calls.set(callId, created);
      return created;
    }
    const r = await this.resolve(callId);
    if (!r) return null;
    const resolved: CallState = { ...r, agent: this.pending.get(callId)?.agent ?? (first ? this.extensionOf(first) : null), answered: false, ended: false, recording: false };
    this.calls.set(callId, resolved);
    return resolved;
  }

  /** The ringing of a call whose first channel came before we could resolve it. */
  private started(callId: string, s: CallState, out: AriOutput, receivedAt: Date): void {
    const p = this.pending.get(callId);
    if (!p) return;
    this.pending.delete(callId);
    out.calls.push(this.event(callId, s, 'call.ringing', p.at, receivedAt, { channel: p.channel, raw: { ariType: 'ChannelCreated' } }));
  }

  private event(callId: string, s: CallState, type: TelephonyEvent['type'], at: string, receivedAt: Date, extra: { cause?: EndCause; channel: string; raw: Record<string, unknown> }): TelephonyEvent {
    return TelephonyEvent.parse({
      schema: TELEPHONY_SCHEMA, providerEventId: hash(`${callId}|${type}|${extra.channel}|${at}`), providerCallId: callId, type, occurredAt: ariInstant(at),
      receivedAt: receivedAt.toISOString(), direction: s.direction, from: s.from, to: s.to, agentExtension: s.agent, queueRef: null, cause: extra.cause ?? null,
      durationSec: null, transferTo: null, raw: extra.raw,
    });
  }

  /** One ARI event. Unknown event types and channels outside our calls give nothing. */
  async push(raw: unknown, receivedAt = new Date()): Promise<AriOutput> {
    const out: AriOutput = { calls: [], recordings: [], agents: [], actions: [] };
    const parsed = AriEvent.safeParse(raw);
    if (!parsed.success) return out;
    const e = parsed.data;
    const rawFields = { ariType: e.type };
    switch (e.type) {
      case 'ChannelCreated':
      case 'StasisStart': {
        if (e.type === 'StasisStart' && e.args[0] === 'monitor-join' && e.args[1]) {
          out.actions.push({ kind: 'monitor_join', snoopChannelId: e.args[1], supervisorChannelId: e.channel.id });
          return out;
        }
        if (e.type === 'StasisStart' && e.args[0] === 'monitor') return out;
        if (e.type === 'StasisStart' && e.args[0] === 'record' && e.args[1]) {
          out.actions.push({ kind: 'record_channel', channelId: e.channel.id, name: ariRecordingName(e.args[1]), providerCallId: e.args[1] });
          return out;
        }
        const callId = this.callOf(e.channel);
        if (callId !== e.channel.id) return out;
        if (this.calls.has(callId) || this.pending.has(callId)) return out;
        const s = await this.state(callId, e.channel);
        if (s) out.calls.push(this.event(callId, s, 'call.ringing', e.timestamp, receivedAt, { channel: e.channel.id, raw: rawFields }));
        else this.pending.set(callId, { at: e.timestamp, channel: e.channel.id, agent: this.extensionOf(e.channel) });
        return out;
      }
      case 'Dial': {
        const callId = this.callOf(e.caller ?? e.peer);
        // The dialled leg belongs to the caller's call (it may have looked like a call of its own when it was created).
        if (e.peer.id !== callId) {
          this.channels.set(e.peer.id, callId);
          this.pending.delete(e.peer.id);
        }
        const ringing = e.dialstatus === '' || e.dialstatus === 'RINGING';
        if (!ringing && e.dialstatus !== 'ANSWER') return out;
        const s = await this.state(callId, null);
        if (!s) return out;
        this.started(callId, s, out, receivedAt);
        if (s.answered) return out;
        if (ringing) {
          // An agent's phone rings: the call is theirs from now (their screen pops while it rings).
          const ext = this.extensionOf(e.peer);
          if (ext && ext !== s.agent) {
            s.agent = ext;
            out.calls.push(this.event(callId, s, 'call.ringing', e.timestamp, receivedAt, { channel: e.peer.id, raw: rawFields }));
          }
          return out;
        }
        const agentLeg = this.extensionOf(e.peer) ? e.peer : e.caller && this.extensionOf(e.caller) ? e.caller : null;
        s.agent = (agentLeg ? this.extensionOf(agentLeg) : null) ?? s.agent;
        s.answered = true;
        out.calls.push(this.event(callId, s, 'call.answered', e.timestamp, receivedAt, { channel: e.peer.id, raw: rawFields }));
        if (agentLeg && !s.recording) {
          s.recording = true;
          out.actions.push({ kind: 'record_snoop', channelId: agentLeg.id, providerCallId: callId });
        }
        return out;
      }
      case 'ChannelHold':
      case 'ChannelUnhold': {
        const callId = this.callOf(e.channel);
        const s = await this.state(callId, null);
        if (!s) return out;
        this.started(callId, s, out, receivedAt);
        out.calls.push(this.event(callId, s, e.type === 'ChannelHold' ? 'call.held' : 'call.resumed', e.timestamp, receivedAt, { channel: e.channel.id, raw: rawFields }));
        return out;
      }
      case 'ChannelEnteredBridge':
        // Bridges made by the dialplan are not ours to record (see AriAction); nothing to derive from them.
        return out;
      case 'ChannelDestroyed': {
        const callId = this.callOf(e.channel);
        const s = await this.state(callId, null);
        if (s) this.started(callId, s, out, receivedAt);
        if (s && !s.ended && (e.channel.id === callId || this.isTrunk(e.channel))) {
          s.ended = true;
          out.calls.push(this.event(callId, s, 'call.ended', e.timestamp, receivedAt, { cause: endCause(e.cause, s.answered, s.direction), channel: e.channel.id, raw: { ...rawFields, cause: e.cause } }));
        }
        if (e.channel.id === callId) {
          // The call is over for us; its other channels may still report and are dropped with it.
          for (const [ch, c] of this.channels) if (c === callId) this.channels.delete(ch);
          this.calls.delete(callId);
          this.pending.delete(callId);
        } else {
          this.channels.delete(e.channel.id);
        }
        return out;
      }
      case 'RecordingFinished': {
        const m = /^flexa-(.+)$/.exec(e.recording.name);
        if (!m?.[1]) return out;
        out.recordings.push(RecordingReady.parse({
          providerEventId: hash(`rec|${e.recording.name}`), providerCallId: m[1], recordingRef: e.recording.name,
          durationSec: e.recording.duration === undefined ? null : Math.round(e.recording.duration), occurredAt: ariInstant(e.timestamp),
        }));
        return out;
      }
    }
  }

  /** Calls followed right now (for tests and the gateway's status). */
  get followed(): number {
    return this.calls.size;
  }
}

const unsupported = (message: string): Extract<CommandResult, { ok: false }> => ({ ok: false, code: 'CAPABILITY_UNSUPPORTED', message });

export class AsteriskAriProvider implements TelephonyProvider {
  readonly kind = 'asterisk_ari';

  constructor(private readonly cfg: ProviderConfig, readonly options: AriOptions = DEFAULT_ARI_OPTIONS, private readonly fetcher: typeof fetch = fetch) {}

  capabilities(): ProviderCapabilities {
    return { originate: true, hangup: true, hold: false, transfer: false, recording: true, monitoring: true, agentStateSync: false, cdrPull: false };
  }

  get authorization(): string {
    return `Basic ${Buffer.from(`${this.cfg.accountId}:${this.cfg.apiToken}`).toString('base64')}`;
  }

  /** The event WebSocket's URL (credentials go in the Authorization header, never in the URL). */
  eventsUrl(): string {
    const u = new URL(`ari/events?app=${encodeURIComponent(this.options.appName)}&subscribeAll=true`, this.cfg.baseUrl);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return u.toString();
  }

  private async call(path: string, method: string, query: Record<string, string> = {}): Promise<Response | Extract<CommandResult, { ok: false }>> {
    const url = new URL(`ari/${path}`, this.cfg.baseUrl);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    try {
      return await this.fetcher(url, { method, headers: { authorization: this.authorization }, signal: AbortSignal.timeout(5000) });
    } catch (e) {
      return { ok: false, code: 'PROVIDER_UNREACHABLE', message: (e as Error).message };
    }
  }

  private async command(path: string, method: string, query: Record<string, string> = {}): Promise<CommandResult> {
    const r = await this.call(path, method, query);
    if (!(r instanceof Response)) return r;
    return r.ok ? { ok: true } : { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
  }

  async health(): Promise<CommandResult> {
    return this.command('asterisk/info', 'GET');
  }

  /** The agent's phone rings first; when it answers, the outbound context dials the customer. Our call id is the
   *  first channel's id, so every event of the call carries it (`linkedid`). */
  async originate(cmd: OriginateCommand): Promise<CommandResult> {
    const r = await this.command('channels', 'POST', {
      endpoint: `${this.options.agentTech}/${cmd.fromExtension}`, extension: cmd.to, context: this.options.outboundContext, priority: '1',
      callerId: cmd.callerId, timeout: '30', channelId: cmd.reference,
    });
    return r.ok ? { ok: true, providerCallId: cmd.reference } : r;
  }

  hangup(providerCallId: string): Promise<CommandResult> {
    return this.command(`channels/${encodeURIComponent(providerCallId)}`, 'DELETE');
  }

  parseWebhook(): ParsedWebhook {
    throw new Error('an Asterisk ARI provider sends its events over the ARI WebSocket, not webhooks');
  }

  setAgentState(): Promise<CommandResult> {
    return Promise.resolve(unsupported('ARI has no agent state; use queue member pause in the dialplan'));
  }

  setRecording(providerCallId: string, action: 'pause' | 'resume'): Promise<CommandResult> {
    return this.command(`recordings/live/${encodeURIComponent(ariRecordingName(providerCallId))}/pause`, action === 'pause' ? 'POST' : 'DELETE');
  }

  /** Records a bridge our app controls (Asterisk refuses others with 409). */
  recordBridge(bridgeId: string, name: string): Promise<CommandResult> {
    return this.command(`bridges/${encodeURIComponent(bridgeId)}/record`, 'POST', { name, format: 'wav', ifExists: 'overwrite' });
  }

  /** A snoop channel on the agent's leg hearing both directions; it enters our app with `record,<call>`. */
  snoopForRecording(channelId: string, providerCallId: string): Promise<CommandResult> {
    return this.command(`channels/${encodeURIComponent(channelId)}/snoop`, 'POST', { spy: 'both', whisper: 'none', app: this.options.appName, appArgs: `record,${providerCallId}` });
  }

  /** Records a channel in our app (the recording snoop) under the call's recording name. */
  recordChannel(channelId: string, name: string): Promise<CommandResult> {
    return this.command(`channels/${encodeURIComponent(channelId)}/record`, 'POST', { name, format: 'wav', ifExists: 'overwrite' });
  }

  /** The agent leg of a call: its own id for a call we originated, else the agent channel whose `CHANNEL(linkedid)`
   *  is the call (the ARI channel model carries no linked id). */
  private async agentLeg(providerCallId: string): Promise<{ ok: true; channel: z.infer<typeof ChannelJson> } | Extract<CommandResult, { ok: false }>> {
    const list = await this.call('channels', 'GET');
    if (!(list instanceof Response)) return list;
    if (!list.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(list.status)}` };
    const channels = z.array(ChannelJson).safeParse(await list.json().catch(() => null));
    if (!channels.success) return { ok: false, code: 'PROVIDER_ERROR', message: 'malformed channel list' };
    const agents = channels.data.filter((c) => c.name.startsWith(`${this.options.agentTech}/`) && !c.name.startsWith(this.options.trunkPrefix));
    const own = agents.find((c) => c.id === providerCallId);
    if (own) return { ok: true, channel: own };
    for (const c of agents) {
      const v = await this.call(`channels/${encodeURIComponent(c.id)}/variable`, 'GET', { variable: 'CHANNEL(linkedid)' });
      if (!(v instanceof Response) || !v.ok) continue;
      const value = z.object({ value: z.string() }).safeParse(await v.json().catch(() => null));
      if (value.success && value.data.value === providerCallId) return { ok: true, channel: c };
    }
    return { ok: false, code: 'PROVIDER_ERROR', message: 'the agent leg of the call is not up' };
  }

  /** A snoop channel on the agent's leg (listen: hears both; whisper: the agent also hears the supervisor; barge: both
   *  parties do), then the supervisor's phone is rung; when it answers, the gateway bridges it with the snoop. */
  async monitor(providerCallId: string, mode: MonitorMode, supervisorExtension: string): Promise<CommandResult> {
    const leg = await this.agentLeg(providerCallId);
    if (!leg.ok) return leg;
    const agent = leg.channel;
    const whisper = mode === 'listen' ? 'none' : mode === 'whisper' ? 'out' : 'both';
    const snoop = await this.call(`channels/${encodeURIComponent(agent.id)}/snoop`, 'POST', { spy: 'both', whisper, app: this.options.appName, appArgs: 'monitor' });
    if (!(snoop instanceof Response)) return snoop;
    if (!snoop.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(snoop.status)}` };
    const snoopId = z.object({ id: z.string().min(1) }).safeParse(await snoop.json().catch(() => null));
    if (!snoopId.success) return { ok: false, code: 'PROVIDER_ERROR', message: 'no snoop channel' };
    return this.command('channels', 'POST', {
      endpoint: `${this.options.agentTech}/${supervisorExtension}`, app: this.options.appName, appArgs: `monitor-join,${snoopId.data.id}`, timeout: '30',
    });
  }

  /** The supervisor answered: one mixing bridge with the snoop channel. */
  async joinMonitor(snoopChannelId: string, supervisorChannelId: string): Promise<CommandResult> {
    const b = await this.call('bridges', 'POST', { type: 'mixing' });
    if (!(b instanceof Response)) return b;
    if (!b.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(b.status)}` };
    const bridge = z.object({ id: z.string().min(1) }).safeParse(await b.json().catch(() => null));
    if (!bridge.success) return { ok: false, code: 'PROVIDER_ERROR', message: 'no bridge' };
    return this.command(`bridges/${encodeURIComponent(bridge.data.id)}/addChannel`, 'POST', { channel: `${snoopChannelId},${supervisorChannelId}` });
  }

  fetchCdr(): Promise<CdrRecord[] | Extract<CommandResult, { ok: false }>> {
    return Promise.resolve(unsupported('Asterisk CDR is imported through the Data Service (POST /dataservice/v1/cdr-imports)'));
  }

  async fetchRecording(recordingRef: string): Promise<{ ok: true; audio: Buffer; mime: string } | Extract<CommandResult, { ok: false }>> {
    const r = await this.call(`recordings/stored/${encodeURIComponent(recordingRef)}/file`, 'GET');
    if (!(r instanceof Response)) return r;
    if (!r.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
    const mime = (r.headers.get('content-type') ?? 'audio/wav').split(';')[0]?.trim() ?? 'audio/wav';
    return { ok: true, audio: Buffer.from(await r.arrayBuffer()), mime };
  }
}
