'use client';

import { Alert, Badge, IconButton, useToast } from '@flexa/ui';
import { Sparkles, ThumbsDown, ThumbsUp } from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { useApp } from '../../../../lib/app-context';
import { sourceHref, useFeedback, type Feature, type Result } from '../../../../lib/ai';
import { errorText } from '../../../../lib/catalog';
import { t } from '../../../../lib/i18n';
import { appLink } from '../../../../lib/notifications';
import { valueText } from '../../../../lib/reports';

// One AI answer as the reader sees it (AIG-10, AIP-08): the engine's figures first, then the narrative labelled as
// written by AI (or the reason there is none), then the records it rests on. A suggestion is marked as one.

type Item = Result['packet']['items'][number];
const ITEM_TYPES = ['task', 'note', 'opportunity', 'person', 'target'] as const;
const SECTIONS = ['priorities', 'risks', 'wins', 'next', 'summary', 'completed', 'pending', 'notes', 'sales', 'calls', 'suggestions', 'answer', 'what_happened', 'open_points', 'suggested_actions'] as const;
/** Sections whose items are suggestions, marked as such. */
const SUGGESTION_SECTIONS = new Set(['suggestions', 'suggested_actions']);
const known = <K extends string>(list: readonly K[], v: string): v is K => (list as readonly string[]).includes(v);
const sectionTitle = (key: string): string => (known(SECTIONS, key) ? t(`ai.section.${key}`) : key);

export function Figures({ result }: { result: Result }) {
  const { tenant } = useApp();
  const currency = tenant?.currency ?? 'TRY';
  if (result.packet.metrics.length === 0) return null;
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4" aria-label={t('ai.fromEngine')} data-testid="ai-figures">
      {result.packet.metrics.map((m) => (
        <div key={m.key} className="rounded-card border border-line bg-surface px-3 py-2" data-testid={`ai-metric-${m.key}`}>
          <dt className="m-0 text-xs text-fg-muted">{m.label}</dt>
          <dd className="m-0 font-display text-lg font-bold tabular-nums">{valueText(m.value, m.unit ?? 'count', currency)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** `action`: an extra control next to each suggested step (the record summary's "make a task"). */
export function Narrative({ result, limit, action }: { result: Result; limit?: number; action?: (text: string) => ReactNode }) {
  if (result.narrative === null) {
    return <div data-testid="ai-fallback" aria-live="polite"><Alert kind="info">{t('ai.fallback', { reason: t(`ai.reason.${result.fallback ?? 'unavailable'}`) })}</Alert></div>;
  }
  const sections = result.narrative.sections;
  return (
    <div className="flex flex-col gap-3" data-testid="ai-narrative" aria-live="polite">
      <p className="m-0 inline-flex items-center gap-1.5 text-xs font-medium text-fg-muted">
        <Sparkles aria-hidden size={14} />{t('ai.generated')}
      </p>
      {sections.map((s) => (
        <section key={s.key} aria-label={sectionTitle(s.key)}>
          <h3 className="m-0 mb-1 flex items-center gap-2 text-sm font-semibold">
            {sectionTitle(s.key)}
            {SUGGESTION_SECTIONS.has(s.key) ? <Badge tone="accent">{t('ai.suggestion')}</Badge> : null}
          </h3>
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm">
            {(limit === undefined ? s.items : s.items.slice(0, limit)).map((i, n) => (
              <li key={n}>{i.text}{action && SUGGESTION_SECTIONS.has(s.key) ? <span className="ml-2">{action(i.text)}</span> : null}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function itemLabel(i: Item): string {
  return known(ITEM_TYPES, i.type) ? t(`ai.item.${i.type}`) : t('ai.item.other');
}

export function Sources({ result }: { result: Result }) {
  const items = result.packet.items;
  return (
    <details className="rounded-card border border-line bg-surface px-3 py-2 text-sm" data-testid="ai-sources">
      <summary className="cursor-pointer font-medium">{items.length ? t('ai.sources', { count: items.length }) : t('ai.sourcesNone')}</summary>
      <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
        {items.map((i) => {
          const href = appLink(sourceHref(i));
          return (
            <li key={i.id} className="flex min-w-0 items-baseline gap-2">
              <Badge tone="outline">{itemLabel(i)}</Badge>
              {href ? <Link href={href} className="truncate">{i.title}</Link> : <span className="truncate">{i.title}</span>}
            </li>
          );
        })}
      </ul>
      {result.packet.truncated > 0 ? <p className="m-0 mt-2 text-xs text-fg-muted">{t('ai.truncated', { count: result.packet.truncated })}</p> : null}
    </details>
  );
}

/** AI15: was this answer useful? One vote per answer on this screen. */
export function Feedback({ feature, targetId }: { feature: Feature; targetId: string | null }) {
  const send = useFeedback();
  const { toast } = useToast();
  const [done, setDone] = useState(false);
  const vote = (rating: 'up' | 'down') => {
    send.mutateAsync({ feature, targetId, rating }).then(() => { setDone(true); toast({ kind: 'success', title: t('ai.feedback.thanks') }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); });
  };
  return (
    <div className="flex items-center gap-1 text-xs text-fg-muted" data-testid="ai-feedback">
      <span>{t('ai.feedback.label')}</span>
      <IconButton size="sm" label={t('ai.feedback.up')} disabled={done || send.isPending} onClick={() => { vote('up'); }}><ThumbsUp aria-hidden size={14} /></IconButton>
      <IconButton size="sm" label={t('ai.feedback.down')} disabled={done || send.isPending} onClick={() => { vote('down'); }}><ThumbsDown aria-hidden size={14} /></IconButton>
    </div>
  );
}
