import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { api, createWorkspace, loginUi } from './support/accounts';

// P11b acceptance (docs/p11-plan.md §14): the reports page lists the ready reports the workspace has; a ready report
// shows its chart and table with the scope and period; the builder runs a query, saves it and schedules it; the
// export is a watermarked file.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  // The page title arrives with the streamed metadata, after the content: checking before it flagged a missing title.
  await expect(page).toHaveTitle(/\S/);
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('hazır rapor, rapor oluşturucu, kaydetme, zamanlama ve dışa aktarma', async ({ page }) => {
  const admin = await createWorkspace('rprt', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'sales_b2b', 'reporting_advanced']) await api('POST', `/v1/modules/${m}/enable`, as);
  const tag = String(Date.now()).slice(-6);
  for (const [name, amount] of [[`Kurumsal ${tag}`, '12000'], [`Bakım ${tag}`, '3000']] as const) {
    const o = await api<{ id: string }>('POST', '/v1/opportunities', { ...as, body: { name, segment: 'b2b', currency: 'TRY', amount } });
    if (name.startsWith('Kurumsal')) await api('POST', `/v1/opportunities/${o.id}/transition`, { ...as, body: { transitionKey: 'win' } });
  }
  for (let i = 0; i < 3; i++) await api('POST', '/v1/tasks', { ...as, body: { title: `Rapor işi ${String(i)} ${tag}` } });

  await loginUi(page, admin.email);
  await page.goto('/reports');
  await expect(page.getByRole('heading', { name: 'Raporlar', level: 1 })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('report-scope')).toContainText('Tüm çalışma alanı');
  await expect(page.getByTestId('report-group-b2b')).toContainText('Kazanma oranı');
  await expect(page.getByTestId('report-group-work')).toContainText('Ekip iş yükü');
  // No B2C or call center in this workspace: their reports are not offered.
  await expect(page.getByTestId('report-group-b2c')).toHaveCount(0);
  await expect(page.getByTestId('report-group-calls')).toHaveCount(0);
  await expectNoSeriousA11y(page, 'reports');

  // A ready report: chart and table with totals, the scope and the period.
  await page.getByTestId('report-ready-win_rate').click();
  await expect(page.getByRole('heading', { name: 'Kazanma oranı', level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('report-meta')).toContainText('Tüm çalışma alanı');
  const byOwner = page.getByTestId('report-table-by_owner');
  await expect(byOwner).toContainText('Deniz Yönetici');
  await expect(byOwner.locator('tfoot')).toContainText('%100');
  await expectNoSeriousA11y(page, 'ready report');

  // The builder: opportunities by stage, count and pipeline value; save it shared.
  await page.goto('/reports/builder');
  await expect(page.getByTestId('report-builder')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('report-builder').getByRole('combobox').first().click();
  await page.getByRole('option', { name: 'Fırsatlar' }).click();
  await page.getByTestId('report-measure-pipelineValue').click();
  await page.getByTestId('report-group1').getByRole('combobox').click();
  await page.getByRole('option', { name: 'Aşama' }).click();
  await page.getByTestId('report-run').click();
  const table = page.getByTestId('report-table-opportunities');
  await expect(table).toBeVisible({ timeout: 30_000 });
  await expect(table.locator('tfoot')).toContainText('2');
  await expectNoSeriousA11y(page, 'builder');
  await page.getByTestId('report-save').click();
  await page.getByTestId('report-save-name').fill(`Aşamalar ${tag}`);
  await page.getByTestId('report-save-submit').click();
  await expect(page.getByTestId('report-saved-name')).toHaveText(`Aşamalar ${tag}`, { timeout: 30_000 });
  await expect(page.getByTestId('report-result')).toContainText('Aşama');

  // Schedule it to oneself every Monday.
  await page.getByTestId('report-schedule').click();
  const dialog = page.getByRole('dialog', { name: 'E-postayla düzenli gönder' });
  await dialog.getByRole('combobox', { name: /Alıcılar|Kişi ekle/ }).click();
  await page.getByRole('option', { name: 'Deniz Yönetici' }).click();
  await expect(dialog.getByTestId('report-recipients')).toContainText('Deniz Yönetici');
  await dialog.getByTestId('report-schedule-save').click();
  await expect(page.getByText(/Sonraki gönderim/)).toBeVisible({ timeout: 30_000 });

  // Export: a CSV under the export policy.
  const download = page.waitForEvent('download');
  await page.getByTestId('report-export').click();
  await page.getByTestId('report-export-csv').click();
  expect((await download).suggestedFilename()).toMatch(/^flexa-report-\d{4}-\d{2}-\d{2}\.csv$/);

  // It is in the list of saved reports.
  await page.goto('/reports');
  await expect(page.getByTestId('report-saved-list')).toContainText(`Aşamalar ${tag}`, { timeout: 30_000 });
});
