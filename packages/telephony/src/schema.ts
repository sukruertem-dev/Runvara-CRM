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
