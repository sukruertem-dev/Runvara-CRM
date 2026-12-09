import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATASERVICE_ENDPOINTS, DsDialerExport, DsEventsResponse, DsImportView, DsLookupResponse, DsRoutingResponse, type z } from '@flexa/contracts';
import { createRelay, toEnvelope, type OutboxRow, type Relay } from '@flexa/db';
import { superQuery } from '@flexa/db/testing';
import { signBody, TELEPHONY_SCHEMA } from '@flexa/telephony';
import { AutomationQueues } from '../src/modules/automation/queues';
import { DsAccessLog, DsClientResolver } from '../src/modules/dataservice/ds-auth';
import { DsIngestService } from '../src/modules/dataservice/ingest.service';
import { DsLookupService } from '../src/modules/dataservice/lookup.service';
import { Client, PASSWORD, signupAndLogin, startHarness, uniq, type Harness, type Res } from './harness';

// P10c (docs/p10-plan.md §17–21): the Data Service. Clients and their keys (DS-03), the field policy and SCN-20
// (DS-04), lookup and routing under the client's segments with the cache (DS-01/02/07), signed events and CDR imports
// (DS-05), dialer list export with consent and do-not-call (DS-06, AC-G7-5), rate limit and the access log (DS-08),
// and the contract: every answer matches the published schema and every route is documented (DS-09).

const BUDGET_MS = 600;
const SLOW_MS = BUDGET_MS + 300;
let h: Harness;
let relay: Relay;
beforeAll(async () => {
  // The 120 ms production budget is widened here: a full parallel run would otherwise time out ordinary lookups.
  // The timeout tests below slow the lookup well past this budget.
  h = await startHarness({ DATASERVICE_LOOKUP_TIMEOUT_MS: String(BUDGET_MS) });
  relay = createRelay(process.env.TEST_RELAY_DATABASE_URL!);
});
afterAll(async () => {
  await relay.close();
  await h.close();
});

type Json = Record<string, unknown>;
const sql = (text: string, values: unknown[] = []) => superQuery<Json>(process.env.TEST_SUPER_DATABASE_URL!, text, values);
const ok = (r: Res, status = 200): Json => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const code = (r: Res): unknown => r.body.code;
const DS = '/dataservice/v1';
let seq = 0;
/** A fresh mobile number for each test (numbers are matched across the whole test database). */
const mobile = () => `+90532${String(1_000_000 + (process.pid % 900) * 1000 + (seq += 1)).padStart(7, '0')}`;
const did = () => `+90212${String(2_000_000 + (process.pid % 900) * 1000 + (seq += 1)).padStart(7, '0')}`;

/** Relays and dispatches pending events (cache generation, policy reload). */
async function drain(): Promise<void> {
  const queues = h.app.get(AutomationQueues);
  for (let i = 0; i < 50; i++) {
    const n = await relay.relayOnce(async (rows: OutboxRow[]) => {
      for (const r of rows) await queues.dispatch(toEnvelope(r)).catch(() => undefined);
    });
    if (n === 0) return;
  }
}

async function member(admin: Client, role: string) {
  const email = `${uniq(role)}@firma.test`;
  ok(await admin.post('/v1/invitations', { email, roleKey: role }), 201);
  const c = new Client(h.app);
  ok(await c.post('/v1/invitations/accept', { token: h.mailer.tokenFrom('invitation', email), password: PASSWORD, displayName: email.split('@')[0] }));
  const userId = (ok(await c.post('/v1/auth/login', { email, password: PASSWORD })).user as { id: string }).id;
  return { c, userId };
}

