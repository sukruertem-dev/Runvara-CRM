// The fake PBX as a service (P13d, docs/guides/demo.md): answers the commands of the CCaaS contract for the demo call
// centres and plays live calls against the running API's signed webhook. It plays a provider only when its address is
// DEMO_PBX_URL, which only the demo seed writes; a real PBX configuration is never touched.
import type { DbHandle } from '@flexa/db';
import { sql } from '@flexa/db';
import { Simulator, type SimulatedCall } from '@flexa/telephony';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { SYSTEM_SEGMENTS } from '../modules/telephony/calls.service';
import type { ProviderRow, TelephonyService } from '../modules/telephony/telephony.service';
import { DEMO_CALLERS, DEMO_EXTENSIONS, DEMO_PBX_URL } from './showcase';

const Originate = z.object({ From: z.string(), CallerId: z.string(), To: z.string() }).loose();
export const IncomingRequest = z.object({
  workspace: z.string().min(1).default('flexa-karma'),
  to: z.enum(['tuba', 'okan']).default('tuba'),
  from: z.enum(['known', 'unknown']).default('known'),
  /** Seconds until the agent "answers" and until the caller hangs up. */
  ringSeconds: z.number().min(0).max(60).default(6),
  talkSeconds: z.number().min(0).max(600).default(30),
}).strict();

export class DemoPbx {
  private readonly sims = new Map<string, Simulator>();
  private readonly hungUp = new Set<string>();
  private readonly playing = new Set<Promise<void>>();
  private server: Server | null = null;

  constructor(private readonly o: { db: DbHandle; telephony: TelephonyService; apiUrl: string; log?: (line: string) => void; /** Tests: no waiting. */ secondMs?: number }) {}

  /** The demo provider of a workspace (its account id is the workspace's slug). */
  private async provider(slug: string): Promise<{ row: ProviderRow; secret: string; did: string } | null> {
    const all = await this.o.db.withAnonymous(async (tx) => (await tx.execute<{ tenant_id: string; id: string }>(sql`SELECT tenant_id, id FROM app.telephony_active_providers()`)).rows);
    for (const p of all) {
      const found = await this.o.db.withTenant({ tenantId: p.tenant_id, userId: null, segments: SYSTEM_SEGMENTS }, async (tx) => {
        const row = await this.o.telephony.providerRow(tx, p.id);
        if (row.base_url !== DEMO_PBX_URL || row.account_id !== slug) return null;
        const [secret] = await this.o.telephony.secrets(tx, row);
        const [n] = (await tx.execute<{ e164: string }>(sql`SELECT e164 FROM telephony_numbers WHERE provider_id = ${p.id} ORDER BY created_at LIMIT 1`)).rows;
        return secret && n ? { row, secret, did: n.e164 } : null;
      });
      if (found) return found;
    }
    return null;
  }

  private sim(slug: string, p: { row: ProviderRow; secret: string }): Simulator {
    const known = this.sims.get(slug);
    if (known) return known;
    const s = new Simulator({
      secret: p.secret,
      post: async (body, headers) => (await fetch(new URL(`/v1/telephony/webhooks/${p.row.id}`, this.o.apiUrl), { method: 'POST', body, headers })).status,
    });
    this.sims.set(slug, s);
    return s;
  }

