import { z } from 'zod';

// Normalized telephony event, v1 (ADR-0015 §3). Every adapter turns its provider's events into this shape; nothing
// above the adapter knows a provider. There is no tenant field: the tenant comes from the provider configuration and
// the DID, never from the event (a body that carries one is ignored).

export const TELEPHONY_SCHEMA = 'flexa.telephony.v1';
export const CallEventType = z.enum(['call.ringing', 'call.answered', 'call.held', 'call.resumed', 'call.transferred', 'call.ended']);
export type CallEventType = z.infer<typeof CallEventType>;
export const EndCause = z.enum(['completed', 'busy', 'no_answer', 'failed', 'canceled']);
export type EndCause = z.infer<typeof EndCause>;

const E164 = z.string().regex(/^\+[1-9]\d{6,14}$/);
const Instant = z.iso.datetime({ offset: true });

export const TelephonyEvent = z.object({
  schema: z.literal(TELEPHONY_SCHEMA),
  /** Unique per provider; a deterministic hash when the provider has none. */
  providerEventId: z.string().min(1).max(200),
  providerCallId: z.string().min(1).max(200),
  type: CallEventType,
  /** The provider's clock. */
  occurredAt: Instant,
  /** Ours. */
  receivedAt: Instant,
  direction: z.enum(['in', 'out']),
  from: E164,
  /** The DID for an inbound call; the dialled number for an outbound one. */
  to: E164,
  agentExtension: z.string().min(1).max(40).nullable(),
  queueRef: z.string().min(1).max(80).nullable(),
  cause: EndCause.nullable(),
  /** The provider's own duration (seconds), used when its clock drifts. */
  durationSec: z.number().int().min(0).nullable(),
  /** Transfer target (extension or number). */
  transferTo: z.string().min(1).max(80).nullable(),
  raw: z.record(z.string(), z.unknown()),
});
export type TelephonyEvent = z.infer<typeof TelephonyEvent>;

/** A call recording the provider finished (CC-12, P10b): fetched, encrypted and stored by us. */
export const RecordingReady = z.object({
  providerEventId: z.string().min(1).max(200),
  providerCallId: z.string().min(1).max(200),
  recordingRef: z.string().min(1).max(200),
  durationSec: z.number().int().min(0).nullable(),
  occurredAt: Instant,
});
export type RecordingReady = z.infer<typeof RecordingReady>;

/** The provider's side of an agent's state (CC-10, two-way sync). */
export const ProviderAgentState = z.enum(['ready', 'on_call', 'break', 'offline']);
export type ProviderAgentState = z.infer<typeof ProviderAgentState>;
export const AgentStateEvent = z.object({
  providerEventId: z.string().min(1).max(200),
  agentExtension: z.string().min(1).max(40),
  state: ProviderAgentState,
  reason: z.string().min(1).max(80).nullable(),
  occurredAt: Instant,
});
export type AgentStateEvent = z.infer<typeof AgentStateEvent>;

/** One webhook body, by kind. */
export interface ParsedWebhook {
  calls: TelephonyEvent[];
  recordings: RecordingReady[];
  agents: AgentStateEvent[];
}

/** A call detail record from the provider (CC-21, reconciliation): its own account of a call. */
export const CdrRecord = z.object({
  providerCallId: z.string().min(1).max(200),
  direction: z.enum(['in', 'out']),
  from: E164,
  to: E164,
  startedAt: Instant,
  answeredAt: Instant.nullable(),
  endedAt: Instant.nullable(),
  durationSec: z.number().int().min(0).nullable(),
  cause: EndCause.nullable(),
  agentExtension: z.string().min(1).max(40).nullable(),
  queueRef: z.string().min(1).max(80).nullable(),
});
export type CdrRecord = z.infer<typeof CdrRecord>;
