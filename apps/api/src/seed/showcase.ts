// The showcase (P13d, docs/guides/demo.md): three workspaces that show what the modules change. Everything goes through
// the API in-process, as in seed/demo.ts.
//   karma     B2B + B2C + call centre, the ten people of Matrix B (docs/enterprise/permission-matrix.yaml `users`)
//   kurumsal  B2B only, no call centre
//   magaza    B2C only, with a call centre
// CLI: src/seed-demo.ts --showcase (`pnpm demo`). The call centres use the fake PBX of src/demo-pbx.ts.
import { randomBytes } from 'node:crypto';
import { sql, type DbHandle } from '@flexa/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DB } from '../infra/tokens';
import { joinWorkspace, openWorkspace, type Call, type Json, type Mailbox } from './client';

/** Where the fake PBX listens on the Compose network. Only a provider with this address is played by it. */
export const DEMO_PBX_URL = 'http://demo-pbx:4700/';
/** Callers of the live demo: one Tuba may read, one Okan may read in both segments (SCN-04), one nobody knows. */
export const DEMO_CALLERS = { tuba: '+905321112233', okan: '+905334445566', unknown: '+905559998877' } as const;
export const DEMO_EXTENSIONS = { tuba: '201', okan: '202', can: '203', deniz: '204' } as const;

type Person = { id: string; call: Call };
type Segment = 'b2b' | 'b2c';
interface MatrixUser { key: string; role: string; name: string; segments: Segment[]; teams: string[] }
/** Matrix B without Ayşe, the Admin who signs up. Teams by their key in TEAMS. */
export const MATRIX_B: readonly MatrixUser[] = [
  { key: 'mert', role: 'manager', name: 'Mert Kaya', segments: ['b2b'], teams: ['b2b_corporate'] },
  { key: 'elif', role: 'manager', name: 'Elif Demir', segments: ['b2c'], teams: ['b2c_retail'] },
  { key: 'burak', role: 'manager', name: 'Burak Aydın', segments: ['b2b', 'b2c'], teams: ['mixed', 'customer_service', 'mixed_queue'] },
  { key: 'can', role: 'sales_rep', name: 'Can Öz', segments: ['b2b'], teams: ['b2b_corporate'] },
  { key: 'zeynep', role: 'sales_rep', name: 'Zeynep Arslan', segments: ['b2c'], teams: ['b2c_retail'] },
  { key: 'deniz', role: 'sales_rep', name: 'Deniz Çelik', segments: ['b2b', 'b2c'], teams: ['mixed'] },
  { key: 'tuba', role: 'call_agent', name: 'Tuba Sönmez', segments: ['b2c'], teams: ['customer_service'] },
  { key: 'okan', role: 'call_agent', name: 'Okan Tekin', segments: ['b2b', 'b2c'], teams: ['mixed_queue'] },
  { key: 'selin', role: 'analyst', name: 'Selin Acar', segments: ['b2b', 'b2c'], teams: [] },
];
const TEAMS: Record<string, string> = {
  b2b_corporate: 'Kurumsal Satış', b2c_retail: 'Perakende Satış', mixed: 'Karma Satış', customer_service: 'Müşteri Hizmetleri', mixed_queue: 'Karma Çağrı Ekibi',
};

export interface ShowcaseWorkspace { created: boolean; slug: string; name: string; modules: string; emails: string[] }
export interface ShowcaseOptions {
  /** Added to every slug (tests; a second showcase beside the first). */
  suffix?: string;
  /** DIDs of the two call centres; a number belongs to one workspace only. */
  dids?: { karma: string; magaza: string };
  now?: Date;
}

const day = (from: Date, days: number): string => new Date(from.getTime() + days * 86_400_000).toISOString().slice(0, 10);
const idOf = (r: Json): string => String(r.id);

/** Writes a setting: its effective value with `patch` on top. */
async function setting(admin: Call, key: string, patch: Json): Promise<void> {
  const cur = await admin('GET', `/v1/config/${key}?scope=tenant`);
  await admin('PUT', `/v1/config/${key}?scope=tenant`, { value: { ...(cur.effective as Json), ...patch } }, { 'if-match': String((cur.version as number | undefined) ?? 0) });
}

