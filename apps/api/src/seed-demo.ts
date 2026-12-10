// pnpm --filter @flexa/api seed:demo [-- --ai | --showcase]   (DATABASE_URL / REDIS_URL from .env)
//   --ai: the assistant demo (P12d)   --showcase: the three workspaces of src/seed/showcase.ts (P13d, `pnpm demo`)
// Seeds the demo workspace (src/seed/demo.ts); prints the sign-in addresses and a freshly generated password once.
import { apiEnvSchema, loadEnv } from '@flexa/config';
import { createDb } from '@flexa/db';
import { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';
import { createApp } from './app';
import { MemoryMailer } from './seed/client';
import { seedDemo } from './seed/demo';
import { seedShowcase } from './seed/showcase';

async function main(): Promise<void> {
  const env = loadEnv(apiEnvSchema);
  const db = createDb(env.DATABASE_URL, { applicationName: 'flexa-seed', max: 4 });
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const mailer = new MemoryMailer();
  const app = await createApp({ env: { ...env, AUTH_RATE_LIMIT_PER_MINUTE: 10_000 }, db, redis, mailer });
  const password = `Demo-${randomBytes(9).toString('base64url')}`;
  try {
    if (process.argv.includes('--showcase')) {
      const all = await seedShowcase(app, mailer, password);
      for (const w of all) {
        process.stdout.write(w.created ? `\n${w.name} (${w.slug})\n  ${w.modules}\n  ${w.emails.join('\n  ')}\n` : `\n${w.name} (${w.slug}) already exists; left as it is.\n`);
      }
      if (all.some((w) => w.created)) process.stdout.write(`\nPassword for every new demo user (shown once): ${password}\n`);
      return;
    }
    const r = await seedDemo(app, mailer, password, undefined, { ai: process.argv.includes('--ai') });
    process.stdout.write(r.created
      ? `Seeded workspace "${r.slug}".
Sign in as ${r.emails.join(', ')}
Password for all demo users: ${password}
${r.ai ? `AI demo:\n${r.ai.map((l) => `  ${l}`).join('\n')}\n` : ''}`
      : `Workspace "${r.slug}" already exists; nothing to do.
`);
  } finally {
    await app.close();
    await db.close();
    redis.disconnect();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
