import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi, seedCallsSql } from './support/accounts';

// P11d acceptance (docs/p11-plan.md §28): a Manager-side campaign is created and started; the agent takes the next
// contact and the do-not-call check refuses the call before it reaches the PBX; a quality form is created, calls are
// sampled and scored with a coaching note; the agent reads and acknowledges the result.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('arama kampanyası, arama anı denetimi, kalite formu, örnekleme, puanlama ve temsilci onayı', async ({ page, browser }) => {
  const admin = await createWorkspace('dlqa', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'call_center', 'sales_b2c', 'dialer', 'call_qa']) await api('POST', `/v1/modules/${m}/enable`, as);
  const tag = String(Date.now()).slice(-6);
  const agent = await addMember(admin, 'call_agent', `Ajan ${tag}`);
  const created = await api<{ provider: { id: string } }>('POST', '/v1/telephony/providers', { ...as, body: { kind: 'webhook_ccaas', name: 'Santral', baseUrl: 'http://127.0.0.1:9/', accountId: 'AC1', apiToken: `tok-${tag}` } });
  const providerId = created.provider.id;
  await api('PUT', '/v1/telephony/extensions', { ...as, body: { providerId, extension: '101', userId: agent.userId } });
  await api('PUT', '/v1/config/call_center.calling_hours?scope=tenant', { ...as, body: { value: { days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' } }, ifMatch: 0 });
  const phones: string[] = [];
  for (const [i, name] of [`Ayla ${tag}`, `Bora ${tag}`].entries()) {
    const phone = `+90532${tag}${String(i)}`;
    phones.push(phone);
    const c = await api<{ id: string }>('POST', '/v1/contacts', { ...as, body: { firstName: name, lastName: 'Müşteri', segments: ['b2c'], contactPoints: [{ kind: 'phone', value: phone }] } });
    await api('PUT', `/v1/sales/b2c/customers/${c.id}/profile`, { ...as, body: { preferredChannel: null, language: null, tags: ['kampanya'] }, ifMatch: 0 });
    await api('POST', `/v1/sales/b2c/customers/${c.id}/consents`, { ...as, body: { channel: 'phone', status: 'granted', source: 'web_form', evidence: 'Form' } });
  }
  await api('POST', '/v1/dialer/lists', { ...as, body: { name: `Yaz ${tag}`, segment: 'b2c', tags: ['kampanya'] } });

  // The Admin creates and starts a preview campaign.
  await loginUi(page, admin.email);
  await page.goto('/dialer');
  await expect(page.getByRole('heading', { name: 'Arama kampanyaları', level: 1 })).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('dc-new').click();
  const dialog = page.getByRole('dialog', { name: 'Yeni kampanya' });
  await dialog.getByTestId('dc-name').fill(`Kampanya ${tag}`);
  await dialog.getByRole('combobox', { name: 'Arama listesi' }).click();
  await page.getByRole('option', { name: `Yaz ${tag}` }).click();
  await dialog.getByRole('checkbox', { name: `Ajan ${tag}` }).click();
  await dialog.getByTestId('dc-create').click();
  const card = page.getByTestId('dc-item').filter({ hasText: `Kampanya ${tag}` });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.getByTestId('dc-start').click();
  await expect(card.getByTestId('dc-progress')).toContainText('2 bekliyor', { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'campaigns');
  // Both numbers go on the do-not-call list after queueing.
  for (const p of phones) await api('POST', '/v1/telephony/dnc', { ...as, body: { number: p, reason: 'İstemiyor' } });

  // The agent: next contact, the call is refused at the do-not-call check.
  const agentPage = await (await browser.newContext()).newPage();
  await loginUi(agentPage, agent.email);
  await agentPage.goto('/dialer');
  const mine = agentPage.getByTestId('dc-mine-item').filter({ hasText: `Kampanya ${tag}` });
  await expect(mine).toBeVisible({ timeout: 60_000 });
  await mine.getByTestId('dc-next').click();
  await expect(mine.getByTestId('dc-entry')).toBeVisible({ timeout: 30_000 });
  await expectNoSeriousA11y(agentPage, 'agent campaign');
  await mine.getByTestId('dc-dial').click();
  await expect(agentPage.getByTestId('toast').getByText('Bu numara aranmayacaklar listesinde.')).toBeVisible({ timeout: 30_000 });

  // Quality: a form, a sample of the agent's calls, a score with a coaching note.
  await seedCallsSql(admin, providerId, agent.userId, 2);
  await page.goto('/qa');
  await expect(page.getByRole('heading', { name: 'Kalite', level: 1 })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('tab', { name: 'Formlar' }).click();
  await page.getByTestId('qa-form-new').click();
  const editor = page.getByTestId('qa-form-editor');
  await editor.getByTestId('qa-form-name').fill(`Kalite ${tag}`);
  await editor.getByRole('textbox', { name: 'Bölüm' }).fill('Görüşme');
  await editor.getByRole('textbox', { name: 'Ölçüt' }).fill('Selamlama');
  await editor.getByTestId('qa-form-save').click();
  await expect(page.getByTestId('qa-forms')).toContainText(`Kalite ${tag}`, { timeout: 30_000 });
  await page.getByTestId('qa-sample').click();
  const sample = page.getByRole('dialog', { name: 'Değerlendirilecek çağrıları seç' });
  await sample.getByRole('combobox', { name: 'Form' }).click();
  await page.getByRole('option', { name: `Kalite ${tag}` }).click();
  await sample.getByTestId('qa-sample-submit').click();
  await expect(page.getByTestId('toast').getByText('2 çağrı değerlendirmeye eklendi')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('tab', { name: 'Değerlendirilecek' }).click();
  await expect(page.getByTestId('qa-row')).toHaveCount(2, { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'qa list');
  await page.getByTestId('qa-open').first().click();
  await expect(page.getByTestId('qa-score-form')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('combobox', { name: 'Selamlama' }).click();
  await page.getByRole('option', { name: '4' }).click();
  await page.getByRole('textbox', { name: 'Koçluk notu' }).fill('Açılış güzeldi.');
  await expectNoSeriousA11y(page, 'qa score');
  await page.getByTestId('qa-score-submit').click();
  await expect(page.getByTestId('qa-result')).toContainText('Puan: 80', { timeout: 30_000 });

  // The agent reads and acknowledges.
  await agentPage.goto('/qa');
  await agentPage.getByRole('tab', { name: 'Sonuçlarım' }).click();
  await agentPage.getByTestId('qa-open').first().click();
  await expect(agentPage.getByTestId('qa-result')).toContainText('Puan: 80', { timeout: 30_000 });
  await expect(agentPage.getByText('Açılış güzeldi.')).toBeVisible();
  await agentPage.getByTestId('qa-response').fill('Teşekkürler.');
  await agentPage.getByTestId('qa-ack').click();
  await expect(agentPage.getByTestId('toast').getByText('Değerlendirme onaylandı.')).toBeVisible({ timeout: 30_000 });
  await expectNoSeriousA11y(agentPage, 'qa result');
});
