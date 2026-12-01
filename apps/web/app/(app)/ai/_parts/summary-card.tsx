'use client';

import { Badge, Button, ErrorState, Skeleton, useToast } from '@flexa/ui';
import { RefreshCw, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useMakeSummary, useSummary } from '../../../../lib/ai';
import { errorText } from '../../../../lib/catalog';
import { formatTime } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { Figures, Narrative, Sources } from './result';

/** "Günün Özeti" (AIS-07): today's summary, or a button to make it; on the home page compact, on /ai in full. */
export function SummaryCard({ compact = false }: { compact?: boolean }) {
  const summary = useSummary();
  const make = useMakeSummary();
  const { toast } = useToast();
  const run = (refresh: boolean) => { make.mutateAsync(refresh).catch((e: unknown) => { toast({ kind: 'error', title: errorText(e) }); }); };
  const s = summary.data;
  return (
    <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" aria-labelledby="ai-summary-title" data-testid="ai-summary-card">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="ai-summary-title" className="m-0 flex min-w-0 flex-1 items-center gap-2 text-base font-semibold">
          <Sparkles aria-hidden size={16} />{t('ai.summary.card')}
          {s ? <Badge tone="neutral">{t(`ai.template.${s.template}`)}</Badge> : null}
        </h2>
        {s ? <span className="text-xs text-fg-muted">{t('ai.summary.made', { time: formatTime(s.updatedAt) })}</span> : null}
        {s ? (
          <Button variant="secondary" size="sm" icon={<RefreshCw aria-hidden size={14} />} loading={make.isPending} onClick={() => { run(true); }} data-testid="ai-summary-refresh">
            {t('ai.summary.refresh')}
          </Button>
        ) : null}
      </div>
      {summary.isError ? (
        <ErrorState title={errorText(summary.error)} retryLabel={t('common.retry')} onRetry={() => { void summary.refetch(); }} />
      ) : summary.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : !s ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-sm text-fg-muted">{t('ai.summary.none')}</p>
          <Button loading={make.isPending} onClick={() => { run(false); }} data-testid="ai-summary-make">{t('ai.summary.make')}</Button>
        </div>
      ) : (
        <>
          <Figures result={s.result} />
          <Narrative result={s.result} {...(compact ? { limit: 3 } : {})} />
          {compact ? <Link href="/ai" className="text-sm font-medium">{t('ai.summary.open')}</Link> : <Sources result={s.result} />}
        </>
      )}
    </section>
  );
}
