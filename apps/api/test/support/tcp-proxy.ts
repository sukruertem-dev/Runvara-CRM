import net from 'node:net';

/** A TCP proxy in front of one dependency (PostgreSQL, Redis) for outage tests: `down('reset')` drops every connection
 *  and refuses new ones, `down('blackhole')` keeps accepting but never answers (a hung network), `up()` restores. */
export class TcpProxy {
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private mode: 'up' | 'reset' | 'blackhole' = 'up';
  port = 0;

  constructor(private readonly targetHost: string, private readonly targetPort: number) {
    this.server = net.createServer((client) => {
      this.sockets.add(client);
      client.on('close', () => this.sockets.delete(client));
      client.on('error', () => undefined);
      if (this.mode === 'reset') {
        client.resetAndDestroy();
        return;
      }
      if (this.mode === 'blackhole') {
        client.pause();
        return;
      }
      const upstream = net.connect(this.targetPort, this.targetHost);
      this.sockets.add(upstream);
      upstream.on('close', () => { this.sockets.delete(upstream); client.destroy(); });
      upstream.on('error', () => client.destroy());
      client.on('close', () => upstream.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }

  /** The URL of the dependency through this proxy. */
  url(original: string): string {
    const u = new URL(original);
    u.hostname = '127.0.0.1';
    u.port = String(this.port);
    return u.toString();
  }

  down(mode: 'reset' | 'blackhole'): void {
    this.mode = mode;
    for (const s of this.sockets) {
      if (mode === 'reset') s.resetAndDestroy();
      else s.pause();
    }
  }

  /** Restores the dependency; connections held by a blackhole end, as a hung network's do when it comes back. */
  up(): void {
    const held = this.mode === 'blackhole';
    this.mode = 'up';
    if (held) for (const s of this.sockets) s.destroy();
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => { resolve(); }));
  }
}