  private wait(seconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, seconds * (this.o.secondMs ?? 1000)));
  }

  /** Rings, is answered, ends; a hang-up command from Flexa ends it early. */
  private play(call: SimulatedCall, ring: number, talk: number): void {
    const run = (async () => {
      await call.ring();
      await this.wait(ring);
      if (!this.hungUp.has(call.sid)) {
        await call.answer(ring);
        let talked = 0;
        for (; talked < talk && !this.hungUp.has(call.sid); talked += 1) await this.wait(1);
        await call.end(talked); // what was really talked: an early hang-up must not add to the call reports
      } else await call.end(ring, 'canceled');
      this.hungUp.delete(call.sid);
    })().catch((e: unknown) => { this.o.log?.(`call ${call.sid}: ${(e as Error).message}`); });
    this.playing.add(run);
    void run.finally(() => this.playing.delete(run));
  }

  /** A live incoming call for an agent of a demo call centre; null when the workspace has none. */
  async incoming(input: z.input<typeof IncomingRequest> = {}): Promise<{ callSid: string; from: string; extension: string } | null> {
    const r = IncomingRequest.parse(input);
    const p = await this.provider(r.workspace);
    if (!p) return null;
    const from = r.from === 'known' ? DEMO_CALLERS[r.to] : DEMO_CALLERS.unknown;
    const extension = DEMO_EXTENSIONS[r.to];
    const call = this.sim(r.workspace, p).incoming({ from, did: p.did, agent: extension, queue: 'destek' });
    this.play(call, r.ringSeconds, r.talkSeconds);
    return { callSid: call.sid, from, extension };
  }

  async listen(port: number, host = '0.0.0.0'): Promise<number> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.answer(req.method ?? 'GET', new URL(req.url ?? '/', 'http://pbx'), req.headers.authorization ?? '', Buffer.concat(chunks).toString())
          .then(({ status, body }) => { res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? undefined : JSON.stringify(body)); })
          .catch((e: unknown) => { this.o.log?.((e as Error).message); res.writeHead(500).end(); });
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(port, host, resolve));
    return (this.server.address() as AddressInfo).port;
  }

  private async answer(method: string, url: URL, authorization: string, raw: string): Promise<{ status: number; body?: unknown }> {
    if (method === 'GET' && url.pathname === '/readyz') return { status: 200, body: { status: 'ok' } };
    if (method === 'POST' && url.pathname === '/demo/incoming') {
      const input = IncomingRequest.safeParse(raw ? JSON.parse(raw) : {});
      if (!input.success) return { status: 400, body: { error: z.prettifyError(input.error) } };
      const call = await this.incoming(input.data);
      return call ? { status: 201, body: call } : { status: 404, body: { error: `no demo call centre in "${input.data.workspace}" (run pnpm demo first)` } };
    }
    // Commands of the CCaaS contract: the account is the workspace's slug.
    const slug = Buffer.from(authorization.replace(/^Basic /, ''), 'base64').toString().split(':')[0] ?? '';
    const p = slug ? await this.provider(slug) : null;
    if (!p) return { status: 401 };
    const sim = this.sim(slug, p);
    if (method === 'GET' && url.pathname === '/Health') return { status: 200, body: { ok: true } };
    if (method === 'GET' && url.pathname === '/Calls') {
      const after = Date.parse(url.searchParams.get('StartTimeAfter') ?? '1970-01-01T00:00:00Z');
      const before = Date.parse(url.searchParams.get('StartTimeBefore') ?? '2999-01-01T00:00:00Z');
      const calls = sim.calls.flatMap((c) => c.cdr() ?? []).filter((c) => Date.parse(c.StartTime) >= after && Date.parse(c.StartTime) < before);
      return { status: 200, body: { calls } };
    }
    if (method === 'POST' && url.pathname === '/Calls') {
      const cmd = Originate.safeParse(raw ? JSON.parse(raw) : {});
      if (!cmd.success) return { status: 400 };
      const call = sim.outgoing({ did: cmd.data.CallerId || p.did, to: cmd.data.To, agent: cmd.data.From });
      this.play(call, 4, 20);
      return { status: 201, body: { CallSid: call.sid } };
    }
    const hangup = /^\/Calls\/([^/]+)$/.exec(url.pathname);
    if (method === 'DELETE' && hangup?.[1]) { this.hungUp.add(decodeURIComponent(hangup[1])); return { status: 204 }; }
    if (method === 'POST' && /^\/(Agents\/[^/]+\/Status|Calls\/[^/]+\/(Recording|Monitor))$/.test(url.pathname)) return { status: 200, body: { ok: true } };
    return { status: 404 };
  }

  /** Every call being played has ended. */
  async idle(): Promise<void> {
    while (this.playing.size) await Promise.all(this.playing);
  }

  async close(): Promise<void> {
    await this.idle();
    await new Promise<void>((resolve) => { if (this.server) this.server.close(() => { resolve(); }); else resolve(); });
    this.server = null;
  }
}
