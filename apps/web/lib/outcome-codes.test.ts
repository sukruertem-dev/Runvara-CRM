import { describe, expect, it } from 'vitest';
import { outcomeProblem, parseReasons, withCodes, type Outcome } from './outcome-codes';

const o = (label: string, code = ''): Outcome => ({ code, label, requiresNote: false, followUp: 'none' });
const codes = (...list: Outcome[]): string[] => withCodes(list).map((c) => c.code);

describe('outcome codes', () => {
  it('names a new outcome once and keeps the code of an existing one', () => {
    expect(codes(o('Satış yapıldı', 'sale'), o(' Randevu alındı '))).toEqual(['sale', 'randevu_alindi']);
    expect(withCodes([o(' Randevu alındı ')])[0]?.label).toBe('Randevu alındı');
  });

  it('never repeats a code and always makes one the API accepts', () => {
    expect(codes(o('Sale'), o('Satış', 'sale'), o('sale!'))).toEqual(['sale_2', 'sale', 'sale_3']);
    const odd = codes(o('3. arama'), o('***'), o('Ж'), o(`${'a'.repeat(50)} x`), o(`${'a'.repeat(50)} y`));
    for (const c of odd) expect(c).toMatch(/^[a-z][a-z0-9_]{0,39}$/);
    expect(new Set(odd).size).toBe(odd.length);
  });

  it('never gives out a code that an earlier version used', () => {
    expect(withCodes([o('A B')], ['a_b', 'a_b_2']).map((c) => c.code)).toEqual(['a_b_3']);
  });

  it('reads one break reason per line', () => {
    expect(parseReasons('Mola\n\n  Yemek \nmola\n')).toEqual(['Mola', 'Yemek']);
  });

  it('says what stops the save', () => {
    expect(outcomeProblem([o('A'), o(' ')], ['Mola'])).toBe('emptyName');
    expect(outcomeProblem([o('İptal'), o('iptal ')], ['Mola'])).toBe('sameName');
    expect(outcomeProblem([o('A')], [])).toBe('noReason');
    expect(outcomeProblem([o('A')], Array.from({ length: 21 }, (_, i) => String(i)))).toBe('manyReasons');
    expect(outcomeProblem([o('A')], ['x'.repeat(81)])).toBe('longReason');
    expect(outcomeProblem([o('A')], ['Mola'])).toBeNull();
  });
});
