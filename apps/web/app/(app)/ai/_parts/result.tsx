'use client';

import { Alert, Badge } from '@flexa/ui';
import { Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useApp } from '../../../../lib/app-context';
import { sourceHref, type Result } from '../../../../lib/ai';
import { t } from '../../../../lib/i18n';
import { appLink } from '../../../../lib/notifications';
import { valueText } from '../../../../lib/reports';

// One AI answer as the reader sees it (AIG-10, AIP-08): the engine's figures first, then the narrative labelled as
// written by AI (or the reason there is none), then the records it rests on. A suggestion is marked as one.

type Item = Result['packet']['items'][number];
const ITEM_TYPES = ['task', 'note', 'opportunity', 'person', 'target'] as const;
const SECTIONS = ['priorities', 'risks', 'wins', 'next', 'summary', 'completed', 'pending', 'notes', 'sales', 'calls', 'suggestions'] as const;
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

export function Narrative({ result, limit }: { result: Result; limit?: number }) {
  if (result.narrative === null) {
    return <div data-testid="ai-fallback"><Alert kind="info">{t('ai.fallback', { reason: t(`ai.reason.${result.fallback ?? 'unavailable'}`) })}</Alert></div>;
  }
  const sections = result.narrative.sections;
  return (
    <div className="flex flex-col gap-3" data-testid="ai-narrative">
      <p className="m-0 inline-flex items-center gap-1.5 text-xs font-medium text-fg-muted">
        <Sparkles aria-hidden size={14} />{t('ai.generated')}
      </p>
      {sections.map((s) => (
        <section key={s.key} aria-label={sectionTitle(s.key)}>
          <h3 className="m-0 mb-1 flex items-center gap-2 text-sm font-semibold">
            {sectionTitle(s.key)}
            {s.key === 'suggestions' ? <Badge tone="accent">{t('ai.suggestion')}</Badge> : null}
          </h3>
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm">
            {(limit === undefined ? s.items : s.items.slice(0, limit)).map((i, n) => <li key={n}>{i.text}</li>)}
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
