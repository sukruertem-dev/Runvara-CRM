import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { addMember, api, createWorkspace, loginUi } from './support/accounts';

// P13d (docs/p13-plan.md §26): two of the Faz 8 end-to-end scenarios. Case → SLA breach → escalation with the real
// one-minute SLA worker and automation rules; task → workflow → the next occurrence of its series.

test.describe.configure({ timeout: 420_000 });

test('talep → SLA ihlali → eskalasyon: yönetici bildirimi alır ve talebi üstlenir, panoda ihlal görünür', async ({ page }) => {
  const admin = await createWorkspace('sla', 'Ayşe Yönetici');
  const as = { token: admin.token };
  await api('POST', '/v1/onboarding/skip', as);
  for (const m of ['crm', 'automation_sla']) await api('POST', `/v1/modules/${m}/enable`, as);
  const manager = await addMember(admin, 'manager', 'Burak Aydın');
  await api('PUT', `/v1/users/${manager.userId}/segments`, { ...as, body: { segments: [{ segment: 'b2c' }] } });
  const calendar = await api<{ id: string }>('POST', '/v1/calendars', {
    ...as, body: { name: 'Her zaman', timezone: 'Europe/Istanbul', weeklyHours: [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, start: '00:00', end: '24:00' })) },
  });
  await api('POST', '/v1/sla/policies', { ...as, body: { name: 'Bir dakika', resourceType: 'case', calendarId: calendar.id, resolutionMinutes: 1 } });
  const to = { kind: 'user', userId: manager.userId };
  await api('POST', '/v1/automations/rules', {
    ...as, body: { name: 'Eskalasyon', definition: { resourceType: 'case', trigger: { type: 'sla', event: 'breached' }, actions: [{ type: 'assign', to }, { type: 'notify', to, message: 'SLA aşıldı: talep size aktarıldı' }] } },
  });
  const cs = await api<{ id: string }>('POST', '/v1/cases', { ...as, body: { subject: 'Siparişim gecikti', channel: 'phone', segment: 'b2c' } });

  // The case says how long is left while the clock runs.
  await loginUi(page, admin.email);
  await page.goto(`/crm/case/${cs.id}`);
  await expect(page.getByTestId('sla-badge')).toContainText(/Çözüm: \d+ (dk|sa) kaldı|Çözüm: .*aşıldı/, { timeout: 60_000 });
  await page.context().clearCookies();

  await loginUi(page, manager.email);
  // One minute of SLA and at most one minute until the next check.
  await expect.poll(async () => (await api<{ ownerUserId: string | null }>('GET', `/v1/cases/${cs.id}`, as)).ownerUserId, { timeout: 240_000, intervals: [5_000] }).toBe(manager.userId);
  await page.getByTestId('notification-bell').click();
  await expect(page.getByTestId('notification-item').filter({ hasText: 'SLA aşıldı: talep size aktarıldı' })).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  await page.goto(`/crm/case/${cs.id}`);
  await expect(page.getByText('Siparişim gecikti').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('sla-badge')).toContainText('Çözüm: ');
  await expect(page.getByTestId('sla-badge')).toContainText('önce aşıldı');
  await expect(page.getByTestId('sla-badge')).toHaveAttribute('data-state', 'danger');
  await page.goto('/');
  await expect(page.getByTestId('kpi-sla')).toHaveText('1', { timeout: 30_000 });
});