async function setup() {
  const admin = await signupAndLogin(h);
  for (const m of ['crm', 'call_center', 'data_service', 'sales_b2c', 'dialer']) ok(await admin.c.post(`/v1/modules/${m}/enable`));
  const agent = await member(admin.c, 'call_agent');
  const created = ok(await admin.c.post('/v1/telephony/providers', { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: uniq('tok') }), 201);
  const providerId = String((created.provider as Json).id);
  const line = did();
  ok(await admin.c.post('/v1/telephony/numbers', { providerId, number: line, label: 'Ana hat' }), 201);
  ok(await admin.c.req('PUT', '/v1/telephony/extensions', { providerId, extension: '101', userId: agent.userId }));
  return { ...admin, agent, providerId, secret: String(created.webhookSecret), line };
}
type W = Awaited<ReturnType<typeof setup>>;
const client = async (w: W, body: Json) => {
  const r = ok(await w.c.post('/v1/dataservice-clients', { name: uniq('pbx'), ...body }), 201);
  return { id: String((r.client as Json).id), key: String(r.key), view: r.client as Json };
};
const as = (key: string) => ({ authorization: `Bearer ${key}` });
const get = (key: string, path: string, headers: Record<string, string> = {}) => new Client(h.app).req('GET', path, undefined, { ...as(key), ...headers });
const logRows = async (w: W) => {
  await h.app.get(DsAccessLog).flush();
  return ok(await w.c.get('/v1/dataservice-clients/access-log')).data as Json[];
};
const setConfig = async (w: W, key: string, value: Json) => {
  const cur = ok(await w.c.get(`/v1/config/${key}?scope=tenant`));
  ok(await w.c.req('PUT', `/v1/config/${key}?scope=tenant`, { value }, { 'if-match': String((cur.version as number | undefined) ?? 0) }));
};
const parse = <T extends z.ZodType>(schema: T, body: unknown) => {
  const r = schema.safeParse(body);
  expect(r.success, r.success ? '' : JSON.stringify(r.error.issues)).toBe(true);
  return body as z.infer<T>;
};

