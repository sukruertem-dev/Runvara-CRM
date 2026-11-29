import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AriSimulator } from './ari-simulator';
import { AriEventNormalizer, ariInstant, AsteriskAriProvider, DEFAULT_ARI_OPTIONS, type AriOutput } from './asterisk-ari';
import { deriveCall } from './state';

// P10c (§22): the ARI adapter against the fake Asterisk — REST commands, the event WebSocket and the normalizer.

let sim: AriSimulator;
let ari: AsteriskAriProvider;
beforeEach(async () => {
  sim = new AriSimulator();
  await sim.start();
  ari = new AsteriskAriProvider({ baseUrl: sim.url, accountId: sim.user, apiToken: sim.password });
});
afterEach(async () => { await sim.stop(); });

/** Events of the simulator as the gateway would read them, through a real WebSocket. */
async function listen(n: AriEventNormalizer): Promise<{ outputs: AriOutput[]; close: () => void; settle: () => Promise<void> }> {
  const outputs: AriOutput[] = [];
  let chain = Promise.resolve();
  const ws = new WebSocket(ari.eventsUrl(), { headers: { authorization: ari.authorization } });
  ws.onmessage = (m: { data: unknown }) => { chain = chain.then(async () => { outputs.push(await n.push(JSON.parse(String(m.data)))); }); };
  await sim.waitForClients(1);
  return { outputs, close: () => { ws.close(); }, settle: async () => { await new Promise((r) => setTimeout(r, 100)); await chain; } };
}

