import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

// A fake Asterisk (P10c, ADR-0015 §7): the ARI REST endpoints the adapter uses and the event WebSocket
// (`/ari/events?app=&subscribeAll=true`, Basic auth), speaking just enough of RFC 6455 to push text frames.
// Scenarios: an inbound call through the trunk to an agent, an originated call, hold, hangup, a finished recording,
// a dropped connection (`dropConnections`) and an unreachable PBX (`offline`). Used by the integration tests and demos.

type Json = Record<string, unknown>;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Asterisk's timestamp format (`+0000` offset). */
const ariTime = (ms: number): string => new Date(ms).toISOString().replace('Z', '+0000');
/** A channel as ARI shows it: the standard channel model has no linked id (it is a channel variable). */
const shown = (c: SimChannel): Json => ({ id: c.id, name: c.name, state: c.state, caller: c.caller, connected: c.connected, dialplan: c.dialplan });

function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65_536 ? Buffer.from([0x81, 126, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  return Buffer.concat([head, payload]);
}

interface SimChannel { id: string; name: string; state: string; caller: { number: string }; connected: { number: string }; dialplan: { context: string; exten: string }; linkedid: string }

export class AriSimCall {
  private clock: number;
  readonly channels: SimChannel[] = [];
  bridgeId: string | null = null;

  constructor(private readonly sim: AriSimulator, readonly linkedid: string, start = Date.now()) {
    this.clock = start;
  }

  private at(afterSec: number): string {
    this.clock += afterSec * 1000;
    return ariTime(this.clock);
  }

  /** A leg of the call; `state` as Asterisk creates it: `Ring` for an incoming leg, `Down` for one opened by Dial. */
  channel(name: string, caller: string, exten: string, id: string = `${String(Date.now())}.${String(this.sim.nextSeq())}`, state: 'Ring' | 'Down' = 'Down'): SimChannel {
    const c: SimChannel = { id, name, state, caller: { number: caller }, connected: { number: '' }, dialplan: { context: 'from-trunk', exten }, linkedid: this.linkedid };
    this.channels.push(c);
    this.sim.live.set(c.id, c);
    return c;
  }

  get trunk(): SimChannel | undefined {
    return this.channels.find((c) => c.name.startsWith(this.sim.trunkPrefix));
  }

  get agent(): SimChannel | undefined {
    return this.channels.find((c) => !c.name.startsWith(this.sim.trunkPrefix));
  }

  created(c: SimChannel, afterSec = 0): void {
    this.sim.send({ type: 'ChannelCreated', timestamp: this.at(afterSec), channel: shown(c) });
  }

  /** The queue rings an agent's phone (inbound): the agent leg is created and dialled. */
  ringAgent(extension: string, afterSec = 1): void {
    const trunk = this.trunk;
    if (!trunk) throw new Error('no trunk leg');
    const agent = this.channel(`PJSIP/${extension}-${randomUUID().slice(0, 8)}`, trunk.caller.number, extension);
    this.created(agent, afterSec);
    this.sim.send({ type: 'Dial', timestamp: this.at(0), caller: shown(trunk), peer: shown(agent), dialstatus: '' });
  }

  /** The agent's phone answers (or, for an originated call, the customer does): Dial ANSWER, both legs bridged. */
  answer(extension: string, afterSec = 3): void {
    if (!this.agent) this.ringAgent(extension);
    const trunk = this.trunk;
    const agent = this.agent;
    if (!trunk || !agent) throw new Error('no trunk leg');
    const ts = this.at(afterSec);
    trunk.state = 'Up';
    agent.state = 'Up';
    const [caller, peer] = trunk.id === this.linkedid ? [trunk, agent] : [agent, trunk];
    this.sim.send({ type: 'Dial', timestamp: ts, caller: shown(caller), peer: shown(peer), dialstatus: 'ANSWER' });
    // A dialplan bridge (not our app's): ARI refuses to record it.
    this.bridgeId = `bridge-${randomUUID()}`;
    this.sim.send({ type: 'ChannelEnteredBridge', timestamp: ts, channel: shown(caller), bridge: { id: this.bridgeId, channels: [caller.id] } });
    this.sim.send({ type: 'ChannelEnteredBridge', timestamp: ts, channel: shown(peer), bridge: { id: this.bridgeId, channels: [caller.id, peer.id] } });
  }

  hold(afterSec = 5): void {
    const t = this.trunk;
    if (t) this.sim.send({ type: 'ChannelHold', timestamp: this.at(afterSec), channel: shown(t) });
  }

  unhold(afterSec = 5): void {
    const t = this.trunk;
    if (t) this.sim.send({ type: 'ChannelUnhold', timestamp: this.at(afterSec), channel: shown(t) });
  }

  /** Every leg hangs up (Q.850 cause, 16 = normal clearing). */
  hangup(cause = 16, afterSec = 10): void {
    const ts = this.at(afterSec);
    for (const c of [...this.channels].reverse()) {
      if (!this.sim.live.has(c.id)) continue;
      this.sim.live.delete(c.id);
      this.sim.send({ type: 'ChannelDestroyed', timestamp: ts, channel: shown(c), cause, cause_txt: cause === 16 ? 'Normal Clearing' : 'Other' });
    }
  }

  /** The bridge recording finished: kept for `GET /ari/recordings/stored/{name}/file`. */
  recorded(audio: Buffer = Buffer.from('RIFF-simulated-wav'), durationSec = 30): string {
    const name = `flexa-${this.linkedid}`;
    this.sim.stored.set(name, audio);
    this.sim.send({ type: 'RecordingFinished', timestamp: this.at(1), recording: { name, format: 'wav', state: 'done', duration: durationSec, target_uri: `bridge:${this.bridgeId ?? ''}` } });
    return name;
  }
}

export class AriSimulator {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private seq = 0;
  readonly live = new Map<string, SimChannel>();
  readonly stored = new Map<string, Buffer>();
  /** Live recordings (of a Stasis bridge or channel), with their paused state. */
  readonly recordings = new Map<string, { target: string; paused: boolean }>();
  readonly bridges = new Map<string, string[]>();
  readonly requests: { method: string; path: string; query: Record<string, string> }[] = [];
  readonly calls: AriSimCall[] = [];
  /** Unreachable: REST answers 503 and no WebSocket is accepted. */
  offline = false;
  url = '';
  connects = 0;

  constructor(readonly user = 'flexa', readonly password = 'ari-test-pass', readonly trunkPrefix = 'PJSIP/trunk') {}

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  get clients(): number {
    return this.sockets.size;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.rest(req, res); });
    this.server.on('upgrade', (req, socket: Socket) => { this.upgrade(req, socket); });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}/`;
  }

  async stop(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((resolve) => { if (this.server) this.server.close(() => { resolve(); }); else resolve(); });
  }

  /** Every event socket is cut (the gateway must reconnect). */
  dropConnections(): void {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  async waitForClients(n = 1, timeoutMs = 5000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.sockets.size < n) {
      if (Date.now() > until) throw new Error(`no ARI client connected within ${String(timeoutMs)} ms`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  send(event: Json): void {
    const data = frame(JSON.stringify({ application: 'flexa', asterisk_id: 'sim', ...event }));
    for (const s of this.sockets) s.write(data);
  }

  private authorized(req: IncomingMessage): boolean {
    return req.headers.authorization === `Basic ${Buffer.from(`${this.user}:${this.password}`).toString('base64')}`;
  }

  private upgrade(req: IncomingMessage, socket: Socket): void {
    const key = req.headers['sec-websocket-key'];
    if (this.offline || !req.url?.startsWith('/ari/events') || typeof key !== 'string') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }
    if (!this.authorized(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.sockets.add(socket);
    this.connects += 1;
    // Client frames (pings, close) are not interpreted: a close frame (opcode 8) ends the socket.
    socket.on('data', (d: Buffer) => { if (d.length > 0 && ((d[0] ?? 0) & 0x0f) === 8) socket.end(); });
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => this.sockets.delete(socket));
  }

  /** An inbound call: the trunk leg from `from` to the DID; `answer(ext)` connects an agent. */
  inbound(from: string, did: string): AriSimCall {
    const id = `${String(Date.now())}.${String(this.nextSeq())}`;
    const call = new AriSimCall(this, id);
    this.calls.push(call);
    call.created(call.channel(`${this.trunkPrefix}-${String(this.seq).padStart(8, '0')}`, from, did, id, 'Ring'));
    return call;
  }

  callOf(linkedid: string): AriSimCall | undefined {
    return this.calls.find((c) => c.linkedid === linkedid);
  }

  private reply(res: ServerResponse, status: number, body?: unknown): true {
    res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
    res.end(body === undefined ? undefined : JSON.stringify(body));
    return true;
  }

  private async rest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    // The request body is not used; it is read so the connection can be reused.
    req.resume();
    await new Promise((r) => req.on('end', r));
    const url = new URL(req.url ?? '/', 'http://sim');
    const query = Object.fromEntries(url.searchParams);
    const method = req.method ?? 'GET';
    this.requests.push({ method, path: url.pathname, query });
    if (this.offline) return this.reply(res, 503);
    if (!this.authorized(req)) return this.reply(res, 401);
    const p = url.pathname.replace(/^\/ari\//, '').split('/').map(decodeURIComponent);
    const [a, b, c, d] = p;
    if (method === 'GET' && a === 'asterisk' && b === 'info') return this.reply(res, 200, { system: { version: '20.0.0-sim' } });
    if (a === 'channels' && b === undefined && method === 'GET') return this.reply(res, 200, [...this.live.values()].map(shown));
    if (a === 'channels' && b && c === 'variable' && method === 'GET') {
      const ch = this.live.get(b);
      if (!ch) return this.reply(res, 404);
      if (query.variable !== 'CHANNEL(linkedid)') return this.reply(res, 404);
      return this.reply(res, 200, { value: ch.linkedid });
    }
    if (a === 'channels' && b && c === 'record' && method === 'POST') {
      // Only a channel in our app can be recorded (the snoop).
      if (!this.live.get(b)?.name.startsWith('Snoop/')) return this.reply(res, 409);
      if (!query.name) return this.reply(res, 400);
      this.recordings.set(query.name, { target: `channel:${b}`, paused: false });
      return this.reply(res, 201, { name: query.name, state: 'recording' });
    }
    if (a === 'channels' && b === undefined && method === 'POST') {
      const id = query.channelId ?? `${String(Date.now())}.${String(this.nextSeq())}`;
      if (query.app && query.appArgs?.startsWith('monitor-join,')) {
        // The supervisor's phone answers at once and enters the app.
        const ch: SimChannel = { id, name: `${query.endpoint ?? 'PJSIP/sup'}-${randomUUID().slice(0, 8)}`, state: 'Up', caller: { number: '' }, connected: { number: '' }, dialplan: { context: 'default', exten: 's' }, linkedid: id };
        this.live.set(id, ch);
        setTimeout(() => { this.send({ type: 'StasisStart', timestamp: ariTime(Date.now()), channel: shown(ch), args: query.appArgs?.split(',') ?? [] }); }, 10);
        return this.reply(res, 200, ch);
      }
      // Originate: the agent's leg rings first, then the outbound context dials the customer (`extension`).
      const call = new AriSimCall(this, id);
      this.calls.push(call);
      const agent = call.channel(`${query.endpoint ?? 'PJSIP/agent'}-${randomUUID().slice(0, 8)}`, query.callerId ?? '', query.extension ?? '', id);
      call.created(agent);
      const trunk = call.channel(`${this.trunkPrefix}-${String(this.nextSeq()).padStart(8, '0')}`, query.callerId ?? '', query.extension ?? '');
      call.created(trunk, 1);
      return this.reply(res, 200, agent);
    }
    if (a === 'channels' && b && c === undefined && method === 'DELETE') {
      const ch = this.live.get(b);
      if (!ch) return this.reply(res, 404);
      this.callOf(ch.linkedid)?.hangup(16, 0);
      return this.reply(res, 204);
    }
    if (a === 'channels' && b && c === 'snoop' && method === 'POST') {
      if (!this.live.has(b)) return this.reply(res, 404);
      const id = `snoop-${randomUUID()}`;
      const snoop: SimChannel = { id, name: `Snoop/${b}`, state: 'Up', caller: { number: '' }, connected: { number: '' }, dialplan: { context: 'default', exten: 's' }, linkedid: id };
      this.live.set(id, snoop);
      // The snoop channel enters the app with its arguments.
      if (query.app) setTimeout(() => { this.send({ type: 'StasisStart', timestamp: ariTime(Date.now()), channel: shown(snoop), args: query.appArgs?.split(',') ?? [] }); }, 10);
      return this.reply(res, 200, { id, name: `Snoop/${b}` });
    }
    if (a === 'bridges' && b === undefined && method === 'POST') {
      const id = `bridge-${randomUUID()}`;
      this.bridges.set(id, []);
      return this.reply(res, 200, { id, bridge_type: 'mixing' });
    }
    if (a === 'bridges' && b && c === 'addChannel' && method === 'POST') {
      const members = this.bridges.get(b);
      if (!members) return this.reply(res, 404);
      members.push(...(query.channel ?? '').split(',').filter(Boolean));
      return this.reply(res, 204);
    }
    if (a === 'bridges' && b && c === 'record' && method === 'POST') {
      // Asterisk records only bridges of a Stasis app; a dialplan bridge answers 409.
      if (!this.bridges.has(b)) return this.reply(res, 409);
      if (!query.name) return this.reply(res, 400);
      this.recordings.set(query.name, { target: `bridge:${b}`, paused: false });
      return this.reply(res, 201, { name: query.name, state: 'recording' });
    }
    if (a === 'recordings' && b === 'live' && c && d === 'pause') {
      const r = this.recordings.get(c);
      if (!r) return this.reply(res, 404);
      r.paused = method === 'POST';
      return this.reply(res, 204);
    }
    if (a === 'recordings' && b === 'stored' && c && d === 'file' && method === 'GET') {
      const audio = this.stored.get(c);
      if (!audio) return this.reply(res, 404);
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(audio);
      return true;
    }
    return this.reply(res, 404);
  }
}
