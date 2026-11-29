import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CommandResult, MonitorMode, OriginateCommand, ProviderCapabilities, ProviderConfig, TelephonyProvider } from './provider';
import { AgentStateEvent, CdrRecord, RecordingReady, TELEPHONY_SCHEMA, TelephonyEvent, type CallEventType, type EndCause, type ParsedWebhook, type ProviderAgentState } from './schema';

// Webhook CCaaS adapter (ADR-0015, requirements review E2): a Twilio-style contract. The provider posts call status
// callbacks as JSON (one event or `{ events: [...] }`); commands go to its REST API with Basic auth.
//   CallStatus: ringing | in-progress | on-hold | resumed | transferred | completed | busy | no-answer | failed | canceled
// P10b adds recording callbacks (`RecordingSid`), agent status callbacks (`AgentStatus`) and the REST endpoints
// `Agents/{ext}/Status`, `Calls/{sid}/Recording`, `Calls/{sid}/Monitor`, `Calls?StartTimeAfter&StartTimeBefore` (CDR)
// and `Recordings/{sid}` (audio).

const Callback = z.object({
  CallSid: z.string().min(1).max(200),
  EventId: z.string().min(1).max(200).optional(),
  CallStatus: z.enum(['ringing', 'in-progress', 'on-hold', 'resumed', 'transferred', 'completed', 'busy', 'no-answer', 'failed', 'canceled']),
  Direction: z.enum(['inbound', 'outbound', 'outbound-api']),
  From: z.string().min(1).max(40),
  To: z.string().min(1).max(40),
  Timestamp: z.iso.datetime({ offset: true }),
  AgentExtension: z.string().min(1).max(40).optional(),
  QueueRef: z.string().min(1).max(80).optional(),
  Duration: z.coerce.number().int().min(0).optional(),
  TransferTo: z.string().min(1).max(80).optional(),
}).loose();
const RecordingCallback = z.object({
  RecordingSid: z.string().min(1).max(200),
  CallSid: z.string().min(1).max(200),
  EventId: z.string().min(1).max(200).optional(),
  RecordingStatus: z.literal('completed'),
  RecordingDuration: z.coerce.number().int().min(0).optional(),
  Timestamp: z.iso.datetime({ offset: true }),
}).loose();
const AGENT_STATUS = { available: 'ready', busy: 'on_call', break: 'break', offline: 'offline' } as const satisfies Record<string, ProviderAgentState>;
const AgentCallback = z.object({
  AgentExtension: z.string().min(1).max(40),
  AgentStatus: z.enum(['available', 'busy', 'break', 'offline']),
  BreakReason: z.string().min(1).max(80).optional(),
  EventId: z.string().min(1).max(200).optional(),
  Timestamp: z.iso.datetime({ offset: true }),
}).loose();
const Batch = z.object({ events: z.array(z.record(z.string(), z.unknown())).min(1).max(100) }).loose();
const Cdr = z.object({
  CallSid: z.string().min(1).max(200),
  Direction: z.enum(['inbound', 'outbound', 'outbound-api']),
  From: z.string().min(1).max(40),
  To: z.string().min(1).max(40),
  StartTime: z.iso.datetime({ offset: true }),
  AnswerTime: z.iso.datetime({ offset: true }).nullish(),
  EndTime: z.iso.datetime({ offset: true }).nullish(),
  Duration: z.coerce.number().int().min(0).nullish(),
  Status: z.enum(['ringing', 'in-progress', 'completed', 'busy', 'no-answer', 'failed', 'canceled']),
  AgentExtension: z.string().min(1).max(40).nullish(),
  QueueRef: z.string().min(1).max(80).nullish(),
}).loose();
const STATUS_AGENT: Record<ProviderAgentState, keyof typeof AGENT_STATUS> = { ready: 'available', on_call: 'busy', break: 'break', offline: 'offline' };
const ENDED = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
const hash = (v: string): string => createHash('sha256').update(v).digest('hex');

