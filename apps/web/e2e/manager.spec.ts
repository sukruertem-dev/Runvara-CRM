import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi } from './support/accounts';

// P11c acceptance (docs/p11-plan.md §23): the manager board shows the people and their figures; team activity opens a
// person's feed; records move to another person; a leaving member is handed over in the wizard; the leaderboard is
// turned on and ranks; the wallboard shows its queue section.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('yönetici paneli, ekip aktivitesi, yeniden atama, devir ve liderlik tablosu', async ({ page }) => {
  const admin = await createWorkspace('mngr', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'sales_b2b', 'sales_tracking', 'call_center']) await api('POST', `/v1/modules/${m}/enable`, as);
  const tag = String(Date.now()).slice(-6);
  const ayse = await addMember(admin, 'sales_rep', `Ayşe ${tag}`);
  const mert = await addMember(admin, 'sales_rep', `Mert ${tag}`);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  for (let i = 0; i < 2; i++) await api('POST', '/v1/tasks', { token: ayse.token, body: { title: `Ayşe işi ${String(i)} ${tag}`, dueAt: yesterday } });
  const o = await api<{ id: string }>('POST', '/v1/opportunities', { token: ayse.token, body: { name: `Kurumsal ${tag}`, segment: 'b2b', currency: 'TRY', amount: '5000' } });
  await api('POST', `/v1/opportunities/${o.id}/transition`, { token: ayse.token, body: { transitionKey: 'win' } });

  await loginUi(page, admin.email);
  await page.goto('/manager');
  await expect(page.getByRole('heading', { name: 'Yönetici paneli', level: 1 })).toBeVisible({ timeout: 60_000 });
  const people = page.getByTestId('manager-people');
  await expect(people).toContainText(`Ayşe ${tag}`, { timeout: 30_000 });
  await expect(people.getByTestId('manager-person').filter({ hasText: `Ayşe ${tag}` })).toContainText('Geciken görev');
  await expect(page.getByTestId('manager-kpis')).toContainText('Geciken görev');
  await expectNoSeriousA11y(page, 'manager board');

  // Team activity: Ayşe's feed names her tasks.
  await page.getByRole('tab', { name: 'Aktivite' }).click();
  await page.getByRole('button', { name: new RegExp(`Akışı göster.*Ayşe ${tag}`) }).click();
  await expect(page.getByTestId('activity-feed')).toContainText(`Ayşe işi 0 ${tag}`, { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'team activity');

  // Reassign Ayşe's open tasks to Mert.
  await page.getByRole('tab', { name: 'Yeniden atama' }).click();
  await page.getByRole('combobox', { name: 'Kimin kayıtları' }).click();
  await page.getByRole('option', { name: `Ayşe ${tag}` }).click();
  await page.getByTestId('ra-type-task').click();
  await page.getByRole('combobox', { name: 'Kime' }).click();
  await page.getByRole('option', { name: `Mert ${tag}` }).click();
  await page.getByTestId('ra-submit').click();
  await expect(page.getByTestId('toast').getByText('2 kayıt taşındı.')).toBeVisible({ timeout: 30_000 });
  const moved = await api<{ data: { title: string }[] }>('GET', '/v1/tasks?limit=50', { token: mert.token });
  expect(moved.data.map((x) => x.title)).toEqual(expect.arrayContaining([`Ayşe işi 0 ${tag}`, `Ayşe işi 1 ${tag}`]));
  await expectNoSeriousA11y(page, 'reassign');

  // Hand Ayşe over to Mert: the opportunity follows.
  await page.getByTestId('handover-link').click();
  await expect(page.getByRole('heading', { name: 'Ayrılan kullanıcı devri', level: 1 })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('combobox', { name: 'Ayrılan kişi' }).click();
  await page.getByRole('option', { name: `Ayşe ${tag}` }).click();
  await expect(page.getByTestId('handover-person')).toContainText('Fırsat');
  await page.getByTestId('handover-next').click();
  await page.getByRole('combobox', { name: 'Varsayılan alıcı' }).click();
  await page.getByRole('option', { name: `Mert ${tag}` }).click();
  await page.getByTestId('handover-next').click();
  await expect(page.getByTestId('handover-options')).toContainText('Ayşe');
  await expectNoSeriousA11y(page, 'handover');
  await page.getByTestId('handover-submit').click();
  await expect(page.getByTestId('handover-result')).toContainText('Fırsat: 1', { timeout: 30_000 });
  await expect(page.getByTestId('handover-history')).toContainText(`Ayşe ${tag}`);

  // The leaderboard: off until the Admin turns it on.
  await page.goto('/targets');
  await expect(page.getByRole('heading', { name: 'Liderlik tablosu' })).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('lb-enabled').click();
  await page.getByRole('combobox', { name: 'Kimler sıralanır' }).click();
  await page.getByRole('option', { name: 'Bütün çalışma alanı' }).click();
  await page.getByTestId('lb-save').click();
  await expect(page.getByTestId('toast').getByText('Liderlik tablosu ayarı kaydedildi.')).toBeVisible({ timeout: 30_000 });
  await page.reload();
  // The won opportunity went to Mert with the hand-over: he leads.
  await expect(page.getByTestId('leaderboard').locator('li').first()).toContainText(`Mert ${tag}`, { timeout: 30_000 });
  await expectNoSeriousA11y(page, 'leaderboard');

  // The wallboard has its queue section (no queues configured here).
  await page.goto('/wallboard');
  await expect(page.getByRole('heading', { name: 'Kuyruklar' })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('İzleyebileceğiniz kuyruk yok.')).toBeVisible();
});