describe('lookup and routing (DS-01/02/04/07, SCN-20)', () => {
  it('answers the minimum fields under the client segments; fields outside the policy are left out and logged', async () => {
    const w = await setup();
    const phone = mobile();
    const contact = ok(await w.c.post('/v1/contacts', { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], ownerUserId: w.agent.userId, contactPoints: [{ kind: 'phone', value: phone }] }), 201);
    ok(await w.c.post('/v1/tasks', { title: 'İade talebi', priority: 3, related: { type: 'contact', id: contact.id } }), 201);
    const c = await client(w, { scopes: ['lookup', 'routing'], segments: ['b2b'] });
    expect(c.view.effectiveFields).toEqual(['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount']);
    expect(c.key).toMatch(/^fxds_[a-z0-9]{8}_/);

    // National format is read in the workspace's country.
    const national = `0${phone.slice(3)}`;
    const r = parse(DsLookupResponse, ok(await get(c.key, `${DS}/lookup?phone=${encodeURIComponent(national)}`)));
    expect(r).toMatchObject({ phone, known: true, ambiguous: false, deniedFields: [] });
    expect(r.match).toEqual({ displayName: 'Deniz Kara', segment: 'b2b', priority: 'high', ownerExtension: '101', openCaseCount: 1 });

    // SCN-20: a field outside the workspace policy does not come back, and the request is logged (and an event).
    const denied = parse(DsLookupResponse, ok(await get(c.key, `${DS}/lookup?phone=${encodeURIComponent(phone)}&fields=${encodeURIComponent('displayName,accountName,e"mail')}`)));
    expect(denied.match).toEqual({ displayName: 'Deniz Kara' });
    expect(denied.deniedFields).toEqual(['accountName', 'e"mail']);
    const log = await logRows(w);
    // Written after the answers (in any order): the first lookup built the cache, the second used it.
    expect(log).toHaveLength(2);
    expect(log).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientId: c.id, endpoint: 'lookup', outcome: 'field_denied', status: 200, cached: true, fieldsReturned: ['displayName'], fieldsDenied: ['accountName', 'e"mail'] }),
      expect.objectContaining({ outcome: 'hit', cached: false, fieldsReturned: ['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount'] }),
    ]));
    expect((await sql(`SELECT payload FROM outbox_events WHERE tenant_id = $1 AND type = 'dataservice.lookup.field_denied'`, [w.tenantId]))[0]?.payload).toEqual({ fields: ['accountName', 'e"mail'] });

    // A client cannot take a field the policy does not allow; widening the policy lets it.
    expect(code(await w.c.post('/v1/dataservice-clients', { name: uniq('x'), scopes: ['lookup'], segments: ['b2b'], fields: ['displayName', 'accountName'] }))).toBe('VALIDATION_FAILED');
    await setConfig(w, 'data_service.field_policy', { allowed: ['displayName', 'segment', 'priority', 'ownerExtension', 'openCaseCount', 'recordId', 'openCaseSummary', 'ownerName'] });
    await drain();
    ok(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { fields: ['displayName', 'recordId', 'openCaseSummary', 'ownerName'] }));
    const wide = parse(DsLookupResponse, ok(await get(c.key, `${DS}/lookup?phone=${encodeURIComponent(phone)}`)));
    expect(wide.match).toEqual({ displayName: 'Deniz Kara', recordId: contact.id, openCaseSummary: ['İade talebi'], ownerName: expect.any(String) });

    // Routing (DS-07): what the PBX routes by, within the same policy.
    const routing = parse(DsRoutingResponse, ok(await get(c.key, `${DS}/routing?phone=${encodeURIComponent(phone)}`)));
    expect(routing).toEqual({ phone, known: true });
    ok(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { fields: ['displayName', 'ownerExtension', 'priority', 'segment'] }));
    expect(ok(await get(c.key, `${DS}/routing?phone=${encodeURIComponent(phone)}`))).toEqual({ phone, known: true, ownerExtension: '101', priority: 'high', segment: 'b2b' });

    // The cache is rebuilt when the record changes (contact.updated → new generation).
    ok(await w.c.req('PATCH', `/v1/contacts/${String(contact.id)}`, { firstName: 'Defne' }, { 'if-match': String(contact.version) }));
    await drain();
    expect((ok(await get(c.key, `${DS}/lookup?phone=${encodeURIComponent(phone)}`)).match as Json).displayName).toBe('Defne Kara');
  });

  it('sees only its own tenant and segments; unknown, invalid and timed-out lookups', async () => {
    const [a, b] = [await setup(), await setup()];
    const phone = mobile();
    ok(await a.c.post('/v1/contacts', { firstName: 'Mert', lastName: 'B2C', segments: ['b2c'], contactPoints: [{ kind: 'phone', value: phone }] }), 201);
    ok(await b.c.post('/v1/contacts', { firstName: 'Başka', lastName: 'Firma', segments: ['b2b'], contactPoints: [{ kind: 'phone', value: phone }] }), 201);
    const b2bOnly = await client(a, { scopes: ['lookup'], segments: ['b2b'] });
    const b2c = await client(a, { scopes: ['lookup'], segments: ['b2c'] });
    // The B2C customer does not exist for a B2B client, nor tenant B's record for tenant A's client.
    expect(ok(await get(b2bOnly.key, `${DS}/lookup?phone=${encodeURIComponent(phone)}`))).toMatchObject({ known: false, match: null });
    expect(ok(await get(b2c.key, `${DS}/lookup?phone=${encodeURIComponent(phone)}`))).toMatchObject({ known: true, match: { displayName: 'Mert B2C', segment: 'b2c', priority: 'normal' } });
    expect(code(await get(b2c.key, `${DS}/lookup?phone=12`))).toBe('VALIDATION_FAILED');
    expect(code(await get(b2c.key, `${DS}/lookup?phone=abcdefgh`))).toBe('PHONE_INVALID');
    // Scope: a lookup client may not route or export.
    expect(code(await get(b2c.key, `${DS}/routing?phone=${encodeURIComponent(phone)}`))).toBe('DS_SCOPE');

    // Past the budget the PBX is told to go on (504, Retry-After: 0).
    // A slow database, as seen by the lookup (its private query step is replaced for the duration).
    const lookup: { compute: (...a: unknown[]) => Promise<unknown> } = h.app.get<DsLookupService, { compute: (...a: unknown[]) => Promise<unknown> }>(DsLookupService);
    const real = lookup.compute.bind(lookup);
    lookup.compute = async (...args: unknown[]) => { await new Promise((r) => setTimeout(r, SLOW_MS)); return real(...args); };
    try {
      const slow = await get(b2c.key, `${DS}/lookup?phone=${encodeURIComponent(mobile())}`);
      expect(slow.status).toBe(504);
      expect(slow.body.code).toBe('LOOKUP_TIMEOUT');
      expect(slow.headers['retry-after']).toBe('0');
    } finally {
      lookup.compute = real;
    }
    // Loading the workspace's metadata counts too: a slow load is still answered within the budget.
    const svc = h.app.get(DsLookupService);
    svc.forgetTenant(a.tenantId);
    const meta = svc.tenantMeta.bind(svc);
    svc.tenantMeta = async (id: string) => { await new Promise((r) => setTimeout(r, SLOW_MS)); return meta(id); };
    try {
      const t0 = performance.now();
      const slowMeta = await get(b2c.key, `${DS}/lookup?phone=${encodeURIComponent(phone)}`);
      expect(slowMeta.status).toBe(504);
      expect(performance.now() - t0).toBeLessThan(SLOW_MS - 10);
    } finally {
      svc.tenantMeta = meta;
    }
    expect((await logRows(a)).find((r) => r.outcome === 'timeout')).toMatchObject({ status: 504, clientId: b2c.id });
  });
});

