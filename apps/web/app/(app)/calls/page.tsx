'use client';

import { Badge, Button, EmptyState, ErrorState, SegmentedControl, Skeleton } from '@flexa/ui';
import { PhoneIncoming, PhoneOutgoing } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { dateTime } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { useCalls } from '../../../lib/telephony';
import { PageContainer } from '../../_components/app-shell';

// Calls (CC-08): the caller's own, their team's or all, live; the customer shows only to whoever may read the record.

const mmss = (sec: number | null): string => (sec === null ? '—' : `${String(Math.floor(sec / 60))}:${String(sec % 60).padStart(2, '0')}`);

export default function CallsPage() {
  const [mine, setMine] = useState<'mine' | 'all'>('mine');
  const list = useCalls({ mine: mine === 'mine' });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <PageContainer>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="m-0 flex-1 font-display text-xl font-bold">{t('call.title')}</h1>
        <SegmentedControl label={t('call.scope')} value={mine} onValueChange={setMine} options={[{ value: 'mine', label: t('call.mine') }, { value: 'all', label: t('call.all') }]} />
      </div>
      {list.isError ? <ErrorState title={t('common.loadError')} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} />
        : !list.data ? <Skeleton className="h-48 w-full" />
          : rows.length === 0 ? <EmptyState icon={PhoneIncoming} title={t('call.empty')} description={t('call.emptyBody')} /> : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="call-list">
              {rows.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface p-3">
                  {c.direction === 'in' ? <PhoneIncoming aria-hidden size={18} className="text-fg-muted" /> : <PhoneOutgoing aria-hidden size={18} className="text-fg-muted" />}
                  <span className="sr-only">{t(c.direction === 'in' ? 'call.incoming' : 'call.outgoing')}</span>
                  <div className="min-w-48 flex-1">
                    <p className="m-0 font-semibold">
                      {c.related ? <Link href={`/crm/${c.related.type}/${c.related.id}`}>{c.related.name}</Link> : <span className="font-mono">{c.direction === 'in' ? c.from : c.to}</span>}
                    </p>
                    <p className="m-0 mt-0.5 text-xs text-fg-muted">{[c.ringingAt ? dateTime(c.ringingAt) : null, c.agent?.displayName, c.queue?.name].filter(Boolean).join(' · ')}</p>
                  </div>
                  <span className="tabular-nums text-sm" title={t('call.talk')}>{mmss(c.talkSec)}</span>
                  <Badge tone={c.status === 'ended' ? (c.cause === 'completed' ? 'success' : 'neutral') : 'warning'}>
                    {c.status === 'ended' && c.cause ? t(`call.cause.${c.cause}`) : t(`call.status.${c.status}`)}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
      {list.hasNextPage ? <Button className="mt-3" variant="secondary" onClick={() => { void list.fetchNextPage(); }}>{t('quote.more')}</Button> : null}
    </PageContainer>
  );
}
