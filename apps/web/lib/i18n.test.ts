import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dueLabel, formatDate, setFormatPrefs } from './format';
import { messageCatalogs, setLocale, t } from './i18n';
import { formatMessage, messageArgs } from './icu';
import same from './i18n-same.json';

// NFR-09 (docs/p11-plan.md §4): the message catalogue in CI. Every message parses as ICU in both languages with the
// same arguments; every key the code builds at runtime (`t(`prefix.${x}`)`) has messages under that prefix; English
// text identical to the Turkish is either listed as intentional (i18n-same.json) or a missing translation.

const { tr, en } = messageCatalogs;
const keys = Object.keys(tr) as (keyof typeof tr)[];

describe('message catalogue', () => {
  it('every message is valid ICU and both languages use the same arguments', () => {
    const problems: string[] = [];
    for (const k of keys) {
      try {
        const a = messageArgs(tr[k]);
        const b = messageArgs(en[k]);
        if (a.join() !== b.join()) problems.push(`${k}: tr {${a.join(', ')}} ≠ en {${b.join(', ')}}`);
      } catch (e) {
        problems.push(`${k}: ${(e as Error).message}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('keys built at runtime have messages under their prefix', () => {
    const root = resolve(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name) && !name.endsWith('.test.ts')) files.push(p);
      }
    };
    walk(join(root, 'app'));
    walk(join(root, 'lib'));
    const missing: string[] = [];
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\bt(?:Optional)?\(`([a-zA-Z0-9_.-]+)\$\{/g)) {
        const prefix = m[1] ?? '';
        if (!keys.some((k) => k.startsWith(prefix))) missing.push(`${f.slice(root.length + 1)}: ${prefix}…`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('English text equal to the Turkish is intentional (brand names, codes, units)', () => {
    const allowed = new Set(same);
    // Words outside the placeholders count; a message of placeholders only ("{start} – {end}") has nothing to translate.
    const words = (s: string): boolean => /\p{L}{3,}/u.test(s.replace(/\{[^{}]*\}/g, ''));
    const untranslated = keys.filter((k) => tr[k] === en[k] && words(tr[k]) && !allowed.has(k));
    expect(untranslated).toEqual([]);
  });
});

describe('ICU formatting', () => {
  afterEach(() => { setLocale('tr'); });

  it('plural, select, # and exact matches, by the language’s rules', () => {
    const msg = '{n, plural, =0 {nothing} one {# task} other {# tasks}}';
    expect(formatMessage(msg, { n: 0 }, 'en-GB')).toBe('nothing');
    expect(formatMessage(msg, { n: 1 }, 'en-GB')).toBe('1 task');
    expect(formatMessage(msg, { n: 1234 }, 'en-GB')).toBe('1,234 tasks');
    expect(formatMessage(msg, { n: '1234' }, 'tr-TR')).toBe('1.234 tasks');
    expect(formatMessage('{g, select, f {She} m {He} other {They}} came', { g: 'x' }, 'en-GB')).toBe('They came');
    expect(formatMessage('{a} and {a, select, x {{b}} other {-}}', { a: 'x', b: 'B' }, 'en-GB')).toBe('x and B');
    expect(() => formatMessage('{n, plural, one {#}}', { n: 1 }, 'en')).toThrow('other');
    expect(() => formatMessage('{n', {}, 'en')).toThrow();
    expect(formatMessage("it''s {x}", { x: 1 }, 'en')).toBe("it's 1");
    expect(formatMessage("'{priority}' + {n}", { n: 1 }, 'en')).toBe('{priority} + 1');
    expect(messageArgs("e.g. '{custom.x}' * 2")).toEqual([]);
  });

  it('t() picks the language’s plural form', () => {
    setLocale('en');
    expect(t('tasks.count', { count: 1 })).toBe('1 task');
    expect(t('tasks.count', { count: '3' })).toBe('3 tasks');
    setLocale('tr');
    expect(t('tasks.count', { count: 3 })).toBe('3 görev');
  });
});

describe('dates in the user’s time zone (NFR-10)', () => {
  afterEach(() => { setFormatPrefs({ timeZone: undefined, dateFormat: 'dmy' }); });

  it('the day boundary is the user’s, not the device’s', () => {
    // 22:30 UTC on 30 Nov is already 1 Dec in Istanbul (UTC+3), still 30 Nov in London.
    const due = '2026-11-30T22:30:00Z';
    const now = new Date('2026-11-30T12:00:00Z');
    setFormatPrefs({ timeZone: 'Europe/Istanbul' });
    expect(formatDate(due)).toBe('01.12.2026');
    expect(dueLabel(due, now)?.text).toBe(t('common.tomorrow'));
    setFormatPrefs({ timeZone: 'Europe/London' });
    expect(formatDate(due)).toBe('30.11.2026');
    expect(dueLabel(due, now)?.text).toBe(t('common.today'));
  });

  it('a summer-time change does not shift a day (London, last Sunday of March)', () => {
    setFormatPrefs({ timeZone: 'Europe/London', dateFormat: 'ymd' });
    expect(formatDate('2026-03-29T00:30:00Z')).toBe('2026-03-29');
    expect(formatDate('2026-03-29T23:30:00Z')).toBe('2026-03-30');
    expect(dueLabel('2026-03-30T08:00:00Z', new Date('2026-03-29T09:00:00Z'))?.text).toBe(t('common.tomorrow'));
  });
});
