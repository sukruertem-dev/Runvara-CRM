import { formatDate } from './format';
import { t } from './i18n';

// The repeat choices of the task form as RRULE, and back to words (ADR-0020). The API accepts any daily to yearly
// rule; one this form does not build is shown as it is.

export const REPEATS = ['daily', 'weekdays', 'weekly', 'monthly', 'yearly'] as const;
export type Repeat = (typeof REPEATS)[number];
export interface RepeatSpec {
  repeat: Repeat;
  /** Every n days, weeks, months or years (always 1 for weekdays). */
  every: number;
  /** Last day, YYYY-MM-DD. */
  until: string | null;
}

/** 28..day: with BYSETPOS=-1 the last one the month has, so "the 31st" does not skip the shorter months. */
const lastOf = (day: number) => `BYMONTHDAY=${Array.from({ length: day - 27 }, (_, i) => String(28 + i)).join(',')};BYSETPOS=-1`;

/** `start` is the first due day, YYYY-MM-DD. */
export function toRrule({ repeat, every, until }: RepeatSpec, start: string): string {
  const day = Number(start.slice(8, 10));
  const base = { daily: 'FREQ=DAILY', weekdays: 'FREQ=WEEKLY', weekly: 'FREQ=WEEKLY', monthly: 'FREQ=MONTHLY', yearly: 'FREQ=YEARLY' }[repeat];
  return [
    base,
    repeat !== 'weekdays' && every > 1 ? `INTERVAL=${String(every)}` : '',
    repeat === 'weekdays' ? 'BYDAY=MO,TU,WE,TH,FR' : '',
    repeat === 'monthly' && day > 28 ? lastOf(day) : '',
    repeat === 'yearly' && start.slice(5) === '02-29' ? `BYMONTH=2;${lastOf(29)}` : '',
    until ? `UNTIL=${until.replaceAll('-', '')}T235959` : '',
  ].filter(Boolean).join(';');
}

/** The form's choices behind a rule, or null when the form would not have built it. */
export function fromRrule(rrule: string, start: string): RepeatSpec | null {
  const part = (name: string) => new RegExp(`(?:^|;)${name}=([^;]+)`).exec(rrule)?.[1];
  const u = /^(\d{4})(\d{2})(\d{2})T235959$/.exec(part('UNTIL') ?? '');
  const spec = { every: Number(part('INTERVAL') ?? '1'), until: u ? `${u[1] ?? ''}-${u[2] ?? ''}-${u[3] ?? ''}` : null };
  return REPEATS.map((repeat) => ({ ...spec, repeat })).find((s) => toRrule(s, start) === rrule) ?? null;
}

export function describeRrule(rrule: string, start: string): string {
  const s = fromRrule(rrule, start);
  if (!s) return t('repeat.custom', { rule: rrule });
  const text = s.repeat === 'weekdays' ? t('repeat.weekdays') : t(`repeat.every.${s.repeat}`, { n: s.every });
  return s.until ? t('repeat.until', { text, date: formatDate(`${s.until}T12:00:00`) }) : text;
}
