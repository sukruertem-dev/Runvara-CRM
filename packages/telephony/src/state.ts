import type { EndCause, TelephonyEvent } from './schema';

// The call state machine (ADR-0015 §5): ringing → answered → held ⇄ answered → (transferred) → ended. The state is
// derived from all events of a call, so the order they arrive in and duplicates do not matter: each event sets the
// time it stands for, the furthest stage wins, `ended` is terminal. Durations come from the timestamps; when the
// provider's clock is more than 5 s off ours, its own duration is preferred.

export type CallStatus = 'ringing' | 'answered' | 'held' | 'ended';
export interface DerivedCall {
  status: CallStatus;
  ringingAt: string | null;
  answeredAt: string | null;
  endedAt: string | null;
  cause: EndCause | null;
  /** Seconds on hold, closed holds plus one still open at the end. */
  heldSec: number;
  /** From the first event to the end. */
  durationSec: number | null;
  /** Answered to end, without the time on hold. */
  talkSec: number | null;
  agentExtension: string | null;
  queueRef: string | null;
  transfers: string[];
  /** The largest |receivedAt − occurredAt| seen, in seconds. */
  clockSkewSec: number;
}

const RANK: Record<TelephonyEvent['type'], number> = { 'call.ringing': 0, 'call.answered': 1, 'call.held': 2, 'call.resumed': 3, 'call.transferred': 4, 'call.ended': 5 };
const ms = (iso: string): number => new Date(iso).getTime();
const sec = (a: number, b: number): number => Math.max(0, Math.round((b - a) / 1000));
export const SKEW_LIMIT_SEC = 5;

export function deriveCall(input: readonly TelephonyEvent[]): DerivedCall {
  // Duplicates (same provider event id) count once.
  const seen = new Set<string>();
  const events = input.filter((e) => (seen.has(e.providerEventId) ? false : (seen.add(e.providerEventId), true)))
    .sort((a, b) => ms(a.occurredAt) - ms(b.occurredAt) || RANK[a.type] - RANK[b.type]);
  const first = (type: TelephonyEvent['type']) => events.find((e) => e.type === type) ?? null;
  const ringing = first('call.ringing');
  const answered = first('call.answered');
  const ended = first('call.ended');
  const endAt = ended ? ms(ended.occurredAt) : null;

  // Hold periods in time order; anything after the end is ignored.
  let heldSec = 0;
  let holdFrom: number | null = null;
  let onHold = false;
  for (const e of events) {
    const at = ms(e.occurredAt);
    if (endAt !== null && at > endAt) break;
    if (e.type === 'call.held' && !onHold) { onHold = true; holdFrom = at; }
    if (e.type === 'call.resumed' && onHold && holdFrom !== null) { heldSec += sec(holdFrom, at); onHold = false; holdFrom = null; }
  }
  if (onHold && holdFrom !== null && endAt !== null) heldSec += sec(holdFrom, endAt);

  const clockSkewSec = events.reduce((m, e) => Math.max(m, Math.abs(ms(e.receivedAt) - ms(e.occurredAt)) / 1000), 0);
  const start = events[0] ? ms(events[0].occurredAt) : null;
  let durationSec = start !== null && endAt !== null ? sec(start, endAt) : null;
  if (clockSkewSec > SKEW_LIMIT_SEC && ended?.durationSec !== null && ended?.durationSec !== undefined) durationSec = ended.durationSec;
  const talkSec = answered && endAt !== null ? Math.max(0, sec(ms(answered.occurredAt), endAt) - heldSec) : null;

  const status: CallStatus = ended ? 'ended' : onHold ? 'held' : answered ? 'answered' : 'ringing';
  const latest = <K extends 'agentExtension' | 'queueRef'>(k: K) => [...events].reverse().find((e) => e[k] !== null)?.[k] ?? null;
  return {
    status,
    ringingAt: ringing?.occurredAt ?? events[0]?.occurredAt ?? null,
    answeredAt: answered?.occurredAt ?? null,
    endedAt: ended?.occurredAt ?? null,
    cause: ended ? (ended.cause ?? (answered ? 'completed' : 'no_answer')) : null,
    heldSec,
    durationSec,
    talkSec,
    agentExtension: latest('agentExtension'),
    queueRef: latest('queueRef'),
    transfers: events.filter((e) => e.type === 'call.transferred' && e.transferTo).map((e) => e.transferTo ?? ''),
    clockSkewSec: Math.round(clockSkewSec),
  };
}
