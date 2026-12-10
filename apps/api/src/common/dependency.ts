import { DatabaseUnavailableError } from '@flexa/db';

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND']);
// SQLSTATE class 08 (connection exception) and the server going away (57P01 admin shutdown, 57P02 crash, 57P03 starting).
const SQLSTATE = /^(08...|57P0[123])$/;
const MESSAGES = [
  'Connection terminated',
  'timeout exceeded when trying to connect',
  'is not queryable',
  'Command timed out',
  'Connection is closed',
  'Reached the max retries per request limit',
  "Stream isn't writeable",
];

/** Is this the database or Redis being unreachable (an outage), as opposed to a bug or a rejected statement?
 *  Follows the `cause` chain, since query builders wrap driver errors. */
export function isDependencyDown(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof DatabaseUnavailableError) return true;
    const { code, name, message } = e as { code?: unknown; name?: unknown; message?: unknown };
    if (typeof code === 'string' && (NETWORK_CODES.has(code) || SQLSTATE.test(code))) return true;
    if (name === 'MaxRetriesPerRequestError') return true;
    if (typeof message === 'string' && MESSAGES.some((m) => message.includes(m))) return true;
  }
  return false;
}

/** For limits that protect capacity, not security (request rates): during an outage the request goes on. */
export async function openOnOutage<T>(work: Promise<T>, fallback: T): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (isDependencyDown(e)) return fallback;
    throw e;
  }
}