describe('clients: keys, addresses, certificates, rate, module (DS-03/08)', () => {
  it('a revoked or rotated key stops, addresses and the pinned certificate are enforced, the rate is per client', async () => {
    const w = await setup();
    const c = await client(w, { scopes: ['lookup'], segments: ['b2b'], ipAllowlist: ['10.1.0.0/16'], rateLimitPerMinute: 3 });
    const phone = encodeURIComponent(mobile());
    expect(code(await get('fxds_nope', `${DS}/lookup?phone=${phone}`))).toBe('UNAUTHENTICATED');
    expect(code(await new Client(h.app).req('GET', `${DS}/lookup?phone=${phone}`))).toBe('UNAUTHENTICATED');
    // A person's access token is not a client key.
    expect(code(await w.c.get(`${DS}/lookup?phone=${phone}`))).toBe('UNAUTHENTICATED');
    expect(code(await get(c.key, `${DS}/lookup?phone=${phone}`))).toBe('FORBIDDEN');
    ok(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { ipAllowlist: [] }));
    for (let i = 0; i < 3; i++) ok(await get(c.key, `${DS}/lookup?phone=${phone}`));
    const limited = await get(c.key, `${DS}/lookup?phone=${phone}`);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    ok(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { rateLimitPerMinute: 1000 }));
    await h.redis.del(`rl:ds:${c.id}:${String(Math.floor(Date.now() / 60_000))}`);

    // mTLS: a pinned client must show its certificate (here through the proxy header of the test env: none set).
    const fp = 'ab'.repeat(32);
    ok(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { certSha256: fp.toUpperCase() }));
    expect(code(await get(c.key, `${DS}/lookup?phone=${phone}`))).toBe('CLIENT_CERT_REQUIRED');
    ok(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { certSha256: null }));

    const rotated = ok(await w.c.post(`/v1/dataservice-clients/${c.id}/rotate-key`));
    expect(code(await get(c.key, `${DS}/lookup?phone=${phone}`))).toBe('UNAUTHENTICATED');
    const key2 = String(rotated.key);
    ok(await get(key2, `${DS}/lookup?phone=${phone}`));
    expect(ok(await w.c.post(`/v1/dataservice-clients/${c.id}/revoke`)).revokedAt).toEqual(expect.any(String));
    expect(code(await get(key2, `${DS}/lookup?phone=${phone}`))).toBe('UNAUTHENTICATED');
    expect(code(await w.c.req('PATCH', `/v1/dataservice-clients/${c.id}`, { name: 'x' }))).toBe('CONFLICT');

    // Refusals of a known client are on its log; the audit trail has the key's life.
    const log = await logRows(w);
    // Unknown keys have no tenant to log into; the known client's refusals: address, rate, certificate.
    expect(log.filter((r) => r.outcome === 'rejected').map((r) => r.status).sort()).toEqual([401, 403, 429]);
    const actions = (await sql(`SELECT action FROM audit_log WHERE tenant_id = $1 AND target_id = $2 ORDER BY at`, [w.tenantId, c.id])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['dataservice.client_created', 'dataservice.client_updated', 'dataservice.key_rotated', 'dataservice.client_revoked']));

    // Usage per client.
    const usage = (ok(await w.c.get('/v1/dataservice-clients/usage')).data as Json[]).find((u) => u.clientId === c.id);
    expect(usage).toMatchObject({ requests24h: expect.any(Number), hits24h: 0, misses24h: 4 });
  });

  it('only the Admin manages clients; a closed module makes the service not exist; a segment the workspace does not sell is refused', async () => {
    const w = await setup();
    expect(code(await w.agent.c.get('/v1/dataservice-clients'))).toBe('FORBIDDEN');
    expect(code(await w.agent.c.post('/v1/dataservice-clients', { name: 'x', scopes: ['lookup'], segments: ['b2b'] }))).toBe('FORBIDDEN');
    expect(code(await w.c.post('/v1/dataservice-clients', { name: 'x', scopes: ['ingest'], segments: ['b2b'] }))).toBe('VALIDATION_FAILED');
    const c = await client(w, { scopes: ['lookup'], segments: ['b2b', 'b2c'] });
    ok(await w.c.post('/v1/modules/data_service/disable'));
    expect(code(await w.c.get('/v1/dataservice-clients'))).toBe('MODULE_DISABLED');
    // A key's resolution is kept 30 s in a process; once it is read again the service does not exist (404).
    h.app.get(DsClientResolver).forget();
    expect(code(await get(c.key, `${DS}/lookup?phone=${encodeURIComponent(mobile())}`))).toBe('MODULE_DISABLED');
  });
});

