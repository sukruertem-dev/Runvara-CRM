// The fake PBX of the demo workspaces (P13d; the `demo` profile of docker-compose.yml, `pnpm demo`).
//   node dist/demo-pbx.js                                     the service, port 4700
//   node dist/demo-pbx.js call [--to tuba|okan] [--unknown]   a live incoming call (`pnpm demo:call`)
//        [--workspace flexa-karma] [--ring 6] [--talk 30]
import { apiEnvSchema, loadEnv } from '@flexa/config';
import { createDb } from '@flexa/db';
import { createApp } from './app';
import { createRedis } from './infra/redis';
import { TelephonyService } from './modules/telephony/telephony.service';
import { MemoryMailer } from './seed/client';
import { DemoPbx } from './seed/demo-pbx';

const PORT = 4700;

async function call(args: string[]): Promise<void> {
  const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const [to, workspace, ring, talk] = [value('--to'), value('--workspace'), value('--ring'), value('--talk')];
  const body = {
    ...(to ? { to } : {}), ...(workspace ? { workspace } : {}), ...(args.includes('--unknown') ? { from: 'unknown' } : {}),
    ...(ring ? { ringSeconds: Number(ring) } : {}), ...(talk ? { talkSeconds: Number(talk) } : {}),
  };
  const r = await fetch(`http://127.0.0.1:${String(PORT)}/demo/incoming`, { method: 'POST', body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  const c = JSON.parse(text) as { from: string; extension: string };
  process.stdout.write(`Ringing: ${c.from} → extension ${c.extension} (${to ?? 'tuba'}). The call plays in the background.\n`);
}

async function serve(): Promise<void> {
  const env = loadEnv(apiEnvSchema);
  const db = createDb(env.DATABASE_URL, { applicationName: 'flexa-demo-pbx', max: 2 });
  const redis = createRedis(env.REDIS_URL, env.REDIS_COMMAND_TIMEOUT_MS);
  const app = await createApp({ env: { ...env, EVENT_CONSUMERS: false, TELEPHONY_GATEWAY: false }, db, redis, mailer: new MemoryMailer() });
  const pbx = new DemoPbx({ db, telephony: app.get(TelephonyService), apiUrl: process.env.DEMO_API_URL ?? 'http://api:4000', log: (l) => { process.stderr.write(`${l}\n`); } });
  await pbx.listen(PORT);
  process.stdout.write(`demo PBX on ${String(PORT)}\n`);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { process.exit(0); });
}

const [command, ...args] = process.argv.slice(2);
(command === 'call' ? call(args) : serve()).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
