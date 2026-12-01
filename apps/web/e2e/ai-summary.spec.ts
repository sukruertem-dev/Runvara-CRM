import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi } from './support/accounts';

// P12b acceptance (docs/p12-plan.md §12): the daily summary on the home page and in the assistant with the engine's
// figures (here without a model: the stated fallback); a Manager's report on a team member; the member sees in
// "Benim hakkımda" that it was made, never its content; the morning schedule is the person's own setting.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('günün özeti, kişi raporu ve şeffaflık', async ({ page }) => {
  const admin = await createWorkspace('aisum', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'sales_b2b', 'ai_assistant']) await api('POST', `/v1/modules/${m}/enable`, as);
  const tag = String(Date.now()).slice(-6);
  const team = await api<{ id: string }>('POST', '/v1/teams', { token: admin.token, body: { name: `Ekip ${tag}` } });
  const mgr = await addMember(admin, 'manager', `Selin ${tag}`);
  const ayse = await addMember(admin, 'sales_rep', `Ayşe ${tag}`);
  await api('PUT', `/v1/teams/${team.id}/members/${mgr.userId}`, { token: admin.token, body: { role: 'manager' } });
  await api('PUT', `/v1/teams/${team.id}/members/${ayse.userId}`, { token: admin.token, body: { role: 'member' } });
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  await api('POST', '/v1/tasks', { token: ayse.token, body: { title: `Teklif hazırla ${tag}`, dueAt: yesterday } });
  await api('POST', '/v1/tasks', { token: ayse.token, body: { title: `Müşteriyi ara ${tag}` } });

  // Ayşe's home page: the summary card; made on request; the figures from the engine, the model's absence stated.
  await loginUi(page, ayse.email);
  const card = page.getByTestId('ai-summary-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await card.getByTestId('ai-summary-make').click();
  await expect(card.getByTestId('ai-metric-open_tasks')).toContainText('2', { timeout: 30_000 });
  await expect(card.getByTestId('ai-metric-overdue_tasks')).toContainText('1');
  await expect(card.getByTestId('ai-fallback')).toContainText('AI anlatısı kullanılamıyor');
  await expectNoSeriousA11y(page, 'home summary');

  // The assistant: the same summary with its sources, and her own morning setting.
  await page.goto('/ai');
  await expect(page.getByRole('heading', { name: 'AI Asistan', level: 1 })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('ai-summary-card').getByTestId('ai-sources')).toContainText(`Teklif hazırla ${tag}`);
  await page.getByTestId('ai-schedule-time').fill('07:45');
  await page.getByTestId('ai-schedule-save').click();
  await expect(page.getByTestId('toast').first()).toBeVisible({ timeout: 30_000 });
  const pref = await api<{ effective: { time: string } }>('GET', '/v1/config/ai_assistant.summary?scope=user', { token: ayse.token });
  expect(pref.effective.time).toBe('07:45');
  await expectNoSeriousA11y(page, 'assistant summary');

  // Nothing made about her yet.
  await page.getByTestId('ai-tab-about').click();
  await expect(page.getByText('Hakkınızda üretilmiş rapor yok')).toBeVisible({ timeout: 30_000 });

  // The Manager makes a report on Ayşe for today.
  await page.context().clearCookies();
  await loginUi(page, mgr.email);
  await page.goto('/ai');
  await page.getByTestId('ai-tab-reports').click();
  await page.getByTestId('ai-report-form').getByRole('combobox', { name: 'Kişi' }).click();
  await page.getByRole('option', { name: `Ayşe ${tag}` }).click();
  await expect(page.getByText('"Benim hakkımda" ekranında görünür')).toBeVisible();
  await expectNoSeriousA11y(page, 'report builder');
  await page.getByTestId('ai-report-create').click();
  const view = page.getByTestId('ai-report-view');
  await expect(view).toContainText(`Ayşe ${tag}`, { timeout: 60_000 });
  await expect(view.getByTestId('ai-metric-open_tasks')).toContainText('2');
  await expect(view.getByTestId('ai-fallback')).toBeVisible();
  await expectNoSeriousA11y(page, 'report view');
  // A new version with the same parameters.
  await view.getByTestId('ai-report-regenerate').click();
  await expect(view.getByRole('combobox', { name: 'Sürüm' })).toContainText('Sürüm 2', { timeout: 30_000 });
  await view.getByRole('button', { name: 'Raporlara dön' }).click();
  await expect(page.getByTestId('ai-report-list')).toContainText(`Ayşe ${tag}`);

  // Ayşe sees who made it, when and for what; not its content.
  await page.context().clearCookies();
  await loginUi(page, ayse.email);
  await page.goto('/ai');
  await page.getByTestId('ai-tab-about').click();
  const rows = page.getByTestId('ai-about-row');
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  await expect(rows.first()).toContainText(`Selin ${tag}`);
  await expect(page.getByTestId('ai-about-list')).not.toContainText(`Teklif hazırla ${tag}`);
  await expectNoSeriousA11y(page, 'about me');
});
