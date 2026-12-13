import type { SlaTimerListResponse } from '@flexa/contracts';
import { t } from './i18n';

// What an SLA clock says now (the record header badge, P13 roadmap). The clock is the server's (sla_timers).

export type SlaTimers = (typeof SlaTimerListResponse)['_output'];
type Timer = SlaTimers['data'][number];
export type SlaTone = 'info' | 'warning' | 'danger' | 'success' | 'neutral';

/** "2 sa 5 dk" / "3 gün 4 sa" / "45 dk": the two largest units, at least a minute. */
export function spanText(minutes: number): string {
  const m = Math.max(1, Math.round(Math.abs(minutes)));
  const days = Math.floor(m / 1440);
  const hours = Math.floor((m % 1440) / 60);
  const mins = m % 60;
  if (days > 0) return hours > 0 ? t('sla.span.dh', { d: String(days), h: String(hours) }) : t('sla.span.d', { d: String(days) });
  if (hours > 0) return mins > 0 ? t('sla.span.hm', { h: String(hours), m: String(mins) }) : t('sla.span.h', { h: String(hours) });
  return t('sla.span.m', { m: String(mins) });
}

/** What one clock says now: its tone, its words and, when it has one, the moment it aims at. */
export function slaState(x: Timer, now: number): { tone: SlaTone; text: string; target: string | null } {
  const what = t(x.milestone === 'first_response' ? 'sla.milestone.first_response' : 'sla.milestone.resolution');
  if (x.state === 'met') return { tone: 'success', text: t('sla.met', { what }), target: null };
  if (x.state === 'paused') return { tone: 'neutral', text: t('sla.paused', { what, left: spanText(x.remainingMinutes ?? 0) }), target: null };
  const target = x.targetAt ? new Date(x.targetAt).getTime() : null;
  // The minute checker marks a breach within a minute or so; the badge does not wait for it.
  if (x.state === 'breached' || (target !== null && target <= now)) {
    const since = x.breachedAt ?? x.targetAt;
    return { tone: 'danger', text: since ? t('sla.breachedAgo', { what, ago: spanText((now - new Date(since).getTime()) / 60_000) }) : t('sla.breached', { what }), target: x.targetAt };
  }
  if (target === null) return { tone: 'info', text: what, target: null };
  const warn = x.warnedAt !== null || (x.warnAt !== null && new Date(x.warnAt).getTime() <= now);
  return { tone: warn ? 'warning' : 'info', text: t('sla.left', { what, left: spanText((target - now) / 60_000) }), target: x.targetAt };
}
