import { Redis } from 'ioredis';

/** The request-path client (rate limits, throttles, idempotency, queue producers). During a Redis outage a command
 *  fails within `commandTimeoutMs` (one retry after a reconnect) instead of waiting for ever: requests that do not
 *  need Redis go on, the others answer 503 (P13c §17). */
export function createRedis(url: string, commandTimeoutMs: number): Redis {
  return new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: commandTimeoutMs });
}

/** A connection for BullMQ workers and subscriptions: blocking commands wait as long as they need and survive a
 *  Redis restart (BullMQ requires `maxRetriesPerRequest: null`). */
export function blockingConnection(redis: Redis): Redis {
  return redis.duplicate({ maxRetriesPerRequest: null, commandTimeout: undefined });
}