describe('ingestion (DS-05)', () => {
  it('signed normalized events go down the webhook path, once; a CDR file (NDJSON, CSV) is reconciled, once', async () => {
    const w = await setup();
    const c = await client(w, { scopes: ['ingest'], segments: ['b2b'], providerId: w.providerId });
    const caller = mobile();
    const at = (s: number) => new Date(Date.now() - 600_000 + s * 1000).toISOString();
    const ev = (type: string, s: number, extra: Json = {}) => ({
      schema: TELEPHONY_SCHEMA, providerEventId: `ds-${type}-${caller}`, providerCallId: `DS-${caller}`, type, occurredAt: at(s), direction: 'in', from: caller, to: w.line,
      agentExtension: '101', queueRef: null, cause: type === 'call.ended' ? 'completed' : null, durationSec: null, transferTo: null, tenantId: '00000000-0000-0000-0000-000000000000', ...extra,
    });
    const body = JSON.stringify({ events: [ev('call.ringing', 0), ev('call.answered', 5), ev('call.ended', 65)] });
    const post = (b: string, sig: string) => new Client(h.app).req('POST', `${DS}/events`, b, { ...as(c.key), 'content-type': 'application/json', 'x-flexa-signature': sig });
    expect(code(await post(body, signBody('wrong-secret', body)))).toBe('SIGNATURE_INVALID');
    expect(parse(DsEventsResponse, ok(await post(body, signBody(w.secret, body)), 202))).toEqual({ accepted: 3, duplicates: 0, unrouted: 0 });
    expect(ok(await post(body, signBody(w.secret, body)), 202)).toEqual({ accepted: 0, duplicates: 3, unrouted: 0 });
    const [call] = await sql(`SELECT status, talk_sec FROM calls WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, `DS-${caller}`]);
    expect(call).toMatchObject({ status: 'ended', talk_sec: 60 });
    // A DID of no one: not routed, and nothing about it is stored for the tenant.
    const stray = JSON.stringify({ events: [ev('call.ringing', 0, { providerEventId: `stray-${caller}`, providerCallId: `S-${caller}`, to: '+902129999999' })] });
    expect(ok(await post(stray, signBody(w.secret, stray)), 202)).toEqual({ accepted: 0, duplicates: 0, unrouted: 1 });

    // CDR: NDJSON with a bad line; then the same calls as CSV add nothing.
    const other = mobile();
    const ndjson = [
      JSON.stringify({ callId: `CDR-${other}`, direction: 'in', from: other, to: w.line, startedAt: at(100), answeredAt: at(104), endedAt: at(160), durationSec: 56, agentExtension: '101' }),
      'not json',
      JSON.stringify({ callId: `CDR-${caller}`, direction: 'in', from: caller, to: w.line, startedAt: at(0), answeredAt: at(5), endedAt: at(65), durationSec: 60 }),
    ].join('\n');
    const imp = async (text: string, type: string) => parse(DsImportView, ok(await new Client(h.app).req('POST', `${DS}/cdr-imports`, text, { ...as(c.key), 'content-type': type }), 202));
    const first = await imp(ndjson, 'application/x-ndjson');
    const ingest = h.app.get(DsIngestService);
    await ingest.sweep();
    const status = async (id: string) => {
      for (let i = 0; i < 50; i++) {
        const v = ok(await get(c.key, `${DS}/imports/${id}`));
        if (v.status === 'done' || v.status === 'failed') return v;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('import did not finish');
    };
    expect(await status(first.id)).toMatchObject({ status: 'done', applied: 2, skipped: 1, errors: [{ line: 2, message: 'not JSON' }] });
    const [made] = await sql(`SELECT status, source, talk_sec FROM calls WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, `CDR-${other}`]);
    expect(made).toMatchObject({ status: 'ended', source: 'reconciliation', talk_sec: 56 });
    const csv = `callId,direction,from,to,startedAt,answeredAt,endedAt,durationSec,agentExtension\r\nCDR-${other},in,${other},${w.line},${at(100)},${at(104)},${at(160)},56,101\r\n`;
    const again = await imp(csv, 'text/csv');
    expect(await status(again.id)).toMatchObject({ status: 'done', applied: 1, skipped: 0 });
    expect((await sql(`SELECT count(*)::int AS n FROM calls WHERE tenant_id = $1 AND provider_call_id = $2`, [w.tenantId, `CDR-${other}`]))[0]?.n).toBe(1);
    expect((await sql(`SELECT trigger FROM telephony_reconciliations WHERE tenant_id = $1 ORDER BY ran_at`, [w.tenantId])).map((r) => r.trigger)).toEqual(['import', 'import']);
    // A file with a content type that is not a CDR format is refused.
    expect(code(await new Client(h.app).req('POST', `${DS}/cdr-imports`, 'x', { ...as(c.key), 'content-type': 'text/plain' }))).toBe('VALIDATION_FAILED');
    // A run whose process died (still `running`, its lease not renewed) is taken again by the sweep and finishes.
    const stuck = await imp(csv, 'text/csv');
    await status(stuck.id);
    await sql(`UPDATE data_service_imports SET status = 'running', finished_at = NULL, started_at = now() - interval '11 minutes' WHERE id = $1`, [stuck.id]);
    await ingest.sweep();
    expect(await status(stuck.id)).toMatchObject({ status: 'done', applied: 1 });
    expect((await sql(`SELECT attempts FROM data_service_imports WHERE id = $1`, [stuck.id]))[0]?.attempts).toBe(2);
    // Another client of the tenant does not see this client's import.
    const other2 = await client(w, { scopes: ['ingest'], segments: ['b2b'], providerId: w.providerId });
    expect(code(await get(other2.key, `${DS}/imports/${first.id}`))).toBe('NOT_FOUND');
  });
});

