// What the demo seeds share: an API session in-process (validation, authorization and RLS as in real traffic) and the
// links of the mails the API would have sent.
import type { MailJob } from '@flexa/contracts';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Mailer } from '../infra/tokens';

export type Json = Record<string, unknown>;
export type Call = (method: 'GET' | 'POST' | 'PUT', url: string, body?: Json, extra?: Record<string, string>) => Promise<Json>;

/** Keeps mails in memory: the seed reads verification and invitation links from it instead of sending them. */
export class MemoryMailer implements Mailer {
  readonly jobs: MailJob[] = [];
  send(job: MailJob): Promise<void> {
    this.jobs.push(job);
    return Promise.resolve();
  }
}

export interface Mailbox {
  readonly jobs: readonly MailJob[];
}

export function tokenOf(mailbox: Mailbox, template: MailJob['template'], to: string): string {
  const job = [...mailbox.jobs].reverse().find((j) => j.template === template && j.to === to);
  const url = job && 'url' in job.vars ? job.vars.url : '';
  const token = url ? new URL(url).searchParams.get('token') : null;
  if (!token) throw new Error(`no ${template} mail for ${to}`);
  return token;
}

/** A signed-in (after its login call) API client; an error answer throws with its body. */
export function apiSession(app: NestFastifyApplication): Call {
  const fastify = app.getHttpAdapter().getInstance();
  let token: string | null = null;
  return async (method, url, body, extra = {}) => {
    const r = await fastify.inject({ method, url, headers: { ...extra, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { payload: body } : {}) });
    const parsed = r.body ? (JSON.parse(r.body) as Json) : {};
    if (typeof parsed.accessToken === 'string') token = parsed.accessToken;
    if (r.statusCode >= 400) throw new Error(`${method} ${url} → ${r.statusCode} ${r.body}`);
    return parsed;
  };
}

/** Signs a workspace up and logs its Admin in; null when the slug or the address is already there (idempotent seeds). */
export async function openWorkspace(app: NestFastifyApplication, mailer: Mailbox, w: { email: string; password: string; displayName: string; tenantName: string; slug: string }): Promise<Call | null> {
  const admin = apiSession(app);
  const before = mailer.jobs.length;
  try {
    await admin('POST', '/v1/auth/signup', { email: w.email, password: w.password, displayName: w.displayName, tenantName: w.tenantName, tenantSlug: w.slug, locale: 'tr-TR' });
  } catch (e) {
    if (e instanceof Error && e.message.includes('SLUG_TAKEN')) return null;
    throw e;
  }
  // A repeated sign-up of a known address answers 202 without a verification mail.
  if (!mailer.jobs.slice(before).some((j) => j.template === 'verify_email' && j.to === w.email)) return null;
  await admin('POST', '/v1/auth/email/verify', { token: tokenOf(mailer, 'verify_email', w.email) });
  await admin('POST', '/v1/auth/login', { email: w.email, password: w.password });
  return admin;
}

/** Invites a member, accepts for them and logs them in. */
export async function joinWorkspace(app: NestFastifyApplication, mailer: Mailbox, admin: Call, m: { email: string; password: string; displayName: string; role: string }): Promise<{ id: string; call: Call }> {
  await admin('POST', '/v1/invitations', { email: m.email, roleKey: m.role });
  const call = apiSession(app);
  await call('POST', '/v1/invitations/accept', { token: tokenOf(mailer, 'invitation', m.email), password: m.password, displayName: m.displayName });
  const login = await call('POST', '/v1/auth/login', { email: m.email, password: m.password });
  return { id: (login.user as { id: string }).id, call };
}
