import { describe, expect, it } from 'vitest';
import { deriveCall } from './state';
import { ipAllowed, signBody, verifySignature } from './signature';
import { Simulator, type SimCallback } from './simulator';
import { WebhookCcaasProvider } from './webhook-ccaas';

const provider = new WebhookCcaasProvider({ baseUrl: 'http://127.0.0.1:1/', accountId: 'a', apiToken: 't' });
const sim = new Simulator({ secret: 's', post: () => Promise.resolve(200) });
const normalize = (events: SimCallback[], receivedLagSec = 0) =>
  events.flatMap((e) => provider.parseWebhook(e, new Date(new Date(e.Timestamp).getTime() + receivedLagSec * 1000)).calls);

function scenario() {
  const c = sim.incoming({ from: '+905321112233', did: '+902123334455', agent: '101', queue: 'satis' }, Date.parse('2026-11-28T09:00:00Z'));
  return [c.event('ringing', 0), c.event('in-progress', 5), c.event('on-hold', 20), c.event('resumed', 15), c.event('completed', 40)];
}

describe('call state machine (AC-G7-2)', () => {
  it('derives status and durations from the events', () => {
    const d = deriveCall(normalize(scenario()));
    expect(d).toMatchObject({ status: 'ended', cause: 'completed', heldSec: 15, durationSec: 80, talkSec: 60, agentExtension: '101', queueRef: 'satis', clockSkewSec: 0 });
    expect(d.answeredAt).toBe('2026-11-28T09:00:05.000Z');
  });

  it('the same result whatever the order and with duplicates', () => {
    const events = normalize(scenario());
    const reference = deriveCall(events);
    const shuffled = [events[4], events[0], events[2], events[4], events[1], events[3], events[0]].filter((e) => e !== undefined);
    expect(deriveCall(shuffled)).toEqual(reference);
    expect(deriveCall([...events].reverse())).toEqual(reference);
  });

  it('ended is terminal; an unanswered call ends as no answer; a hold still open at the end counts until the end', () => {
    const c = sim.incoming({ from: '+905321112233', did: '+902123334455' }, Date.parse('2026-11-28T09:00:00Z'));
    expect(deriveCall(normalize([c.event('ringing', 0), c.event('canceled', 20)]))).toMatchObject({ status: 'ended', cause: 'canceled', talkSec: null });
    const d = sim.incoming({ from: '+905321112233', did: '+902123334455' }, Date.parse('2026-11-28T09:00:00Z'));
    const late = normalize([d.event('ringing', 0), d.event('in-progress', 2), d.event('on-hold', 10), d.event('completed', 30)]);
    expect(deriveCall(late)).toMatchObject({ status: 'ended', heldSec: 30, talkSec: 10 });
    // An answer arriving after the end does not reopen the call.
    expect(deriveCall([...late, ...normalize([d.event('in-progress', 5)])]).status).toBe('ended');
  });

  it('prefers the provider duration when its clock drifts by more than 5 s', () => {
    const d = deriveCall(normalize(scenario(), 30));
    expect(d.clockSkewSec).toBe(30);
    expect(d.durationSec).toBe(75);
  });
});

