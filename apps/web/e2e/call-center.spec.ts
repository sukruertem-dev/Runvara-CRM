import AxeBuilder from '@axe-core/playwright';
import { Simulator } from '@flexa/telephony';
import { expect, test, type Page } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi } from './support/accounts';

// P10b acceptance (docs/p10-plan.md §16): with the PBX simulator, an incoming call → screen pop → talk → end → wrap-up
// with an outcome code, a note and a callback (AC-G7-1 in full); the agent's state follows the call; the callback is
// listed; the outcome is on the call and on the customer's timeline. The PBX's command side is not reachable from the
// stack here, so its health check fails: the agents see the manual mode and log a call by hand. The Admin turns the
// recording and monitoring policies on and sees the agent on the live board.

test.describe.configure({ timeout: 300_000 });
const WEB = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('görüşme sonucu, temsilci durumu, geri arama; elle kayıt; politika ve canlı pano', async ({ browser }) => {
  const admin = await createWorkspace('ccb', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'call_center']) await api('POST', `/v1/modules/${m}/enable`, as);
  const agent = await addMember(admin, 'call_agent', 'Tuba Sönmez');
  const created = await api<{ provider: { id: string }; webhookSecret: string }>('POST', '/v1/telephony/providers', {
    ...as, body: { kind: 'webhook_ccaas', name: 'Bulut santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: 'e2e-token' },
  });
  const providerId = created.provider.id;
  const did = `+90216${String(Date.now() % 10_000_000).padStart(7, '0')}`;
  await api('POST', '/v1/telephony/numbers', { ...as, body: { providerId, number: did, label: 'Ana hat' } });
  await api('PUT', '/v1/telephony/extensions', { ...as, body: { providerId, extension: '101', userId: agent.userId } });
  const known = await api<{ id: string }>('POST', '/v1/contacts', {
    ...as, body: { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], ownerUserId: agent.userId, contactPoints: [{ kind: 'phone', value: '+905321112244' }] },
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
    // The agent goes ready (the PBX does not answer here: the state still changes, the agent is told).
    await p.getByTestId('agent-state').click({ timeout: 60_000 });
    await p.getByTestId('agent-state-save').click();
    await expect(p.getByTestId('agent-state')).toContainText('Hazır', { timeout: 30_000 });

    // The call: on call while it lasts, wrap-up after.
    const call = sim.incoming({ from: '+905321112244', did, agent: '101' });
    await call.ring();
    const panel = p.getByTestId('call-panel');
    await expect(panel.getByTestId('call-matches')).toContainText('Deniz Kara', { timeout: 30_000 });
    await call.answer(3);
    await expect(p.getByTestId('agent-state')).toContainText('Görüşmede', { timeout: 30_000 });
    await call.end(45);
    await expect(panel.getByTestId('call-wrapup')).toBeVisible({ timeout: 30_000 });
    await expect(p.getByTestId('agent-state')).toContainText('Görüşme sonrası', { timeout: 30_000 });
    await expectNoSeriousA11y(p, 'wrap-up');
    await panel.getByRole('combobox', { name: 'Sonuç' }).click();
    await p.getByRole('option', { name: 'İlgileniyor, yeniden aranacak' }).click();
    await panel.getByTestId('call-note').fill('Fiyat sordu, yarın aranacak');
    await expect(panel.getByTestId('call-callback-at')).toBeVisible();
    await panel.getByTestId('call-wrapup-save').click();
    await expect(panel.getByTestId('call-wrapped')).toContainText('İlgileniyor', { timeout: 30_000 });
    await expect(p.getByTestId('agent-state')).toContainText('Hazır', { timeout: 30_000 });
    await expect(p.getByTestId('call-list').getByTestId('call-outcome')).toContainText('İlgileniyor', { timeout: 30_000 });

    await p.goto('/calls/callbacks');
    await expect(p.getByTestId('callback-list')).toContainText('Deniz Kara', { timeout: 60_000 });
    await expectNoSeriousA11y(p, 'callbacks');
    await p.goto(`/crm/contact/${known.id}`);
    await p.getByRole('tab', { name: 'Etkinlik' }).click({ timeout: 60_000 });
    await expect(p.getByTestId('timeline')).toContainText('İlgileniyor, yeniden aranacak', { timeout: 30_000 });
    await expect(p.getByTestId('timeline')).toContainText('Fiyat sordu, yarın aranacak');

    // The PBX's health check fails (its address is not reachable from the stack): manual mode within a minute or two.
    await p.goto('/calls');
    await expect(p.getByTestId('telephony-banner')).toBeVisible({ timeout: 180_000 });
    await p.getByTestId('manual-call-open').click();
    const dialog = p.getByRole('dialog', { name: 'Görüşmeyi elle kaydet' });
    await dialog.getByLabel('Numara').fill('0532 111 22 44');
    await dialog.getByRole('combobox', { name: 'Sonuç' }).click();
    await p.getByRole('option', { name: 'Satış' }).click();
    await expectNoSeriousA11y(p, 'manual call');
    await dialog.getByRole('button', { name: 'Kaydet' }).click();
    await expect(p.getByTestId('call-list').getByTestId('call-outcome').first()).toContainText('Satış', { timeout: 30_000 });
    await expect(p.getByTestId('call-list')).toContainText('elle kaydedildi');

    // The Admin: policies (both off until turned on), the connection, the live board.
    await loginUi(a, admin.email);
    await a.goto('/settings/telephony');
    await expect(a.getByTestId('connection-list')).toContainText('Bağlantı yok', { timeout: 60_000 });
    await a.getByTestId('pol-monitoring').click();
    await a.getByTestId('pol-listenTeam').click();
    await a.getByTestId('pol-save').click();
    await expect(a.getByText('Politika kaydedildi.').first()).toBeVisible({ timeout: 30_000 });
    await expectNoSeriousA11y(a, 'telephony settings');
    await a.goto('/wallboard');
    await expect(a.getByTestId('agent-board')).toContainText('Tuba Sönmez', { timeout: 60_000 });
    await expect(a.getByTestId('agent-board')).toContainText('Hazır');
    await expectNoSeriousA11y(a, 'wallboard');
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