/** Products with one price list per segment; answers product ids by SKU. */
async function catalogue(admin: Call, segments: Segment[]): Promise<Map<string, string>> {
  const tax = idOf(await admin('POST', '/v1/tax-rates', { name: 'KDV %20', rate: '20' }));
  const items: [string, string, Segment, string, string][] = [
    ['LIS-CRM', 'CRM lisansı (yıllık)', 'b2b', '2200', '4800'],
    ['LIS-CC', 'Çağrı merkezi lisansı (yıllık)', 'b2b', '3100', '7200'],
    ['HZM-KUR', 'Kurulum hizmeti', 'b2b', '9000', '18000'],
    ['AYK-KOSU', 'Koşu ayakkabısı', 'b2c', '900', '2199'],
    ['MNT-KIS', 'Kışlık mont', 'b2c', '1800', '4299'],
    ['CNT-SIRT', 'Sırt çantası', 'b2c', '450', '1199'],
  ];
  const ids = new Map<string, string>();
  for (const segment of segments) {
    const list = idOf(await admin('POST', '/v1/price-lists', { name: segment === 'b2b' ? 'Kurumsal fiyatlar' : 'Mağaza fiyatları', currency: 'TRY', segment }));
    for (const [sku, name, of, cost, price] of items) {
      if (of !== segment) continue;
      const p = idOf(await admin('POST', '/v1/products', { sku, name, category: segment === 'b2b' ? 'Yazılım' : 'Giyim', taxRateId: tax, segments: [segment], cost: { amount: cost, currency: 'TRY' } }));
      ids.set(sku, p);
      await admin('PUT', `/v1/price-lists/${list}/products/${p}`, { breaks: segment === 'b2b' ? [{ minQty: '1', unitPrice: price }, { minQty: '10', unitPrice: (Number(price) * 0.9).toFixed(2) }] : [{ minQty: '1', unitPrice: price }] });
    }
  }
  return ids;
}

const COMPANIES: [string, string, string][] = [
  ['Anadolu Lojistik A.Ş.', 'anadolulojistik.example', 'Lojistik'],
  ['Boğaziçi Enerji', 'bogazicienerji.example', 'Enerji'],
  ['Ege Tekstil San. Tic.', 'egetekstil.example', 'Tekstil'],
  ['Kuzey Yazılım', 'kuzeyyazilim.example', 'Yazılım'],
  ['Marmara Gıda', 'marmaragida.example', 'Gıda'],
  ['Toros Makine', 'torosmakine.example', 'Makine'],
];
const STEPS = ['to_qualification', 'to_proposal', 'to_negotiation', 'win', null, 'to_proposal'] as const;

/** Accounts, contacts, opportunities along the pipeline, a sent quote, leads and follow-up tasks. */
async function b2b(owners: Person[], products: Map<string, string>, now: Date): Promise<void> {
  for (const [i, [name, domain, industry]] of COMPANIES.entries()) {
    const owner = owners[i % owners.length];
    if (!owner) throw new Error('no B2B owner');
    const account = idOf(await owner.call('POST', '/v1/accounts', { name, domain, industry, segments: ['b2b'], contactPoints: [{ kind: 'phone', value: `+90212444${String(10 + i)}00`, isPrimary: true }] }));
    const [first, last, title] = ([['Burcu', 'Aksoy', 'Satın Alma Müdürü'], ['Hakan', 'Yıldız', 'Genel Müdür'], ['Merve', 'Öztürk', 'Operasyon Direktörü']] as const)[i % 3] ?? ['Ece', 'Ak', 'Uzman'];
    const contact = idOf(await owner.call('POST', '/v1/contacts', {
      firstName: first, lastName: last, title, segments: ['b2b'], account: { id: account, role: 'decision_maker' }, contactPoints: [{ kind: 'email', value: `satinalma@${domain}`, isPrimary: true }],
    }));
    const opp = idOf(await owner.call('POST', '/v1/opportunities', {
      name: `${name}: yıllık sözleşme`, accountId: account, primaryContactId: contact, amount: String(180_000 + i * 75_000), currency: 'TRY', expectedClose: day(now, 20 + i * 12),
    }));
    const step = STEPS[i];
    if (step) await owner.call('POST', `/v1/opportunities/${opp}/transition`, { transitionKey: step });
    await owner.call('POST', '/v1/tasks', { title: `${name}: teklif takibi`, related: { type: 'opportunity', id: opp }, dueAt: `${day(now, 1 + i)}T08:00:00Z` });
    if (i === 1) {
      const q = await owner.call('POST', '/v1/sales/b2b/quotes', { opportunityId: opp, currency: 'TRY' });
      const lines = ['LIS-CRM', 'HZM-KUR'].map((sku) => ({ productId: products.get(sku), quantity: sku === 'LIS-CRM' ? '25' : '1' }));
      await owner.call('PUT', `/v1/sales/b2b/quotes/${idOf(q)}/draft`, { validUntil: day(now, 30), intro: 'Görüşmemize istinaden teklifimiz aşağıdadır.', lines }, { 'if-match': `"${String(q.version)}"` });
      await owner.call('POST', `/v1/sales/b2b/quotes/${idOf(q)}/submit`, {});
    }
  }
  const [lead] = owners;
  if (lead) {
    await lead.call('POST', '/v1/leads', { firstName: 'Kemal', lastName: 'Toprak', company: 'Toprak İnşaat', segment: 'b2b', source: 'web', score: 70, contactPoints: [{ kind: 'email', value: 'kemal@toprakinsaat.example' }] });
    await lead.call('POST', '/v1/leads', { firstName: 'Seda', lastName: 'Güneş', company: 'Güneş Medikal', segment: 'b2b', source: 'fuar', score: 55 });
  }
}

