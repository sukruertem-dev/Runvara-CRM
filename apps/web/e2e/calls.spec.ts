import AxeBuilder from '@axe-core/playwright';
import { Simulator } from '@flexa/telephony';
import { expect, test, type Page } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi } from './support/accounts';

// P10a acceptance (docs/p10-plan.md §7): with the PBX simulator, an incoming call → screen pop → talk → end → the call
// on the customer's timeline (AC-G7-1, without wrap-up); an unknown caller becomes a contact; the do-not-call list
// stops click-to-call with the reason (AC-G7-5).

test.describe.configure({ timeout: 300_000 });
const WEB = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('gelen arama: ekran açma, görüşme, zaman çizelgesi; bilinmeyen arayan; aranmayacaklar listesi', async ({ browser }) => {
  const admin = await createWorkspace('tel', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'call_center']) await api('POST', `/v1/modules/${m}/enable`, as);
  const agent = await addMember(admin, 'call_agent', 'Tuba Sönmez');
  const created = await api<{ provider: { id: string }; webhookSecret: string }>('POST', '/v1/telephony/providers', {
    ...as, body: { kind: 'webhook_ccaas', name: 'Bulut santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: 'e2e-token' },
  });
  const providerId = created.provider.id;
  const did = `+90212${String(Date.now() % 10_000_000).padStart(7, '0')}`;
  await api('POST', '/v1/telephony/numbers', { ...as, body: { providerId, number: did, label: 'Ana hat' } });
  await api('PUT', '/v1/telephony/extensions', { ...as, body: { providerId, extension: '101', userId: agent.userId } });
  const known = await api<{ id: string }>('POST', '/v1/contacts', {
    ...as, body: { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], ownerUserId: agent.userId, contactPoints: [{ kind: 'phone', value: '+905321112233' }] },
  });
  const sim = new Simulator({
    secret: created.webhookSecret,
    post: async (body, headers) => (await fetch(`${WEB}/api/v1/telephony/webhooks/${providerId}`, { method: 'POST', body, headers })).status,
  });

  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [p, a] = await Promise.all(contexts.map((c) => c.newPage()));
  if (!p || !a) throw new Error('no page');
  try {
    await loginUi(p, agent.email);
    await p.goto('/calls');
    await expect(p.getByText('Çağrı yok')).toBeVisible({ timeout: 60_000 });

    // A known caller rings: the panel opens the customer.
    const call = sim.incoming({ from: '+905321112233', did, agent: '101' });
    expect(await call.ring()).toEqual([202]);
    const panel = p.getByTestId('call-panel');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByTestId('call-number')).toHaveText('+905321112233');
    await expect(panel.getByTestId('call-matches')).toContainText('Deniz Kara');
    await expect(panel.getByTestId('call-status')).toContainText('Çalıyor');
    await expectNoSeriousA11y(p, 'call panel');
    await call.answer(4);
    await expect(panel.getByTestId('call-status')).toContainText('Görüşmede', { timeout: 30_000 });
    await call.end(45);
    await expect(panel.getByTestId('call-status')).toContainText('Bitti', { timeout: 30_000 });
    await expect(p.getByTestId('call-list')).toContainText('Deniz Kara', { timeout: 30_000 });
    await expect(p.getByTestId('call-list')).toContainText('Görüşüldü');
    await expectNoSeriousA11y(p, 'calls');
    await p.goto(`/crm/contact/${known.id}`);
    await p.getByRole('tab', { name: 'Etkinlik' }).click({ timeout: 60_000 });
    await expect(p.getByTestId('timeline')).toContainText('telefonla görüştü', { timeout: 30_000 });

    // An unknown caller: no record details, a contact made from the panel.
    const stranger = sim.incoming({ from: '+905559998877', did, agent: '101' });
    await stranger.ring();
    await expect(panel.getByTestId('call-unknown')).toBeVisible({ timeout: 30_000 });
    await panel.getByLabel('Ad', { exact: true }).fill('Yeni');
    await panel.getByLabel('Soyad').fill('Arayan');
    await panel.getByTestId('call-quick-create').click();
    await expect(panel.getByTestId('call-matches')).toContainText('Yeni Arayan', { timeout: 30_000 });

    // The Admin puts the known number on the do-not-call list; click-to-call shows why it does not dial.
    await loginUi(a, admin.email);
    await a.goto('/settings/telephony');
    await expect(a.getByTestId('provider-list')).toContainText('Bulut santral', { timeout: 60_000 });
    await expect(a.getByTestId('number-list')).toContainText(did);
    await expect(a.getByTestId('extension-list')).toContainText('Tuba Sönmez');
    await a.getByTestId('dnc-input').fill('0532 111 22 33');
    await a.getByTestId('dnc-add').click();
    await expect(a.getByTestId('dnc-list')).toContainText('+905321112233', { timeout: 30_000 });
    await expectNoSeriousA11y(a, 'telephony settings');
    await p.goto(`/crm/contact/${known.id}`);
    await p.getByTestId('call-dial').click({ timeout: 60_000 });
    await expect(p.getByText('Bu numara aranmayacaklar listesinde.').first()).toBeVisible({ timeout: 30_000 });
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
