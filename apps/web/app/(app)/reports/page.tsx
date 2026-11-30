'use client';

import { Badge, Button, EmptyState, ErrorState, Skeleton } from '@flexa/ui';
import { BarChart3, CalendarClock, FileBarChart, PlugZap, Users } from 'lucide-react';
import Link from 'next/link';
import { useApp } from '../../../lib/app-context';
import { t } from '../../../lib/i18n';
import { label, useReportCatalog, useSavedReports, type Catalog } from '../../../lib/reports';
import { PageContainer } from '../../_components/app-shell';

// Reports (P11b, docs/p11-plan.md §13): the ready reports the caller has (modules, segments), their saved and the
// shared reports, and the builder. Every number inside is computed with the viewer's own rights.

const GROUPS = ['work', 'b2b', 'b2c', 'calls', 'common'] as const;

export default function ReportsPage() {
  const { nav } = useApp();
  const on = nav?.menu.some((m) => m.id === 'reports') ?? false;
  const catalog = useReportCatalog();
  const saved = useSavedReports();
  if (!nav) return null;
  if (!on) return <PageContainer><h1 className="sr-only">{t('report.title')}</h1><EmptyState icon={PlugZap} title={t('settings.moduleOff')} description={t('settings.moduleOffBody')} /></PageContainer>;
  return (
    <PageContainer wide>
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 font-display text-xl font-bold">{t('report.title')}</h1>
          <p className="m-0 mt-1 text-sm text-fg-muted">{t('report.lead')}</p>
        </div>
        {catalog.data?.canBuild ? <Button asChild data-testid="report-new"><Link href="/reports/builder">{t('report.new')}</Link></Button> : null}
      </div>
      {catalog.isError ? (
        <ErrorState title={t('common.loadError')} retryLabel={t('common.retry')} onRetry={() => { void catalog.refetch(); }} />
      ) : !catalog.data ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="flex flex-col gap-6">
          <p className="m-0 inline-flex items-center gap-1.5 text-sm text-fg-muted" data-testid="report-scope"><Users aria-hidden size={14} />{t(`report.scope.${catalog.data.scope}`)}</p>
          <SavedList saved={saved} />
          <Ready catalog={catalog.data} />
        </div>
      )}
    </PageContainer>
  );
}

function SavedList({ saved }: { saved: ReturnType<typeof useSavedReports> }) {
  const list = saved.data?.data ?? [];
  return (
      <section aria-labelledby="saved-h">
        <h2 id="saved-h" className="m-0 mb-2 text-base font-semibold">{t('report.saved')}</h2>
        {saved.isError ? <ErrorState title={t('common.loadError')} retryLabel={t('common.retry')} onRetry={() => { void saved.refetch(); }} />
          : !saved.data ? <Skeleton className="h-16 w-full" />
            : list.length === 0 ? <p className="m-0 text-sm text-fg-muted">{t('report.savedEmpty')} · {t('report.savedEmptyBody')}</p> : (
              <ul className="m-0 grid list-none gap-2 p-0 md:grid-cols-2" data-testid="report-saved-list">
                {list.map((r) => (
                  <li key={r.id}>
                    <Link href={`/reports/saved/${r.id}`} className="flex items-start gap-3 rounded-card border border-line bg-surface p-3 hover:bg-subtle">
                      <FileBarChart aria-hidden size={18} className="mt-0.5 text-fg-muted" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{r.name}</span>
                        <span className="block text-xs text-fg-muted">{t('report.owner', { name: r.owner.displayName })}</span>
                      </span>
                      <Badge tone={r.visibility === 'shared' ? 'info' : 'neutral'}>{t(r.visibility === 'shared' ? 'report.shared' : 'report.private')}</Badge>
                      {r.schedule?.active ? <Badge tone="neutral" icon={CalendarClock}>{t('report.scheduled')}</Badge> : null}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
      </section>
  );
}

function Ready({ catalog }: { catalog: Catalog }) {
  if (catalog.ready.length === 0) return <EmptyState icon={BarChart3} title={t('report.noReady')} description={t('report.noReadyBody')} />;
  return (
    <section aria-labelledby="ready-h" className="flex flex-col gap-4">
      <h2 id="ready-h" className="m-0 text-base font-semibold">{t('report.ready')}</h2>
      {GROUPS.map((g) => {
        const items = catalog.ready.filter((r) => r.group === g);
        if (items.length === 0) return null;
        return (
          <div key={g}>
            <h3 className="m-0 mb-2 text-sm font-semibold text-fg-muted">{t(`report.group.${g}`)}</h3>
            <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2 lg:grid-cols-3" data-testid={`report-group-${g}`}>
              {items.map((r) => (
                <li key={r.key}>
                  <Link href={`/reports/ready/${r.key}`} className="block h-full rounded-card border border-line bg-surface p-3 hover:bg-subtle" data-testid={`report-ready-${r.key}`}>
                    <span className="block font-medium">{label(r.titleKey)}</span>
                    <span className="block text-xs text-fg-muted">{label(r.descriptionKey)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
