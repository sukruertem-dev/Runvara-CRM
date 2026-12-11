import { describe, expect, it } from 'vitest';
import { describeRrule, fromRrule, REPEATS, toRrule } from './recurrence';

describe('repeat rules of the task form', () => {
  it('builds the rule and reads it back for every choice', () => {
    for (const repeat of REPEATS) {
      for (const start of ['2026-12-14', '2027-01-31', '2028-02-29']) {
        for (const spec of [{ repeat, every: 1, until: null }, { repeat, every: repeat === 'weekdays' ? 1 : 3, until: '2029-06-30' }]) {
          expect(fromRrule(toRrule(spec, start), start)).toEqual(spec);
        }
      }
    }
  });

  it('keeps to the last day of shorter months', () => {
    expect(toRrule({ repeat: 'monthly', every: 1, until: null }, '2027-01-15')).toBe('FREQ=MONTHLY');
    expect(toRrule({ repeat: 'monthly', every: 1, until: null }, '2027-01-31')).toBe('FREQ=MONTHLY;BYMONTHDAY=28,29,30,31;BYSETPOS=-1');
    expect(toRrule({ repeat: 'yearly', every: 1, until: null }, '2028-02-29')).toBe('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=28,29;BYSETPOS=-1');
  });

  it('says the rule in words; a rule from elsewhere is shown as it is', () => {
    expect(describeRrule('FREQ=WEEKLY', '2026-12-14')).toBe('Her hafta');
    expect(describeRrule('FREQ=WEEKLY;INTERVAL=2', '2026-12-14')).toBe('Her 2 haftada bir');
    expect(describeRrule('FREQ=WEEKLY;BYDAY=TU,TH', '2026-12-14')).toContain('FREQ=WEEKLY;BYDAY=TU,TH');
  });
});