describe('dialer lists and export (DS-06, AC-G7-5)', () => {
  it('exports only callable customers (phone, not on the DNC list, phone consent), with the calling hours', async () => {
    const w = await setup();
    const [ok1, dnc, noConsent] = [mobile(), mobile(), mobile()];
    const mk = async (first: string, phone: string | null, tags: string[]) => {
      const r = ok(await w.c.post('/v1/contacts', { firstName: first, lastName: 'Müşteri', segments: ['b2c'], contactPoints: phone ? [{ kind: 'phone', value: phone }] : [] }), 201);
      if (tags.length) ok(await w.c.req('PUT', `/v1/sales/b2c/customers/${String(r.id)}/profile`, { preferredChannel: null, language: null, tags }, { 'if-match': '"0"' }));
      return String(r.id);
    };
    const a = await mk('Ayla', ok1, ['vip']);
    const b = await mk('Bora', dnc, ['vip']);
    const cc = await mk('Cem', noConsent, ['vip']);
    await mk('Dila', null, ['vip']);
    await mk('Ege', mobile(), ['other']);
    // Cem has no phone consent; Bora has, but his number is on the do-not-call list.
    for (const id of [a, b]) ok(await w.c.post(`/v1/sales/b2c/customers/${id}/consents`, { channel: 'phone', status: 'granted', source: 'web_form', evidence: 'Form' }));
    expect(cc).toEqual(expect.any(String));
    ok(await w.c.post('/v1/telephony/dnc', { number: dnc, reason: 'İstemiyor' }), 201);

    expect(code(await w.agent.c.get('/v1/dialer/lists'))).toBe('FORBIDDEN');
    const list = ok(await w.c.post('/v1/dialer/lists', { name: 'VIP arama', segment: 'b2c', tags: ['vip'] }), 201);
    expect(code(await w.c.post('/v1/dialer/lists', { name: 'B2B', segment: 'b2b', tags: ['vip'] }))).toBe('VALIDATION_FAILED');
    expect(ok(await w.c.get(`/v1/dialer/lists/${String(list.id)}/preview`))).toMatchObject({ callable: 1, excluded: { noPhone: 1, dnc: 1, noConsent: 1 }, sample: [{ contactId: a, name: 'Ayla Müşteri', phone: `•••${ok1.slice(-4)}` }] });

    const c = await client(w, { scopes: ['dialer_export'], segments: ['b2c'] });
    const json = parse(DsDialerExport, ok(await get(c.key, `${DS}/dialer-lists/${String(list.id)}/export?format=json`)));
    expect(json.rows).toEqual([{ phone: ok1, displayName: 'Ayla Müşteri', segment: 'b2c', priority: 'normal', ownerExtension: null, openCaseCount: 0 }]);
    expect(json.callingHours).toMatchObject({ days: expect.any(Array), from: expect.any(String), to: expect.any(String), timezone: expect.any(String) });
    const csv = await get(c.key, `${DS}/dialer-lists/${String(list.id)}/export?format=csv`);
    expect(csv.status).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    expect(String(csv.body.raw)).toBe(`phone,displayName,segment,priority,ownerExtension,openCaseCount\r\n${ok1},Ayla Müşteri,b2c,normal,,0\r\n`);
    expect(csv.headers['x-calling-hours']).toEqual(expect.any(String));
    // A B2B client does not see a B2C list.
    const b2b = await client(w, { scopes: ['dialer_export'], segments: ['b2b'] });
    expect(code(await get(b2b.key, `${DS}/dialer-lists/${String(list.id)}/export`))).toBe('NOT_FOUND');
    expect((await sql(`SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'dataservice.dialer_exported'`, [w.tenantId])).length).toBe(2);

    // Change (If-Match) and delete.
    const changed = ok(await w.c.req('PATCH', `/v1/dialer/lists/${String(list.id)}`, { tags: ['vip', 'other'] }, { 'if-match': String(list.version) }));
    expect(changed.tags).toEqual(['vip', 'other']);
    // A tag holding a comma or quotes stays one tag (no array literal is built from values).
    const odd = ok(await w.c.post('/v1/dialer/lists', { name: 'Virgüllü', segment: 'b2c', tags: ['north,west', 'say "hi"'] }), 201);
    expect(odd.tags).toEqual(['north,west', 'say "hi"']);
    expect(ok(await w.c.get(`/v1/dialer/lists/${String(odd.id)}/preview`)).callable).toBe(0);
    expect((await w.c.req('DELETE', `/v1/dialer/lists/${String(odd.id)}`)).status).toBe(204);
    expect(code(await w.c.req('PATCH', `/v1/dialer/lists/${String(list.id)}`, { name: 'x' }, { 'if-match': String(list.version) }))).toBe('PRECONDITION_FAILED');
    expect(ok(await w.c.get(`/v1/dialer/lists/${String(list.id)}/preview`)).callable).toBe(1);
    expect((await w.c.req('DELETE', `/v1/dialer/lists/${String(list.id)}`)).status).toBe(204);
    expect(ok(await w.c.get('/v1/dialer/lists')).data).toEqual([]);
  });
});

describe('contract (DS-09)', () => {
  it('every Data Service route is served and documented; the OpenAPI document is published', async () => {
    const routes = (h.app.getHttpAdapter().getInstance() as unknown as { flexaRoutes: string[] }).flexaRoutes.filter((r) => r.split(' ')[1]?.startsWith('/dataservice/v1/') && !r.endsWith('/openapi.json'));
    const documented = DATASERVICE_ENDPOINTS.map((e) => `${e.method.toUpperCase()} ${e.path.replace(/\{(\w+)\}/g, ':$1')}`);
    expect([...routes].sort()).toEqual([...documented].sort());
    const doc = ok(await new Client(h.app).req('GET', `${DS}/openapi.json`));
    expect(doc.info).toMatchObject({ title: 'Flexa Data Service', version: '1.0.0' });
    expect(Object.keys(doc.paths as Json).sort()).toEqual(DATASERVICE_ENDPOINTS.map((e) => e.path).sort());
  });
});