const SHOPPERS: [string, string, string][] = [['Ahmet', 'Kurt', 'İzmir'], ['Fatma', 'Er', 'Ankara'], ['Gizem', 'Tan', 'Bursa'], ['Murat', 'Şen', 'Antalya'], ['Pelin', 'Usta', 'İstanbul']];

/** Customers with address and consents, orders in every stage, a return request, a campaign with a coupon. */
async function b2c(owner: Person, manager: Person, admin: Call, products: Map<string, string>, now: Date): Promise<void> {
  const skus = ['AYK-KOSU', 'MNT-KIS', 'CNT-SIRT'];
  for (const [i, [firstName, lastName, city]] of SHOPPERS.entries()) {
    const customer = idOf(await owner.call('POST', '/v1/contacts', {
      firstName, lastName, segments: ['b2c'], contactPoints: [{ kind: 'phone', value: `+90532200${String(1000 + i)}`, isPrimary: true }, { kind: 'email', value: `musteri${String(i + 1)}@example.com` }],
    }));
    const url = `/v1/sales/b2c/customers/${customer}`;
    const profile = await owner.call('POST', `${url}/addresses`, { label: 'Ev', line1: `Cumhuriyet Cad. ${String(10 + i)}`, city, isDefault: true });
    for (const channel of ['email', 'phone']) await owner.call('POST', `${url}/consents`, { channel, status: i === 3 ? 'withdrawn' : 'granted', source: 'web_form', evidence: 'Üyelik formu' });
    const address = (profile.addresses as Json[])[0];
    const order = idOf(await owner.call('POST', '/v1/sales/b2c/orders', {
      customerId: customer, channel: i % 2 ? 'web' : 'phone', lines: [{ productId: products.get(skus[i % skus.length] ?? ''), quantity: String(1 + (i % 2)) }], shippingAddressId: address ? idOf(address) : null, paymentStatus: 'paid',
    }));
    // The n-th order is n steps along: new, confirmed, preparing, shipped, delivered.
    const path: [Person, Json][] = [[owner, { step: 'confirm' }], [manager, { step: 'prepare' }], [manager, { step: 'ship', carrier: 'Demo Kargo', trackingNumber: `DK${String(1000 + i)}` }], [manager, { step: 'deliver' }]];
    for (const [by, body] of path.slice(0, i)) await by.call('POST', `/v1/sales/b2c/orders/${order}/step`, body);
  }
  const campaign = idOf(await admin('POST', '/v1/sales/b2c/campaigns', { name: 'Kış indirimi', startsOn: day(now, 0), endsOn: day(now, 30), discountPercent: '0', message: { subject: 'Kış indirimi başladı', body: 'Mağazalarımızda ve sitemizde geçerlidir.' } }));
  await admin('POST', `/v1/sales/b2c/campaigns/${campaign}/coupons`, { code: 'KIS10', discountPercent: '10' });
  await admin('POST', `/v1/sales/b2c/campaigns/${campaign}/submit`);
}

/** The fake PBX as provider, its DID, queue and extensions, and the policies Matrix B assumes. */
async function callCentre(admin: Call, slug: string, did: string, team: string, extensions: [string, Person][]): Promise<void> {
  const created = await admin('POST', '/v1/telephony/providers', { kind: 'webhook_ccaas', name: 'Demo santral (sahte)', baseUrl: DEMO_PBX_URL, accountId: slug, apiToken: randomBytes(24).toString('base64url') });
  const providerId = idOf(created.provider as Json);
  await admin('POST', '/v1/telephony/queues', { providerId, queueRef: 'destek', name: 'Destek hattı', teamId: team });
  await admin('POST', '/v1/telephony/numbers', { providerId, number: did, label: 'Ana hat' });
  for (const [extension, p] of extensions) await admin('PUT', '/v1/telephony/extensions', { providerId, extension, userId: p.id });
  await setting(admin, 'call_center.recording_policy', { listenTeam: true });
  await setting(admin, 'call_center.monitoring_policy', { enabled: true });
}