const TYPE: Record<z.infer<typeof Callback>['CallStatus'], { type: CallEventType; cause: EndCause | null }> = {
  'ringing': { type: 'call.ringing', cause: null },
  'in-progress': { type: 'call.answered', cause: null },
  'on-hold': { type: 'call.held', cause: null },
  'resumed': { type: 'call.resumed', cause: null },
  'transferred': { type: 'call.transferred', cause: null },
  'completed': { type: 'call.ended', cause: 'completed' },
  'busy': { type: 'call.ended', cause: 'busy' },
  'no-answer': { type: 'call.ended', cause: 'no_answer' },
  'failed': { type: 'call.ended', cause: 'failed' },
  'canceled': { type: 'call.ended', cause: 'canceled' },
};

/** Numbers as the provider sends them, in E.164 when they already are; national forms are normalized by the caller. */
const e164 = (v: string): string => (v.startsWith('+') ? v : `+${v.replace(/\D/g, '')}`);

export class WebhookCcaasProvider implements TelephonyProvider {
  readonly kind = 'webhook_ccaas';

  constructor(private readonly cfg: ProviderConfig, private readonly fetcher: typeof fetch = fetch) {}

  capabilities(): ProviderCapabilities {
    return { originate: true, hangup: true, hold: false, transfer: false, recording: true, monitoring: true, agentStateSync: true, cdrPull: true };
  }

