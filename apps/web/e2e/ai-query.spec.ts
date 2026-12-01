import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi } from './support/accounts';

// P12c acceptance (docs/p12-plan.md §17): a question from the command palette lands in the assistant and says plainly
// that AI is not available (no model in this stack); the history is the person's and can be cleared; a record's
// summary opens on its notes; a saved report is scheduled; a report is downloaded under the export policy.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('akıllı sorgu, kayıt özeti, kayıtlı rapor ve dışa aktarma', async ({ page }) => {
  const admin = await createWorkspace('aiq', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'sales_b2b', 'ai_assistant']) await api('POST', `/v1/modules/${m}/enable`, as);
  const tag = String(Date.now()).slice(-6);
  const ayse = await addMember(admin, 'sales_rep', `Ayşe ${tag}`);
  const task = await api<{ id: string }>('POST', '/v1/tasks', { token: ayse.token, body: { title: `Teklif hazırla ${tag}` } });
  await api('POST', '/v1/notes', { token: ayse.token, body: { related: { type: 'task', id: task.id }, bodyText: `Müşteri fiyatı yüksek buldu ${tag}` } });

  // A question from the palette: the assistant opens on it; without AI the reason is stated.
  await loginUi(page, ayse.email);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Ana menü' })).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Komut paleti' })).toBeVisible();
  await page.keyboard.type('Kaç açık görevim var');
  await page.getByRole('option', { name: /Asistana sor: Kaç açık görevim var/ }).click();
  await expect(page.getByRole('heading', { name: 'AI Asistan', level: 1 })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('ai-answer')).toContainText('AI anlatısı kullanılamıyor', { timeout: 30_000 });
  const history = page.getByTestId('ai-history');
  await expect(history).toContainText('Kaç açık görevim var');
  await expect(history).toContainText('AI kullanılamadı');
  await expectNoSeriousA11y(page, 'ask');
  await page.getByTestId('ai-history-clear').click();
  await expect(page.getByText('Henüz soru yok')).toBeVisible({ timeout: 30_000 });

  // The record's summary: on request, from its notes; without AI the notes are the sources.
  await page.goto(`/tasks/${task.id}`);
  await page.getByRole('tab', { name: 'Notlar' }).click({ timeout: 60_000 });
  const box = page.getByTestId('ai-record-summary');
  await expect(box).toBeVisible({ timeout: 60_000 });
  await box.getByTestId('ai-record-run').click();
  await expect(box.getByTestId('ai-fallback')).toBeVisible({ timeout: 30_000 });
  await expect(box.getByTestId('ai-sources')).toContainText('1');
  await expectNoSeriousA11y(page, 'record summary');

  // A saved report about herself, weekly.
  await page.goto('/ai');
  await page.getByTestId('ai-tab-reports').click();
  await page.getByTestId('ai-saved-name').fill(`Haftam ${tag}`);
  await page.getByTestId('ai-saved-save').click();
  await expect(page.getByTestId('ai-saved-list')).toContainText(`Haftam ${tag}`, { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'saved reports');

  // The Admin downloads a report on Ayşe as Markdown (export policy; watermark and audit are the API's).
  await page.context().clearCookies();
  await loginUi(page, admin.email);
  await page.goto('/ai');
  await page.getByTestId('ai-tab-reports').click();
  await page.getByTestId('ai-report-form').getByRole('combobox', { name: 'Kişi' }).click();
  await page.getByRole('option', { name: `Ayşe ${tag}` }).click();
  await page.getByTestId('ai-report-create').click();
  const view = page.getByTestId('ai-report-view');
  await expect(view).toContainText(`Ayşe ${tag}`, { timeout: 60_000 });
  const download = page.waitForEvent('download');
  await view.getByTestId('ai-export-md').click();
  expect((await download).suggestedFilename()).toMatch(/^ai-report-.*\.md$/);
  await expectNoSeriousA11y(page, 'report export');
});
