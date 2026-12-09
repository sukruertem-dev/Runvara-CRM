// Must stay the first import: instrumentation has to patch modules before they are required.
import { telemetry } from './telemetry';
import { apiEnvSchema, loadEnv } from '@flexa/config';
import { createDb } from '@flexa/db';
import { createApp } from './app';
import { QueueMailer } from './infra/mailer';
import { createRedis } from './infra/redis';

async function main(): Promise<void> {
  const env = loadEnv(apiEnvSchema);
  const db = createDb(env.DATABASE_URL, { applicationName: 'flexa-api', max: 20 });
  // Reports never take the operational connections (ADR-0028 §4).
  const reportDb = createDb(env.REPORT_DATABASE_URL ?? env.DATABASE_URL, { applicationName: 'flexa-reports', max: env.REPORT_POOL_MAX });
  const redis = createRedis(env.REDIS_URL, env.REDIS_COMMAND_TIMEOUT_MS);
  const mailer = new QueueMailer(redis);
  const app = await createApp({ env, db, reportDb, redis, mailer });

  const shutdown = async (signal: string) => {
    app.getHttpAdapter().getInstance().log.info({ signal }, 'shutting down');
    await app.close();
    await mailer.close();
    await db.close();
    await reportDb.close();
    redis.disconnect();
    await telemetry?.shutdown();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