  private async call(path: string, init: { method: string; body?: unknown }): Promise<Response | Extract<CommandResult, { ok: false }>> {
    try {
      return await this.fetcher(new URL(path, this.cfg.baseUrl), {
        method: init.method,
        headers: { authorization: `Basic ${Buffer.from(`${this.cfg.accountId}:${this.cfg.apiToken}`).toString('base64')}`, 'content-type': 'application/json' },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (e) {
      return { ok: false, code: 'PROVIDER_UNREACHABLE', message: (e as Error).message };
    }
  }

  async health(): Promise<CommandResult> {
    const r = await this.call('Health', { method: 'GET' });
    if (!(r instanceof Response)) return r;
    return r.ok ? { ok: true } : { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
  }

  async originate(cmd: OriginateCommand): Promise<CommandResult> {
    const r = await this.call('Calls', { method: 'POST', body: { From: cmd.fromExtension, CallerId: cmd.callerId, To: cmd.to, Reference: cmd.reference } });
    if (!(r instanceof Response)) return r;
    if (!r.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
    const body = z.object({ CallSid: z.string().min(1).max(200) }).safeParse(await r.json().catch(() => null));
    return body.success ? { ok: true, providerCallId: body.data.CallSid } : { ok: false, code: 'PROVIDER_ERROR', message: 'no CallSid' };
  }

  async hangup(providerCallId: string): Promise<CommandResult> {
    const r = await this.call(`Calls/${encodeURIComponent(providerCallId)}`, { method: 'DELETE' });
    if (!(r instanceof Response)) return r;
    return r.ok ? { ok: true } : { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
  }

  private async command(path: string, body: unknown): Promise<CommandResult> {
    const r = await this.call(path, { method: 'POST', body });
    if (!(r instanceof Response)) return r;
    return r.ok ? { ok: true } : { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
  }

  setAgentState(extension: string, state: ProviderAgentState, reason: string | null): Promise<CommandResult> {
    return this.command(`Agents/${encodeURIComponent(extension)}/Status`, { Status: STATUS_AGENT[state], ...(reason ? { Reason: reason } : {}) });
  }

  setRecording(providerCallId: string, action: 'pause' | 'resume'): Promise<CommandResult> {
    return this.command(`Calls/${encodeURIComponent(providerCallId)}/Recording`, { Action: action });
  }

  monitor(providerCallId: string, mode: MonitorMode, supervisorExtension: string): Promise<CommandResult> {
    return this.command(`Calls/${encodeURIComponent(providerCallId)}/Monitor`, { Mode: mode, Extension: supervisorExtension });
  }

  async fetchCdr(since: Date, until: Date): Promise<CdrRecord[] | Extract<CommandResult, { ok: false }>> {
    const q = new URLSearchParams({ StartTimeAfter: since.toISOString(), StartTimeBefore: until.toISOString() });
    const r = await this.call(`Calls?${q.toString()}`, { method: 'GET' });
    if (!(r instanceof Response)) return r;
    if (!r.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
    const body = z.object({ calls: z.array(z.unknown()).max(10_000) }).safeParse(await r.json().catch(() => null));
    if (!body.success) return { ok: false, code: 'PROVIDER_ERROR', message: 'malformed CDR list' };
    const out: CdrRecord[] = [];
    // A record we cannot read is skipped, not fatal: the rest of the window still reconciles.
    for (const raw of body.data.calls) {
      const c = Cdr.safeParse(raw);
      if (!c.success) continue;
      const ended = ENDED.has(c.data.Status);
      const cause = ended ? TYPE[c.data.Status].cause : null;
      const rec = CdrRecord.safeParse({
        providerCallId: c.data.CallSid, direction: c.data.Direction === 'inbound' ? 'in' : 'out', from: e164(c.data.From), to: e164(c.data.To),
        startedAt: c.data.StartTime, answeredAt: c.data.AnswerTime ?? null, endedAt: ended ? (c.data.EndTime ?? null) : null, durationSec: c.data.Duration ?? null,
        cause, agentExtension: c.data.AgentExtension ?? null, queueRef: c.data.QueueRef ?? null,
      });
      if (rec.success) out.push(rec.data);
    }
    return out;
  }

  async fetchRecording(recordingRef: string): Promise<{ ok: true; audio: Buffer; mime: string } | Extract<CommandResult, { ok: false }>> {
    const r = await this.call(`Recordings/${encodeURIComponent(recordingRef)}`, { method: 'GET' });
    if (!(r instanceof Response)) return r;
    if (!r.ok) return { ok: false, code: 'PROVIDER_ERROR', message: `HTTP ${String(r.status)}` };
    const mime = (r.headers.get('content-type') ?? 'audio/mpeg').split(';')[0]?.trim() ?? 'audio/mpeg';
    return { ok: true, audio: Buffer.from(await r.arrayBuffer()), mime };
  }

  parseWebhook(body: unknown, receivedAt: Date): ParsedWebhook {
    const batch = Batch.safeParse(body);
    const items: unknown[] = batch.success ? batch.data.events : [body];
    const out: ParsedWebhook = { calls: [], recordings: [], agents: [] };
    for (const item of items) {
      const keys = typeof item === 'object' && item !== null ? item : {};
      if ('RecordingSid' in keys) {
        const r = RecordingCallback.parse(item);
        out.recordings.push(RecordingReady.parse({
          providerEventId: r.EventId ?? hash(`rec|${r.RecordingSid}`), providerCallId: r.CallSid, recordingRef: r.RecordingSid,
          durationSec: r.RecordingDuration ?? null, occurredAt: r.Timestamp,
        }));
      } else if ('AgentStatus' in keys) {
        const a = AgentCallback.parse(item);
        out.agents.push(AgentStateEvent.parse({
          providerEventId: a.EventId ?? hash(`agent|${a.AgentExtension}|${a.AgentStatus}|${a.Timestamp}`), agentExtension: a.AgentExtension,
          state: AGENT_STATUS[a.AgentStatus], reason: a.BreakReason ?? null, occurredAt: a.Timestamp,
        }));
      } else {
        out.calls.push(this.callEvent(Callback.parse(item), receivedAt));
      }
    }
    return out;
  }

  private callEvent(c: z.infer<typeof Callback>, receivedAt: Date): TelephonyEvent {
    {
      const t = TYPE[c.CallStatus];
      // Without an event id: a hash of what makes the callback unique, so a resend is the same event.
      const id = c.EventId ?? hash(`${c.CallSid}|${c.CallStatus}|${c.Timestamp}`);
      return TelephonyEvent.parse({
        schema: TELEPHONY_SCHEMA, providerEventId: id, providerCallId: c.CallSid, type: t.type, occurredAt: c.Timestamp, receivedAt: receivedAt.toISOString(),
        direction: c.Direction === 'inbound' ? 'in' : 'out', from: e164(c.From), to: e164(c.To),
        agentExtension: c.AgentExtension ?? null, queueRef: c.QueueRef ?? null, cause: t.cause, durationSec: c.Duration ?? null, transferTo: c.TransferTo ?? null,
        raw: Object.fromEntries(Object.entries(c).filter(([k]) => !['tenantId', 'tenant_id', 'TenantId'].includes(k))),
      });
    }
  }
}
