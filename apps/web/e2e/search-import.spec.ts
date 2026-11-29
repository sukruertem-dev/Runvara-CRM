import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { api, createWorkspace, loginUi } from './support/accounts';

// P11a acceptance (docs/p11-plan.md §6): global search with Turkish folding (search page and command palette);
// importing a CSV through the wizard (proposed mapping, dry run, run, counts); exporting the list; one's own data.

test.describe.configure({ timeout: 240_000 });

async function expectNoSeriousA11y(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(blocking.map((v) => `${label} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)).toEqual([]);
}

test('arama, içe aktarma sihirbazı, dışa aktarma ve kişisel veriler', async ({ page }) => {
  const admin = await createWorkspace('srch', 'Deniz Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  await api('POST', '/v1/modules/crm/enable', as);
  const tag = String(Date.now()).slice(-6);
  await api('POST', '/v1/accounts', { ...as, body: { name: `ŞİRKET Lojistik ${tag}`, segments: ['b2b'] } });

  await loginUi(page, admin.email);
  // Search: plain letters find the Turkish name, the words are marked.
  await page.goto(`/search?q=${encodeURIComponent(`sirket ${tag}`)}`);
  await expect(page.getByTestId('search-hit').first()).toContainText(`ŞİRKET Lojistik ${tag}`, { timeout: 60_000 });
  await expect(page.getByTestId('search-hit').first().locator('mark').first()).toHaveText('ŞİRKET');
  await expectNoSeriousA11y(page, 'search');

  // The command palette searches every type.
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Ana menü' })).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Komut paleti' })).toBeVisible();
  await page.keyboard.type(`lojistik ${tag}`);
  await expect(page.getByRole('option', { name: new RegExp(`Lojistik ${tag}`) })).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Escape');

  // Import: Turkish headers, `;` separator; the mapping is proposed; dry run, then the run.
  const csv = ['Ad;Soyad;E-posta', `Ayla;Kaya${tag};ayla.${tag}@ornek.test`, `Bora;Kaya${tag};bozuk-eposta`, `Cem;Kaya${tag};cem.${tag}@ornek.test`].join('\n');
  await page.goto('/crm/import?type=contact');
  await page.getByTestId('import-file').setInputFiles({ name: 'kisiler.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByTestId('import-mapping')).toContainText('E-posta', { timeout: 30_000 });
  await expect(page.getByTestId('map-0')).toContainText('Ad');
  await expect(page.getByTestId('map-2')).toContainText('E-posta');
  await expectNoSeriousA11y(page, 'import');
  await page.getByTestId('import-dry').click();
  await expect(page.getByTestId('import-state')).toContainText('Denetlendi', { timeout: 60_000 });
  await expect(page.getByTestId('import-counts')).toContainText('2');
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-state')).toContainText('Tamamlandı', { timeout: 60_000 });
  const counts = page.getByTestId('import-counts');
  await expect(counts.locator('div').filter({ hasText: 'Oluşturulan' })).toContainText('2');
  await expect(counts.locator('div').filter({ hasText: 'Hatalı' })).toContainText('1');
  const errors = page.waitForEvent('download');
  await page.getByTestId('import-errors').click();
  expect((await errors).suggestedFilename()).toMatch(/^import-errors-.+\.csv$/);

  // Export the filtered list as CSV.
  await page.goto('/crm?type=contact');
  const download = page.waitForEvent('download');
  await page.getByTestId('export-menu').click();
  await page.getByTestId('export-csv').click();
  expect((await download).suggestedFilename()).toMatch(/^contact-\d{4}-\d{2}-\d{2}\.csv$/);

  // One's own data.
  await page.goto('/settings/security');
  const mine = page.waitForEvent('download');
  await page.getByTestId('mydata-download').click();
  expect((await mine).suggestedFilename()).toMatch(/^flexa-my-data-.+\.json$/);
});
