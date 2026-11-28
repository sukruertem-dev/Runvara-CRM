import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signBody } from './signature';

// The fake PBX (ADR-0015 §7): it plays call scenarios as signed webhook callbacks of the CCaaS contract and answers
// its commands (health, originate, hangup). Duplicates, out-of-order delivery and lost events can be injected. Used by
// the integration and E2E tests and for demos; it holds no state beyond what a test asks of it.

type Status = 'ringing' | 'in-progress' | 'on-hold' | 'resumed' | 'transferred' | 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';
export interface SimCallback {
  CallSid: string; EventId: string; CallStatus: Status; Direction: 'inbound' | 'outbound-api'; From: string; To: string; Timestamp: string;
  AgentExtension?: string; QueueRef?: string; Duration?: number; TransferTo?: string;
}
/** Delivers a signed body; answers the HTTP status. */
export type Post = (body: string, headers: Record<string, string>) => Promise<number>;

export class SimulatedCall {
  readonly sid = `CA${randomUUID().replace(/-/g, '')}`;
  private clock: number;
  readonly sent: SimCallback[] = [];
  /** Every callback made, sent or not (the provider's duration counts from the answer). */
  private readonly made: SimCallback[] = [];

  constructor(private readonly sim: Simulator, private readonly base: { direction: 'inbound' | 'outbound-api'; from: string; to: string; agent?: string; queue?: string }, start = Date.now()) {
    this.clock = start;
  }

  /** A callback `afterSec` after the previous one (not sent yet). */
  event(status: Status, afterSec = 1, extra: Partial<SimCallback> = {}): SimCallback {
    this.clock += afterSec * 1000;
    const answeredAt = this.made.find((e) => e.CallStatus === 'in-progress');
    const e: SimCallback = {
      CallSid: this.sid, EventId: `EV${randomUUID().replace(/-/g, '')}`, CallStatus: status, Direction: this.base.direction, From: this.base.from, To: this.base.to,
      Timestamp: new Date(this.clock).toISOString(),
      ...(this.base.agent ? { AgentExtension: this.base.agent } : {}), ...(this.base.queue ? { QueueRef: this.base.queue } : {}),
      ...(status === 'completed' && answeredAt ? { Duration: Math.round((this.clock - new Date(answeredAt.Timestamp).getTime()) / 1000) } : {}),
      ...extra,
    };
    this.made.push(e);
    return e;
  }

  async send(...events: SimCallback[]): Promise<number[]> {
    const out: number[] = [];
    for (const e of events) {
      this.sent.push(e);
      out.push(await this.sim.deliver(e));
    }
    return out;
  }

  ring(afterSec = 0) { return this.send(this.event('ringing', afterSec)); }
  answer(afterSec = 3) { return this.send(this.event('in-progress', afterSec)); }
  hold(afterSec = 10) { return this.send(this.event('on-hold', afterSec)); }
  resume(afterSec = 10) { return this.send(this.event('resumed', afterSec)); }
  end(afterSec = 30, status: Extract<Status, 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled'> = 'completed') { return this.send(this.event(status, afterSec)); }
}

export class Simulator {
  /** Commands the fake PBX received (originate, hangup, health), newest last. */
  readonly commands: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  private server: Server | null = null;

  constructor(private readonly opts: { secret: string; post: Post; credentials?: { accountId: string; apiToken: string } }) {}

  incoming(o: { from: string; did: string; agent?: string; queue?: string }, start?: number): SimulatedCall {
    return new SimulatedCall(this, { direction: 'inbound', from: o.from, to: o.did, ...(o.agent ? { agent: o.agent } : {}), ...(o.queue ? { queue: o.queue } : {}) }, start);
  }

  outgoing(o: { did: string; to: string; agent: string }, start?: number): SimulatedCall {
    return new SimulatedCall(this, { direction: 'outbound-api', from: o.did, to: o.to, agent: o.agent }, start);
  }

  /** Signs and posts one callback (or a raw body, e.g. with a forged tenant id). */
  async deliver(e: SimCallback | Record<string, unknown>, opts: { secret?: string; at?: number } = {}): Promise<number> {
    const body = JSON.stringify(e);
    return this.opts.post(body, { 'content-type': 'application/json', 'x-flexa-signature': signBody(opts.secret ?? this.opts.secret, body, opts.at) });
  }

  /** The command side on a local port: `GET /Health`, `POST /Calls` (answers a CallSid), `DELETE /Calls/{sid}`. */
  async listen(port = 0): Promise<string> {
    const creds = this.opts.credentials;
    this.server = createServer((req: IncomingMessage, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => { raw += c.toString(); });
      req.on('end', () => {
        const auth = req.headers.authorization ?? null;
        const body: unknown = raw ? JSON.parse(raw) : null;
        this.commands.push({ method: req.method ?? '', path: req.url ?? '', body, auth });
        const expected = creds ? `Basic ${Buffer.from(`${creds.accountId}:${creds.apiToken}`).toString('base64')}` : null;
        if (expected && auth !== expected) { res.writeHead(401).end(); return; }
        if (req.method === 'GET' && req.url?.endsWith('/Health')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
        if (req.method === 'POST' && req.url?.endsWith('/Calls')) { res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ CallSid: `CA${randomUUID().replace(/-/g, '')}` })); return; }
        if (req.method === 'DELETE' && req.url?.includes('/Calls/')) { res.writeHead(204).end(); return; }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(port, '127.0.0.1', resolve));
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}/`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => { if (this.server) this.server.close(() => { resolve(); }); else resolve(); });
    this.server = null;
  }
}