describe('Asterisk ARI', () => {
  it('turns an inbound call (trunk → agent, hold, hangup, recording) into one derived call', async () => {
    const n = new AriEventNormalizer(DEFAULT_ARI_OPTIONS, () => Promise.resolve(null));
    const l = await listen(n);
    const call = sim.inbound('+905321112233', '+902121234567');
    call.answer('1001');
    call.hold();
    call.unhold();
    call.hangup(16);
    call.recorded(Buffer.from('wav'), 42);
    await l.settle();
    const events = l.outputs.flatMap((o) => o.calls);
    // The trunk rings (no agent yet), then the agent's phone rings (the call is theirs: screen pop), then answers.
    expect(events.map((e) => e.type)).toEqual(['call.ringing', 'call.ringing', 'call.answered', 'call.held', 'call.resumed', 'call.ended']);
    expect(events[0]).toMatchObject({ direction: 'in', from: '+905321112233', to: '+902121234567', providerCallId: call.linkedid, agentExtension: null });
    expect(events[1]?.agentExtension).toBe('1001');
    expect(events[2]?.agentExtension).toBe('1001');
    const d = deriveCall(events);
    expect(d.status).toBe('ended');
    expect(d.cause).toBe('completed');
    // Recording: a snoop on the agent's leg once answered (the dialplan bridge cannot be recorded through ARI).
    expect(l.outputs.flatMap((o) => o.actions)).toEqual([{ kind: 'record_snoop', channelId: call.agent?.id, providerCallId: call.linkedid }]);
    expect(l.outputs.flatMap((o) => o.recordings)).toMatchObject([{ providerCallId: call.linkedid, recordingRef: `flexa-${call.linkedid}`, durationSec: 42 }]);
    expect(n.followed).toBe(0);
    l.close();
  });

  it('a replayed event stream gives the same event ids; an unanswered inbound call is canceled', async () => {
    const run = async () => {
      const n = new AriEventNormalizer(DEFAULT_ARI_OPTIONS, () => Promise.resolve(null));
      const ch = { id: '1700.1', name: 'PJSIP/trunk-00000001', state: 'Ring', caller: { number: '905321112233' }, dialplan: { exten: '902121234567' } };
      const a = await n.push({ type: 'ChannelCreated', timestamp: '2026-11-29T10:00:00.000+0000', channel: ch });
      const b = await n.push({ type: 'ChannelDestroyed', timestamp: '2026-11-29T10:00:09.000+0000', channel: ch, cause: 16 });
      return [...a.calls, ...b.calls];
    };
    const [x, y] = [await run(), await run()];
    expect(x.map((e) => e.providerEventId)).toEqual(y.map((e) => e.providerEventId));
    expect(x[1]?.cause).toBe('canceled');
    expect(x[0]?.from).toBe('+905321112233');
    expect(ariInstant('2026-11-29T10:00:00.000+0000')).toBe('2026-11-29T10:00:00.000Z');
  });

  it('originates through ARI and follows the call once it is resolved (a click-to-call is stored after the PBX took it)', async () => {
    let known = false;
    const n = new AriEventNormalizer(DEFAULT_ARI_OPTIONS, (id) => Promise.resolve(known && id === 'call-ref-1' ? { direction: 'out', from: '+902121234567', to: '+905321112233' } : null));
    const l = await listen(n);
    const r = await ari.originate({ fromExtension: '1001', callerId: '+902121234567', to: '+905321112233', reference: 'call-ref-1' });
    expect(r).toEqual({ ok: true, providerCallId: 'call-ref-1' });
    expect(sim.requests.find((q) => q.method === 'POST' && q.path === '/ari/channels')?.query).toMatchObject({ endpoint: 'PJSIP/1001', extension: '+905321112233', context: 'from-flexa', channelId: 'call-ref-1' });
    await l.settle();
    expect(l.outputs.flatMap((o) => o.calls)).toHaveLength(0);
    known = true;
    const call = sim.callOf('call-ref-1');
    call?.answer('1001');
    call?.hangup(16);
    await l.settle();
    const events = l.outputs.flatMap((o) => o.calls);
    expect(events.map((e) => e.type)).toEqual(['call.ringing', 'call.answered', 'call.ended']);
    expect(events.every((e) => e.direction === 'out' && e.providerCallId === 'call-ref-1' && e.agentExtension === '1001')).toBe(true);
    l.close();
  });

  it('answers the commands: health, hangup, PCI pause, monitoring, recording audio; no agent state, no CDR pull', async () => {
    expect(await ari.health()).toEqual({ ok: true });
    const call = sim.inbound('+905321112233', '+902121234567');
    call.answer('1001');
    // A dialplan bridge is not ours: Asterisk answers 409. The call is recorded through a snoop channel in our app.
    expect(await ari.recordBridge(call.bridgeId ?? '', `flexa-${call.linkedid}`)).toMatchObject({ ok: false, code: 'PROVIDER_ERROR', message: 'HTTP 409' });
    expect(await ari.snoopForRecording(call.agent?.id ?? '', call.linkedid)).toEqual({ ok: true });
    const recSnoop = sim.requests.find((q) => q.path.endsWith('/snoop') && q.query.appArgs?.startsWith('record,'));
    expect(recSnoop?.query).toMatchObject({ spy: 'both', app: 'flexa', appArgs: `record,${call.linkedid}` });
    const snoopId = [...sim.live.values()].find((c) => c.name === `Snoop/${call.agent?.id ?? ''}`)?.id ?? '';
    expect(await ari.recordChannel(snoopId, `flexa-${call.linkedid}`)).toEqual({ ok: true });
    expect(await ari.recordChannel(call.agent?.id ?? '', 'x')).toMatchObject({ ok: false, message: 'HTTP 409' });
    expect(await ari.setRecording(call.linkedid, 'pause')).toEqual({ ok: true });
    expect(sim.recordings.get(`flexa-${call.linkedid}`)?.paused).toBe(true);
    expect(await ari.setRecording(call.linkedid, 'resume')).toEqual({ ok: true });
    expect(sim.recordings.get(`flexa-${call.linkedid}`)?.paused).toBe(false);
    // Monitoring finds the agent leg of an inbound call through CHANNEL(linkedid) (no linkedid in the channel model).
    expect(await ari.monitor(call.linkedid, 'whisper', '2001')).toEqual({ ok: true });
    const snoop = sim.requests.find((q) => q.path.endsWith('/snoop') && q.query.appArgs === 'monitor');
    expect(snoop?.path).toBe(`/ari/channels/${call.agent?.id ?? ''}/snoop`);
    expect(snoop?.query).toMatchObject({ spy: 'both', whisper: 'out' });
    expect(await ari.joinMonitor('snoop-1', 'sup-1')).toEqual({ ok: true });
    expect([...sim.bridges.values()]).toContainEqual(['snoop-1', 'sup-1']);
    sim.stored.set('flexa-x', Buffer.from('wav-bytes'));
    const rec = await ari.fetchRecording('flexa-x');
    expect(rec.ok && rec.audio.toString()).toBe('wav-bytes');
    expect(await ari.hangup(call.linkedid)).toEqual({ ok: true });
    expect(sim.live.has(call.linkedid)).toBe(false);
    expect((await ari.setAgentState()).ok).toBe(false);
    expect(await ari.fetchCdr()).toMatchObject({ ok: false, code: 'CAPABILITY_UNSUPPORTED' });
    expect(ari.capabilities()).toMatchObject({ agentStateSync: false, cdrPull: false, recording: true, monitoring: true });
    sim.offline = true;
    expect((await ari.health()).ok).toBe(false);
    const bad = new AsteriskAriProvider({ baseUrl: sim.url, accountId: 'x', apiToken: 'wrong' });
    sim.offline = false;
    expect(await bad.health()).toMatchObject({ ok: false, code: 'PROVIDER_ERROR' });
  });
});
