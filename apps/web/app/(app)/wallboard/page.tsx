'use client';

import { Badge, Button, EmptyState, ErrorState, Skeleton, useToast } from '@flexa/ui';
import { Ear, Headset, MessageSquareQuote, PhoneCall } from 'lucide-react';
import { useApp } from '../../../lib/app-context';
import { useAgentBoard, useMonitor, type Board } from '../../../lib/call-center';
import { errorText } from '../../../lib/catalog';
import { dateTime, formatNumber } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { useWallboardQueues, type Queues as QueueList } from '../../../lib/manager';
import { PageContainer } from '../../_components/app-shell';

// Live board (CC-10, CC-13, CC-14; docs/p10-plan.md §9, §12, docs/p11-plan.md §20): today's queues and the agents the
// viewer may watch (A32 scope), their state and live call. With the live monitoring policy on, a supervisor joins a
// call; the agent is told. Queue figures use the call report's definitions and the tenant's thresholds.

const TONE = { ready: 'success', on_call: 'warning', wrap_up: 'info', break: 'neutral', offline: 'neutral' } as const;
const ICON = { listen: Ear, whisper: MessageSquareQuote, barge: PhoneCall } as const;

export default function WallboardPage() {
  const { can } = useApp();
  const allowed = can('call_center.wallboard.view') || can('call_center.monitor.listen');
  const board = useAgentBoard();
  return (
    <PageContainer>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <h1 className="m-0 flex-1 font-display text-xl font-bold">{t('cc.board.title')}</h1>
        <p className="m-0 text-sm text-fg-muted">{t('cc.board.lead')}</p>
      </div>
      {allowed ? <Queues /> : null}
      {!allowed ? <EmptyState icon={Headset} title={t('cc.board.title')} description={t('error.FORBIDDEN')} />
        : board.isError ? <ErrorState title={errorText(board.error)} retryLabel={t('common.retry')} onRetry={() => { void board.refetch(); }} />
          : !board.data ? <Skeleton className="h-48 w-full" />
            : board.data.data.length === 0 ? <EmptyState icon={Headset} title={t('cc.board.empty')} description={t('cc.board.emptyBody')} /> : <Agents board={board.data} />}
    </PageContainer>
  );
}

function Queues() {
  const q = useWallboardQueues();
  if (q.isError) return <ErrorState title={errorText(q.error)} retryLabel={t('common.retry')} onRetry={() => { void q.refetch(); }} />;
  if (!q.data) return <Skeleton className="mb-4 h-32 w-full" />;
  return (
    <section aria-labelledby="queues-title" className="mb-6">
      <h2 id="queues-title" className="m-0 text-base font-semibold">{t('cc.q.title')}</h2>
      <p className="m-0 mb-2 text-xs text-fg-muted">{t('cc.q.lead', { threshold: String(q.data.thresholdSeconds) })}</p>
      {q.data.data.length === 0 ? <p className="m-0 text-sm text-fg-muted">{t('cc.q.empty')}</p> : <QueueCards data={q.data} />}
    </section>
  );
}

function QueueCards({ data }: { data: QueueList }) {
  const pct = (v: number | null) => (v === null ? '–' : formatNumber(v / 100, { style: 'percent', maximumFractionDigits: 1 }));
  const sec = (v: number | null) => (v === null ? '–' : t('cc.q.sec', { n: formatNumber(v, { maximumFractionDigits: 0 }) }));
  return (
    <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2 xl:grid-cols-3" data-testid="queue-board">
      {data.data.map((q) => (
        <li key={q.id} className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3" data-testid="queue-card">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-semibold">{q.name}</span>
            {q.team ? <Badge tone="neutral">{q.team.displayName}</Badge> : null}
          </div>
          <dl className="m-0 grid grid-cols-3 gap-x-3 gap-y-1 text-sm">
            <div><dt className="text-xs text-fg-muted">{t('cc.q.waiting')}</dt><dd className={q.waiting > 0 ? 'm-0 text-lg font-semibold tabular-nums text-warning' : 'm-0 text-lg font-semibold tabular-nums'}>{q.waiting}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.longest')}</dt><dd className="m-0 tabular-nums">{sec(q.longestWaitSec)}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.sl')}</dt><dd className="m-0 font-semibold tabular-nums" data-testid="queue-sl">{pct(q.serviceLevel)}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.offered')}</dt><dd className="m-0 tabular-nums">{q.offered}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.answered')}</dt><dd className="m-0 tabular-nums">{q.answered}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.abandonRate')}</dt><dd className="m-0 tabular-nums">{pct(q.abandonRate)}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.abandoned')}</dt><dd className="m-0 tabular-nums">{q.abandoned}</dd></div>
            <div><dt className="text-xs text-fg-muted">{t('cc.q.asa')}</dt><dd className="m-0 tabular-nums">{sec(q.asaSec)}</dd></div>
          </dl>
          <p className="m-0 border-t border-line pt-2 text-xs text-fg-muted">{t('cc.q.agents', { ready: String(q.agents.ready), onCall: String(q.agents.onCall), wrapUp: String(q.agents.wrapUp), onBreak: String(q.agents.onBreak) })}</p>
        </li>
      ))}
    </ul>
  );
}

function Agents({ board }: { board: Board }) {
  const monitor = useMonitor();
  const { toast } = useToast();
  return (
    <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2 xl:grid-cols-3" data-testid="agent-board">
      {board.data.map((a) => (
        <li key={a.user.id} className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3" data-testid="agent-card">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-semibold">{a.user.displayName}</span>
            <Badge tone={TONE[a.state]}>{a.state === 'break' && a.reason ? `${t('cc.state.break')} · ${a.reason}` : t(`cc.state.${a.state}`)}</Badge>
          </div>
          <p className="m-0 text-xs text-fg-muted">{t('cc.board.since', { when: dateTime(a.since) })}</p>
          {a.call ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
              <span className="flex-1 text-sm">{t(a.call.direction === 'in' ? 'call.incoming' : 'call.outgoing')} · {t(`call.status.${a.call.status}`)}</span>
              {a.call.monitoredBy.length > 0 ? <Badge tone="info">{t('cc.board.monitoredBy', { names: a.call.monitoredBy.map((m) => m.displayName).join(', ') })}</Badge> : null}
              {a.call.status === 'answered' || a.call.status === 'held' ? board.monitorModes.map((mode) => {
                const Icon = ICON[mode];
                return (
                  <Button key={mode} size="sm" variant="secondary" loading={monitor.isPending} data-testid={`monitor-${mode}`}
                    onClick={() => {
                      const id = a.call?.id;
                      if (!id) return;
                      monitor.mutateAsync({ callId: id, mode }).then(() => { toast({ kind: 'success', title: t(`cc.board.joined.${mode}`) }); }, (e: unknown) => { toast({ kind: 'error', title: errorText(e) }); });
                    }}>
                    <Icon aria-hidden size={14} />{t(`cc.board.mode.${mode}`)}
                  </Button>
                );
              }) : null}
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