describe('webhook contract', () => {
  it('signatures: valid, stale, forged, rotated secrets', () => {
    const body = '{"a":1}';
    const now = 1_800_000_000;
    expect(verifySignature(['s'], signBody('s', body, now), body, now)).toEqual({ ok: true });
    expect(verifySignature(['s'], signBody('s', body, now - 301), body, now)).toEqual({ ok: false, reason: 'stale' });
    expect(verifySignature(['s'], signBody('x', body, now), body, now)).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifySignature(['s'], signBody('s', body, now), '{"a":2}', now)).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifySignature(['new', 'old'], signBody('old', body, now), body, now)).toEqual({ ok: true });
    expect(verifySignature(['s'], undefined, body, now)).toEqual({ ok: false, reason: 'missing' });
    expect(verifySignature(['s'], 'garbage', body, now)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('IP allow list', () => {
    expect(ipAllowed('10.1.2.3', [])).toBe(true);
    expect(ipAllowed('10.1.2.3', ['10.1.0.0/16'])).toBe(true);
    expect(ipAllowed('::ffff:10.1.2.3', ['10.1.0.0/16'])).toBe(true);
    expect(ipAllowed('10.2.2.3', ['10.1.0.0/16', '192.168.1.5'])).toBe(false);
    expect(ipAllowed('192.168.1.5', ['192.168.1.5'])).toBe(true);
  });

  it('a tenant id in the body is dropped; a resend without an event id is the same event', () => {
    const [e] = provider.parseWebhook({ CallSid: 'CA1', CallStatus: 'ringing', Direction: 'inbound', From: '+905321112233', To: '+902123334455', Timestamp: '2026-11-28T09:00:00Z', tenantId: 'evil' }, new Date()).calls;
    expect(e?.raw).not.toHaveProperty('tenantId');
    expect(e).not.toHaveProperty('tenantId');
    const again = provider.parseWebhook({ CallSid: 'CA1', CallStatus: 'ringing', Direction: 'inbound', From: '+905321112233', To: '+902123334455', Timestamp: '2026-11-28T09:00:00Z' }, new Date());
    expect(again.calls[0]?.providerEventId).toBe(e?.providerEventId);
    expect(() => provider.parseWebhook({ CallSid: 'CA1' }, new Date())).toThrow();
  });

  it('recording and agent status callbacks, alone or in a batch', () => {
    const parsed = provider.parseWebhook({ events: [
      { RecordingSid: 'RE1', CallSid: 'CA1', RecordingStatus: 'completed', RecordingDuration: 42, Timestamp: '2026-11-29T09:00:00Z' },
      { AgentExtension: '101', AgentStatus: 'break', BreakReason: 'Yemek', Timestamp: '2026-11-29T09:01:00Z' },
      { CallSid: 'CA1', CallStatus: 'completed', Direction: 'inbound', From: '+905321112233', To: '+902123334455', Timestamp: '2026-11-29T09:00:00Z' },
    ] }, new Date());
    expect(parsed.recordings).toEqual([expect.objectContaining({ providerCallId: 'CA1', recordingRef: 'RE1', durationSec: 42 })]);
    expect(parsed.agents).toEqual([expect.objectContaining({ agentExtension: '101', state: 'break', reason: 'Yemek' })]);
    expect(parsed.calls).toHaveLength(1);
  });
});

describe('simulator command side (P10b)', () => {
  it('CDR from every call played, lost callbacks included; recordings; agent status; offline health', async () => {
    const posted: string[] = [];
    const s = new Simulator({ secret: 's', post: (body) => { posted.push(body); return Promise.resolve(202); } });
    const base = await s.listen();
    const p = new WebhookCcaasProvider({ baseUrl: base, accountId: 'a', apiToken: 't' });
    try {
      const start = Date.parse('2026-11-29T09:00:00Z');
      const c = s.incoming({ from: '+905321112233', did: '+902123334455', agent: '101' }, start);
      await c.ring();
      s.offline = true;
      expect(await c.answer(5)).toEqual([0]);
      await c.end(40);
      expect(await p.health()).toMatchObject({ ok: false });
      s.offline = false;
      expect(posted).toHaveLength(1);
      const cdr = await p.fetchCdr(new Date(start - 60_000), new Date(start + 60_000));
      expect(cdr).toEqual([expect.objectContaining({ providerCallId: c.sid, direction: 'in', answeredAt: '2026-11-29T09:00:05.000Z', endedAt: '2026-11-29T09:00:45.000Z', durationSec: 40, cause: 'completed', agentExtension: '101' })]);
      expect(await p.fetchCdr(new Date(start + 60_000), new Date(start + 120_000))).toEqual([]);
      const rec = await c.recorded(Buffer.from('audio-bytes'), 40);
      expect(await p.fetchRecording(rec.sid)).toMatchObject({ ok: true, mime: 'audio/mpeg', audio: Buffer.from('audio-bytes') });
      expect(await p.setAgentState('101', 'break', 'Yemek')).toEqual({ ok: true });
      expect(await p.setRecording(c.sid, 'pause')).toEqual({ ok: true });
      expect(await p.monitor(c.sid, 'whisper', '200')).toEqual({ ok: true });
      expect(s.commands.filter((x) => x.method === 'POST').map((x) => [x.path, x.body])).toEqual([
        ['/Agents/101/Status', { Status: 'break', Reason: 'Yemek' }],
        [`/Calls/${c.sid}/Recording`, { Action: 'pause' }],
        [`/Calls/${c.sid}/Monitor`, { Mode: 'whisper', Extension: '200' }],
      ]);
    } finally {
      await s.close();
    }
  });
});
