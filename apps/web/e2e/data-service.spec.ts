import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { api, createWorkspace, loginUi } from './support/accounts';

// P10c acceptance (docs/p10-plan.md §24): the Admin creates a Data Service client and sees its key once; the PBX asks
// who is calling with that key and gets only the allowed fields; a request for a field outside the policy is on the
// access log. The Admin adds an Asterisk ARI phone system, and a dialer list whose preview leaves out the customer
// without phone consent.

test.describe.configure({ timeout: 240_000 });
const WEB = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('Data Servisi istemcisi, alan politikası ve erişim kaydı; Asterisk santrali; arama listesi', async ({ page }) => {
  const admin = await createWorkspace('ds', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'call_center', 'data_service', 'sales_b2c', 'dialer']) await api('POST', `/v1/modules/${m}/enable`, as);
  const phone = `+90532${String(Date.now() % 10_000_000).padStart(7, '0')}`;
  await api('POST', '/v1/contacts', { ...as, body: { firstName: 'Deniz', lastName: 'Kara', segments: ['b2b'], contactPoints: [{ kind: 'phone', value: phone }] } });

  await loginUi(page, admin.email);
  await page.goto('/settings/data-service');
  await expect(page.getByRole('heading', { name: 'Data Servisi', level: 1 })).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('ds-new').click();
  const dialog = page.getByTestId('ds-dialog');
  await dialog.getByTestId('ds-name').fill('IVR santrali');
  await dialog.getByTestId('ds-scope-routing').click();
  await dialog.getByTestId('ds-save').click();
  const key = (await page.getByTestId('ds-key').textContent())?.trim() ?? '';
  expect(key).toMatch(/^fxds_[a-z0-9]{8}_/);
  await page.getByTestId('ds-key-done').click();
  await expect(page.getByTestId('ds-key')).toHaveCount(0);
  await expect(page.getByTestId('ds-client')).toContainText('IVR santrali');
  await expect(page.getByTestId('ds-client-fields')).toContainText('Sahip dahili');

  // The PBX side: the caller with the minimum fields; a field outside the policy does not come back.
  const lookup = async (q: string) => (await fetch(`${WEB}/api/dataservice/v1/lookup?${q}`, { headers: { authorization: `Bearer ${key}` } })).json() as Promise<Record<string, unknown>>;
  const found = await lookup(`phone=${encodeURIComponent(phone)}`);
  expect(found).toMatchObject({ known: true, match: { displayName: 'Deniz Kara', segment: 'b2b' }, deniedFields: [] });
  const denied = await lookup(`phone=${encodeURIComponent(phone)}&fields=displayName,accountName`);
  expect(denied).toMatchObject({ match: { displayName: 'Deniz Kara' }, deniedFields: ['accountName'] });

  await page.reload();
  const rows = page.getByTestId('ds-log-row');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('ds-log')).toContainText('Alan reddedildi');
  await expect(page.getByTestId('ds-log')).toContainText('accountName');
  await expect(page.getByTestId('ds-usage')).toContainText('IVR santrali');
  await expectNoSeriousA11y(page, 'data-service');

  // Asterisk ARI phone system.
  await page.goto('/settings/telephony');
  await page.getByTestId('provider-new').click();
  const pd = page.getByTestId('provider-dialog');
  await pd.getByTestId('provider-kind-select').getByRole('combobox').click();
  await page.getByRole('option', { name: 'Asterisk (ARI)' }).click();
  await pd.getByLabel('Ad', { exact: true }).fill('Ofis Asterisk');
  await pd.getByLabel('ARI adresi').fill('http://10.0.0.5:8088/');
  await pd.getByLabel('ARI kullanıcısı').fill('flexa');
  await pd.getByLabel('ARI parolası').fill('e2e-ari-pass');
  await pd.getByTestId('provider-save').click();
  await expect(page.getByTestId('provider-list')).toContainText('Ofis Asterisk');
  await expect(page.getByTestId('provider-kind').first()).toContainText('Asterisk (ARI)');
  await expect(page.getByTestId('provider-ari')).toContainText('PJSIP/trunk');

  // A dialer list: Ayla (phone consent) is callable, Bora (no consent) is left out.
  const customer = async (first: string, number: string, consent: boolean) => {
    const c = await api<{ id: string }>('POST', '/v1/contacts', { ...as, body: { firstName: first, lastName: 'Müşteri', segments: ['b2c'], contactPoints: [{ kind: 'phone', value: number }] } });
    if (consent) await api('POST', `/v1/sales/b2c/customers/${c.id}/consents`, { ...as, body: { channel: 'phone', status: 'granted', source: 'web_form', evidence: 'Form' } });
  };
  await customer('Ayla', `+90533${String((Date.now() + 1) % 10_000_000).padStart(7, '0')}`, true);
  await customer('Bora', `+90533${String((Date.now() + 2) % 10_000_000).padStart(7, '0')}`, false);
  await page.goto('/dialer');
  // Lists sit next to campaigns (P11d).
  await page.getByRole('tab', { name: 'Listeler' }).click();
  await page.getByTestId('dl-new').click();
  const dd = page.getByTestId('dl-dialog');
  await dd.getByTestId('dl-name').fill('Kampanya araması');
  await dd.getByTestId('dl-save').click();
  await expect(page.getByTestId('dl-item')).toContainText('Kampanya araması');
  await page.getByTestId('dl-preview').click();
  await expect(page.getByTestId('dl-callable')).toContainText('1 kişi aranabilir');
  await expect(page.getByTestId('dl-preview-box')).toContainText('Ayla Müşteri');
  await expect(page.getByTestId('dl-preview-box')).toContainText('rıza yok 1');
  await expectNoSeriousA11y(page, 'dialer');
});
