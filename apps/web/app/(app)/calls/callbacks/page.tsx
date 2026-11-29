'use client';

import { Badge, Button, EmptyState, ErrorState, SegmentedControl, Skeleton, useToast } from '@flexa/ui';
import { PhoneForwarded } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useApp } from '../../../../lib/app-context';
import { useCallbackAction, useCallbacks, type Callback } from '../../../../lib/call-center';
import { errorText } from '../../../../lib/catalog';
import { dateTime } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { PageContainer } from '../../../_components/app-shell';

// Callbacks (CC-11, docs/p10-plan.md §10): mine, the queue (due while their owner was away, anyone may take one) and,
// for supervisors, the team's.

export default function CallbacksPage() {
  const { can } = useApp();
  const [scope, setScope] = useState<'mine' | 'queue' | 'team'>('mine');
  const list = useCallbacks(scope);
  if (!can('call_center.callback.manage')) return <PageContainer><EmptyState icon={PhoneForwarded} title={t('cc.callbacks')} description={t('error.FORBIDDEN')} /></PageContainer>;
  const options = [{ value: 'mine' as const, label: t('cc.cb.mine') }, { value: 'queue' as const, label: t('cc.cb.queue') }, { value: 'team' as const, label: t('cc.cb.team') }];
  return (
    <PageContainer>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="m-0 flex-1 font-display text-xl font-bold">{t('cc.callbacks')}</h1>
        <Link href="/calls" className="text-sm font-medium">{t('call.title')}</Link>
        <SegmentedControl label={t('call.scope')} value={scope} onValueChange={setScope} options={options} />
      </div>
      {list.isError ? <ErrorState title={errorText(list.error)} retryLabel={t('common.retry')} onRetry={() => { void list.refetch(); }} />
        : !list.data ? <Skeleton className="h-40 w-full" />
          : list.data.data.length === 0 ? <EmptyState icon={PhoneForwarded} title={t('cc.cb.empty')} description={t('cc.cb.emptyBody')} /> : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="callback-list">
              {list.data.data.map((c) => <Row key={c.id} c={c} />)}
            </ul>
          )}
    </PageContainer>
  );
}

function Row({ c }: { c: Callback }) {
  const act = useCallbackAction();
  const { toast } = useToast();
  const run = (v: Parameters<typeof act.mutateAsync>[0], done: string) => {
    act.mutateAsync(v).then(() => { toast({ kind: 'success', title: done }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); });
  };
  const overdue = new Date(c.dueAt).getTime() < Date.now();
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface p-3">
      <div className="min-w-48 flex-1">
        <p className="m-0 font-semibold">{c.related ? <Link href={`/crm/${c.related.type}/${c.related.id}`}>{c.related.name}</Link> : <span className="font-mono">{c.number}</span>}</p>
        <p className="m-0 mt-0.5 text-xs text-fg-muted">{[c.related ? c.number : null, c.owner?.displayName, c.note].filter(Boolean).join(' · ')}</p>
      </div>
      <Badge tone={overdue ? 'warning' : 'neutral'}>{dateTime(c.dueAt)}</Badge>
      {c.queuedAt ? <Badge tone="info">{t('cc.cb.queued')}</Badge> : null}
      {c.owner === null
        ? <Button size="sm" loading={act.isPending} onClick={() => { run({ id: c.id, action: 'claim' }, t('cc.cb.claimed')); }} data-testid="callback-claim">{t('cc.cb.claim')}</Button>
        : (
          <>
            <Button size="sm" loading={act.isPending} onClick={() => { run({ id: c.id, action: 'complete', outcome: 'done' }, t('cc.cb.doneSaved')); }} data-testid="callback-done">{t('cc.cb.done')}</Button>
            <Button size="sm" variant="ghost" loading={act.isPending} onClick={() => { run({ id: c.id, action: 'complete', outcome: 'canceled' }, t('cc.cb.canceledSaved')); }}>{t('cc.cb.cancel')}</Button>
          </>
        )}
    </li>
  );
}
