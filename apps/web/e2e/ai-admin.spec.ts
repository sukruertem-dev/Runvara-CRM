import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { api, createWorkspace, loginUi } from './support/accounts';

// P12d acceptance (docs/p12-plan.md §24): the Admin's AI screen — status, settings, glossary, usage, the kill switch —
// with no serious accessibility violation; asking a question and reading the answer with the keyboard only.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('AI yönetimi ve klavyeyle soru', async ({ page }) => {
  const admin = await createWorkspace('aiadm', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'ai_assistant']) await api('POST', `/v1/modules/${m}/enable`, as);
  await loginUi(page, admin.email);

  await page.goto('/settings/ai');
  await expect(page.getByRole('heading', { name: 'AI asistanı', level: 1 })).toBeVisible({ timeout: 60_000 });
  const status = page.getByTestId('ai-admin-status');
  await expect(status).toContainText('Kapalı');
  await expect(status).toContainText('Qwen3');
  await expectNoSeriousA11y(page, 'ai admin');

  // Turn it on, change the settings, add a glossary term.
  await status.getByTestId('ai-start').click();
  await expect(status).toContainText('Açık', { timeout: 30_000 });
  // Turning it on wrote the settings: the form shows that version before it is edited.
  await page.reload();
  const settings = page.getByTestId('ai-admin-settings');
  await expect(settings.getByRole('checkbox', { name: 'Akıllı sorgu' })).toBeChecked({ timeout: 60_000 });
  await settings.getByRole('checkbox', { name: 'Akıllı sorgu' }).click();
  await settings.getByTestId('ai-settings-save').click();
  await expect.poll(async () => (await api<{ effective: { features: string[]; enabled: boolean } }>('GET', '/v1/config/ai_assistant.settings?scope=tenant', as)).effective.features, { timeout: 30_000 }).not.toContain('query');
  expect((await api<{ effective: { enabled: boolean } }>('GET', '/v1/config/ai_assistant.settings?scope=tenant', as)).effective.enabled).toBe(true);
  const glossary = page.getByTestId('ai-admin-glossary');
  await glossary.getByTestId('ai-glossary-add').click();
  await glossary.getByLabel('Terim').last().fill('Teklif aşaması');
  await glossary.getByLabel('Anlamı').last().fill('Müşteriye fiyat sunulan aşama');
  await glossary.getByTestId('ai-glossary-save').click();
  await expect.poll(async () => (await api<{ entries: { term: string }[] }>('GET', '/v1/ai/glossary', as)).entries.map((e) => e.term)).toContain('Teklif aşaması');
  await expect(page.getByTestId('ai-admin-usage')).toBeVisible();

  // The kill switch, confirmed.
  await status.getByTestId('ai-kill').click();
  await page.getByTestId('ai-kill-confirm').click();
  await expect(status).toContainText('Kapalı', { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'ai admin after stop');

  // Keyboard only: open the Ask tab, type, submit with Enter; the answer (here: AI off) is announced.
  await page.goto('/ai');
  await expect(page.getByRole('heading', { name: 'AI Asistan', level: 1 })).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('ai-tab-summary').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('ai-tab-ask')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Tab');
  const input = page.getByTestId('ai-ask-input');
  for (let i = 0; i < 6 && !(await input.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await page.keyboard.type('Kaç açık görevim var?');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('ai-answer').locator('[aria-live="polite"]')).toContainText('AI anlatısı kullanılamıyor', { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'ask by keyboard');
});
