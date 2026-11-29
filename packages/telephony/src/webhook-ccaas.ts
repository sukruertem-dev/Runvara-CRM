import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CommandResult, OriginateCommand, ProviderCapabilities, ProviderConfig, TelephonyProvider } from './provider';
import { TELEPHONY_SCHEMA, TelephonyEvent, type CallEventType, type EndCause } from './schema';

// Webhook CCaaS adapter (ADR-0015, requirements review E2): a Twilio-style contract. The provider posts call status
// callbacks as JSON (one event or `{ events: [...] }`); commands go to its REST API with Basic auth.
//   CallStatus: ringing | in-progress | on-hold | resumed | transferred | completed | busy | no-answer | failed | canceled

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
const Batch = z.object({ events: z.array(Callback).min(1).max(100) }).loose();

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
    return { originate: true, hangup: true, hold: false, transfer: false, recording: false, monitoring: false, agentStateSync: false, cdrPull: false };
  }

  private async call(path: string, init: { method: string; body?: unknown }): Promise<Response | CommandResult> {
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

  parseWebhook(body: unknown, receivedAt: Date): TelephonyEvent[] {
    const batch = Batch.safeParse(body);
    const items: z.infer<typeof Callback>[] = batch.success ? batch.data.events : [Callback.parse(body)];
    return items.map((c) => {
      const t = TYPE[c.CallStatus];
      // Without an event id: a hash of what makes the callback unique, so a resend is the same event.
      const id = c.EventId ?? createHash('sha256').update(`${c.CallSid}|${c.CallStatus}|${c.Timestamp}`).digest('hex');
      return TelephonyEvent.parse({
        schema: TELEPHONY_SCHEMA, providerEventId: id, providerCallId: c.CallSid, type: t.type, occurredAt: c.Timestamp, receivedAt: receivedAt.toISOString(),
        direction: c.Direction === 'inbound' ? 'in' : 'out', from: e164(c.From), to: e164(c.To),
        agentExtension: c.AgentExtension ?? null, queueRef: c.QueueRef ?? null, cause: t.cause, durationSec: c.Duration ?? null, transferTo: c.TransferTo ?? null,
        raw: Object.fromEntries(Object.entries(c).filter(([k]) => !['tenantId', 'tenant_id', 'TenantId'].includes(k))),
      });
    });
  }
}