test('görev → iş akışı → tekrar: bitirilen görev serinin sıradaki görevini açar', async ({ page }) => {
  const ws = await createWorkspace('seri', 'Deniz Yönetici');
  await api('POST', '/v1/onboarding/skip', { token: ws.token });
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const series = await api<{ firstTask: { id: string } }>('POST', '/v1/task-series', {
    token: ws.token, body: { rrule: 'FREQ=WEEKLY', dtstartLocal: `${tomorrow}T09:00`, tzid: 'Europe/Istanbul', catchUp: 'create_next', task: { title: 'Haftalık rapor', assigneeUserId: ws.userId } },
  });
  await loginUi(page, ws.email);
  await page.goto(`/tasks/${series.firstTask.id}`);
  const fields = page.getByTestId('task-fields');
  for (const [from, next] of [['Yapılacak', 'Devam ediyor'], ['Devam ediyor', 'Tamamlandı']] as const) {
    await fields.getByRole('button', { name: `Durum: ${from}` }).click({ timeout: 30_000 });
    await page.getByRole('menuitem', { name: next }).click();
    await expect(fields.getByRole('button', { name: `Durum: ${next}` })).toBeVisible({ timeout: 30_000 });
  }
  const occurrences = async () => (await api<{ data: { occurrenceIndex: number; dueAt: string; status: { key: string } }[] }>('GET', `/v1/tasks?q=${encodeURIComponent('title = "Haftalık rapor"')}&sort=due`, { token: ws.token })).data;
  const due = (days: number) => new Date(Date.parse(`${tomorrow}T09:00:00+03:00`) + days * 86_400_000).toISOString();
  await expect.poll(async () => (await occurrences()).map((t) => [t.occurrenceIndex, t.dueAt])).toEqual([[0, due(0)], [1, due(7)]]);
  await page.goto('/tasks');
  await expect(page.getByTestId('task-row').filter({ hasText: 'Haftalık rapor' }).filter({ hasText: 'Yapılacak' })).toBeVisible({ timeout: 30_000 });
});

test('görev formu: tekrar kur, açıklamasını gör, durdur ve sürdür', async ({ page }) => {
  const ws = await createWorkspace('tekrar', 'Deniz Yönetici');
  await api('POST', '/v1/onboarding/skip', { token: ws.token });
  await loginUi(page, ws.email);
  await page.goto('/tasks');
  await page.getByRole('button', { name: 'Yeni görev' }).first().click();
  const d = page.getByRole('dialog');
  await d.getByLabel('Başlık').fill('Yedek kontrolü');
  await d.getByLabel('Tekrar', { exact: true }).click();
  await page.getByRole('option', { name: 'Haftalık' }).click();
  await d.getByRole('button', { name: 'Oluştur' }).click();
  await expect(d).toContainText('Tekrar için bitiş tarihi seçin.'); // no due date, no series
  await d.getByLabel('Bitiş tarihi').click();
  await page.locator('.fx-calendar [data-today] button').click();
  await d.getByLabel('Kaç haftada bir').fill('2');
  expect((await new AxeBuilder({ page }).include('[role=dialog]').analyze()).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
  await d.getByRole('button', { name: 'Oluştur' }).click();
  await expect(d).toHaveCount(0);

  interface Row { id: string; occurrenceIndex: number; dueAt: string }
  const rows = async () => (await api<{ data: Row[] }>('GET', `/v1/tasks?q=${encodeURIComponent('title = "Yedek kontrolü"')}&sort=due`, { token: ws.token })).data;
  const [first] = await rows();
  await page.goto(`/tasks/${first?.id ?? ''}`);
  const field = page.getByTestId('task-recurrence');
  await expect(field).toContainText('Her 2 haftada bir', { timeout: 30_000 });
  await field.getByRole('button', { name: 'Tekrarı durdur' }).click();
  await expect(field).toContainText('Durduruldu');
  await field.getByRole('button', { name: 'Tekrarı sürdür' }).click();
  await expect(field).not.toContainText('Durduruldu');
  await api('POST', `/v1/tasks/${first?.id ?? ''}/transition`, { token: ws.token, body: { transitionKey: 'finish' } });
  const [, second] = await rows();
  expect(second?.occurrenceIndex).toBe(1);
  expect(Date.parse(second?.dueAt ?? '') - Date.parse(first?.dueAt ?? '')).toBe(14 * 86_400_000);
});
