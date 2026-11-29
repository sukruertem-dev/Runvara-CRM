'use client';

import { Badge, Button, EmptyState, ErrorState, SegmentedControl, Skeleton, useToast } from '@flexa/ui';
import { PhoneIncoming, PhoneOutgoing, Play } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useApp } from '../../../lib/app-context';
import { listenUrl, useRecordings } from '../../../lib/call-center';
import { errorText } from '../../../lib/catalog';
import { dateTime } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { useCalls } from '../../../lib/telephony';
import { PageContainer } from '../../_components/app-shell';

// Calls (CC-08): the caller's own, their team's or all, live; the customer shows only to whoever may read the record.
// P10b: the outcome code, recordings for whoever may listen (A30), and the way to callbacks.

const mmss = (sec: number | null): string => (sec === null ? '—' : `${String(Math.floor(sec / 60))}:${String(sec % 60).padStart(2, '0')}`);

export default function CallsPage() {
  const { can } = useApp();
  const [mine, setMine] = useState<'mine' | 'all'>('mine');
  const list = useCalls({ mine: mine === 'mine' });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  const listen = can('call_center.recording.listen');
  return (
    <PageContainer>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="m-0 flex-1 font-display text-xl font-bold">{t('call.title')}</h1>
        {can('call_center.callback.manage') ? <Link href="/calls/callbacks" className="text-sm font-medium">{t('cc.callbacks')}</Link> : null}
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
                    <p className="m-0 mt-0.5 text-xs text-fg-muted">
                      {[c.ringingAt ? dateTime(c.ringingAt) : null, c.agent?.displayName, c.queue?.name, c.source === 'manual' ? t('cc.source.manual') : c.source === 'reconciliation' ? t('cc.source.reconciliation') : null].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  {c.wrapUp ? <Badge tone="accent" data-testid="call-outcome">{c.wrapUp.label}</Badge> : null}
                  <span className="tabular-nums text-sm" title={t('call.talk')}>{mmss(c.talkSec)}</span>
                  <Badge tone={c.status === 'ended' ? (c.cause === 'completed' ? 'success' : 'neutral') : 'warning'}>
                    {c.status === 'ended' && c.cause ? t(`call.cause.${c.cause}`) : t(`call.status.${c.status}`)}
                  </Badge>
                  {listen && c.status === 'ended' ? <RecordingPlayer callId={c.id} /> : null}
                </li>
              ))}
            </ul>
          )}
      {list.hasNextPage ? <Button className="mt-3" variant="secondary" onClick={() => { void list.fetchNextPage(); }}>{t('quote.more')}</Button> : null}
    </PageContainer>
  );
}

/** Recordings of a call, asked on demand; each play gets its own short-lived link (audited on the server). */
function RecordingPlayer({ callId }: { callId: string }) {
  const [open, setOpen] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const recs = useRecordings(callId, open);
  const { toast } = useToast();
  if (!open) return <Button size="sm" variant="ghost" onClick={() => { setOpen(true); }} data-testid="call-recordings">{t('cc.recordings')}</Button>;
  if (recs.isError) return <span className="text-xs text-fg-muted">{t('cc.noRecording')}</span>;
  const stored = (recs.data?.data ?? []).filter((r) => r.status === 'stored');
  if (recs.data && stored.length === 0) return <span className="text-xs text-fg-muted">{t('cc.noRecording')}</span>;
  return (
    <span className="flex w-full flex-wrap items-center gap-2">
      {stored.map((r) => (
        <Button key={r.id} size="sm" variant="secondary" data-testid="call-play"
          onClick={() => { listenUrl(r.id).then(setSrc, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); }}>
          <Play aria-hidden size={14} />{t('cc.play', { duration: mmss(r.durationSec) })}
        </Button>
      ))}
      {src ? <audio controls autoPlay src={src} className="h-8 max-w-full" aria-label={t('cc.recordings')} data-testid="call-audio" /> : null}
    </span>
  );
}
