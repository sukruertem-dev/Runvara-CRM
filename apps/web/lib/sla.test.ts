import { describe, expect, it } from 'vitest';
import { slaState, spanText } from './sla';

const base = { id: 'x', policyId: 'p', milestone: 'resolution' as const, budgetMinutes: 240, startedAt: '2026-12-13T08:00:00.000Z', remainingMinutes: null, warnedAt: null, breachedAt: null, metAt: null };
const now = new Date('2026-12-13T10:00:00.000Z').getTime();

describe('SLA badge', () => {
  it('writes a span in its two largest units', () => {
    expect([spanText(0.2), spanText(45), spanText(125), spanText(120), spanText(1500), spanText(2880)]).toEqual(['1 dk', '45 dk', '2 sa 5 dk', '2 sa', '1 gün 1 sa', '2 gün']);
  });

  it('counts down, warns, and calls a missed target missed before the checker does', () => {
    const running = { ...base, state: 'running' as const, targetAt: '2026-12-13T12:00:00.000Z', warnAt: '2026-12-13T11:00:00.000Z' };
    expect(slaState(running, now)).toMatchObject({ tone: 'info', text: 'Çözüm: 2 sa kaldı' });
    expect(slaState(running, now + 90 * 60_000)).toMatchObject({ tone: 'warning', text: 'Çözüm: 30 dk kaldı' });
    expect(slaState(running, now + 150 * 60_000)).toMatchObject({ tone: 'danger', text: 'Çözüm: 30 dk önce aşıldı' });
  });

  it('counts overdue time from the target, not from when the checker noticed', () => {
    const late = { ...base, state: 'breached' as const, targetAt: '2026-12-13T08:00:00.000Z', warnAt: null, breachedAt: '2026-12-13T09:59:00.000Z' };
    expect(slaState(late, now)).toMatchObject({ tone: 'danger', text: 'Çözüm: 2 sa önce aşıldı' });
  });

  it('shows a paused clock with what is left of it, and a met one as met', () => {
    expect(slaState({ ...base, state: 'paused', targetAt: null, warnAt: null, remainingMinutes: 95 }, now)).toMatchObject({ tone: 'neutral', text: 'Çözüm: durdu, 1 sa 35 dk kalacak' });
    expect(slaState({ ...base, milestone: 'first_response', state: 'met', targetAt: null, warnAt: null, metAt: '2026-12-13T09:00:00.000Z' }, now)).toMatchObject({ tone: 'success', text: 'İlk yanıt: karşılandı' });
  });
});