/** A calendar, an SLA on cases, and the escalation when it is breached. */
async function service(admin: Call, manager: Person): Promise<void> {
  const calendar = idOf(await admin('POST', '/v1/calendars', { name: 'Mesai', timezone: 'Europe/Istanbul', weeklyHours: [1, 2, 3, 4, 5].map((d) => ({ day: d, start: '09:00', end: '18:00' })) }));
  await admin('POST', '/v1/sla/policies', { name: 'Destek talepleri', resourceType: 'case', calendarId: calendar, firstResponseMinutes: 60, resolutionMinutes: 480, pauseStatuses: ['waiting'] });
  await admin('POST', '/v1/automations/rules', {
    name: 'SLA ihlalinde yöneticiye bildir',
    definition: { resourceType: 'case', trigger: { type: 'sla', event: 'breached' }, actions: [{ type: 'notify', to: { kind: 'user', userId: manager.id }, message: 'Bir talebin SLA süresi aşıldı' }] },
  });
}

const people = (m: ReadonlyMap<string, Person>) => (key: string): Person => {
  const p = m.get(key);
  if (!p) throw new Error(`no demo user ${key}`);
  return p;
};

/** Seeds the three workspaces; one that exists is left as it is. */
export async function seedShowcase(app: NestFastifyApplication, mailer: Mailbox, password: string, opts: ShowcaseOptions = {}): Promise<ShowcaseWorkspace[]> {
  const suffix = opts.suffix ?? '';
  const dids = opts.dids ?? { karma: '+902125550101', magaza: '+902165550202' };
  const now = opts.now ?? new Date();
  const out: ShowcaseWorkspace[] = [];

  /** Opens one workspace with its people, sales mode and modules; null when it exists. */
  const open = async (key: string, name: string, salesMode: string, modules: string[], members: readonly { key: string; role: string; name: string }[]) => {
    const slug = `flexa-${key}${suffix}`;
    const address = (who: string) => `${who}@${key}${suffix}.demo.flexa.test`;
    const admin = await openWorkspace(app, mailer, { email: address('ayse'), password, displayName: 'Ayşe Yılmaz', tenantName: name, slug });
    out.push({ created: admin !== null, slug, name, modules: `${salesMode}: ${modules.join(', ')}`, emails: admin ? [address('ayse'), ...members.map((m) => address(m.key))] : [] });
    if (!admin) return null;
    // A demo outlives a 14-day trial and Karma has ten people, the trial's user limit: the enterprise plan, as an
    // operator would set it (same modules as the trial, no end date).
    const me = await admin('GET', '/v1/me');
    const tenantId = String((me.tenant as Json).id);
    await app.get<DbHandle>(DB).withTenant({ tenantId, userId: String((me.user as Json).id), segments: ['b2b', 'b2c'] }, async (tx) => {
      await tx.execute(sql`UPDATE tenant_plans SET plan_id = 'enterprise', trial_ends_at = NULL WHERE tenant_id = ${tenantId}`);
      await tx.execute(sql`UPDATE tenants SET authz_epoch = authz_epoch + 1 WHERE id = ${tenantId}`);
    });
    await admin('POST', '/v1/onboarding/complete', { blueprint: null, salesMode, modules });
    const joined = new Map<string, Person>();
    for (const m of members) joined.set(m.key, await joinWorkspace(app, mailer, admin, { email: address(m.key), password, displayName: m.name, role: m.role }));
    return { slug, admin, who: people(joined) };
  };
  const team = async (admin: Call, name: string, manager: Person, members: Person[]): Promise<string> => {
    const id = idOf(await admin('POST', '/v1/teams', { name }));
    await admin('PUT', `/v1/teams/${id}/members/${manager.id}`, { role: 'manager' });
    for (const m of members) await admin('PUT', `/v1/teams/${id}/members/${m.id}`, { role: 'member' });
    return id;
  };

  const karma = await open('karma', 'Flexa Karma', 'both', ['crm', 'sales_b2b', 'sales_b2c', 'sales_tracking', 'call_center', 'dialer', 'call_qa', 'automation_sla', 'reporting_advanced', 'api_webhooks', 'ai_assistant'], MATRIX_B);
  if (karma) {
    const { admin, who } = karma;
    const teams = new Map<string, string>();
    for (const [key, name] of Object.entries(TEAMS)) {
      const of = MATRIX_B.filter((u) => u.teams.includes(key));
      const manager = of.find((u) => u.role === 'manager');
      if (!manager) throw new Error(`team ${key} has no manager`);
      teams.set(key, await team(admin, name, who(manager.key), of.filter((u) => u !== manager).map((u) => who(u.key))));
    }
    for (const u of MATRIX_B) await admin('PUT', `/v1/users/${who(u.key).id}/segments`, { segments: u.segments.map((segment) => ({ segment })) });
    await setting(admin, 'reporting.export_policy', { enabled: true });
    const products = await catalogue(admin, ['b2b', 'b2c']);
    await b2b([who('can'), who('deniz')], products, now);
    await b2c(who('zeynep'), who('elif'), admin, products, now);
    await callCentre(admin, karma.slug, dids.karma, teams.get('customer_service') ?? '', (Object.entries(DEMO_EXTENSIONS)).map(([key, ext]) => [ext, who(key)]));
    await service(admin, who('burak'));
    // Who calls in the live demo, readable by the agent they reach.
    await admin('POST', '/v1/contacts', { firstName: 'Nalan', lastName: 'Güler', segments: ['b2c'], ownerUserId: who('tuba').id, contactPoints: [{ kind: 'phone', value: DEMO_CALLERS.tuba, isPrimary: true }] });
    await admin('POST', '/v1/contacts', { firstName: 'Cem', lastName: 'Aslan', segments: ['b2b', 'b2c'], ownerUserId: who('okan').id, contactPoints: [{ kind: 'phone', value: DEMO_CALLERS.okan, isPrimary: true }] });
    await admin('POST', '/v1/cases', { subject: 'Siparişim gecikti', channel: 'phone', segment: 'b2c', priority: 3, ownerUserId: who('tuba').id });
    const month = `${now.toISOString().slice(0, 7)}-01`;
    await admin('POST', '/v1/targets', { subject: { type: 'user', id: who('can').id }, segment: 'b2b', period: 'month', periodStart: month, metric: 'won_amount', targetValue: '500000', currency: 'TRY' });
    // A weekly task series: the task page shows the rule and the stop and resume buttons.
    await who('burak').call('POST', '/v1/task-series', {
      rrule: 'FREQ=WEEKLY', dtstartLocal: `${day(now, 1)}T09:00`, tzid: 'Europe/Istanbul', catchUp: 'create_next', task: { title: 'Haftalık ekip değerlendirmesi', assigneeUserId: who('burak').id },
    });
  }

  const kurumsal = await open('kurumsal', 'Flexa Kurumsal', 'b2b_only', ['crm', 'sales_b2b', 'automation_sla'], [
    { key: 'mert', role: 'manager', name: 'Mert Kaya' }, { key: 'can', role: 'sales_rep', name: 'Can Öz' },
  ]);
  if (kurumsal) {
    const { admin, who } = kurumsal;
    await team(admin, 'Kurumsal Satış', who('mert'), [who('can')]);
    await b2b([who('can')], await catalogue(admin, ['b2b']), now);
    await service(admin, who('mert'));
  }

  const magaza = await open('magaza', 'Flexa Mağaza', 'b2c_only', ['crm', 'sales_b2c', 'call_center', 'automation_sla'], [
    { key: 'elif', role: 'manager', name: 'Elif Demir' }, { key: 'zeynep', role: 'sales_rep', name: 'Zeynep Arslan' }, { key: 'tuba', role: 'call_agent', name: 'Tuba Sönmez' },
  ]);
  if (magaza) {
    const { admin, who } = magaza;
    const shop = await team(admin, 'Mağaza', who('elif'), [who('zeynep'), who('tuba')]);
    await b2c(who('zeynep'), who('elif'), admin, await catalogue(admin, ['b2c']), now);
    await callCentre(admin, magaza.slug, dids.magaza, shop, [[DEMO_EXTENSIONS.tuba, who('tuba')]]);
    await service(admin, who('elif'));
    await admin('POST', '/v1/contacts', { firstName: 'Nalan', lastName: 'Güler', segments: ['b2c'], ownerUserId: who('tuba').id, contactPoints: [{ kind: 'phone', value: DEMO_CALLERS.tuba, isPrimary: true }] });
  }
  return out;
}
