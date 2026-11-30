'use client';

import { Button, EmptyState } from '@flexa/ui';
import { ArrowLeft, PlugZap, Save } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { useApp } from '../../../../../lib/app-context';
import { t } from '../../../../../lib/i18n';
import { label, useReadyReport, useReportCatalog, type Period } from '../../../../../lib/reports';
import { PageContainer } from '../../../../_components/app-shell';
import { ExportMenu, SaveDialog } from '../../_parts/report-actions';
import { PeriodPicker, ReportView } from '../../_parts/report-view';

// A ready report (docs/p11-plan.md §9) for a period, with the caller's scope; savable and exportable.

export default function ReadyReportPage() {
  const { key } = useParams<{ key: string }>();
  const router = useRouter();
  const { nav } = useApp();
  const catalog = useReportCatalog();
  const [period, setPeriod] = useState<Period>({ preset: 'last30' });
  const report = useReadyReport(key, period);
  const [saving, setSaving] = useState(false);
  const meta = catalog.data?.ready.find((r) => r.key === key);
  if (!nav) return null;
  if (!nav.menu.some((m) => m.id === 'reports')) return <PageContainer><EmptyState icon={PlugZap} title={t('settings.moduleOff')} description={t('settings.moduleOffBody')} /></PageContainer>;
  const definition = { kind: 'ready' as const, key, period: period ?? { preset: 'last30' as const } };
  return (
    <PageContainer wide>
      <Link href="/reports" className="mb-3 inline-flex items-center gap-1 text-sm text-fg-muted hover:text-fg"><ArrowLeft aria-hidden size={14} />{t('report.back')}</Link>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 font-display text-xl font-bold">{meta ? label(meta.titleKey) : label(`report.ready.${key}.title`, key)}</h1>
          {meta ? <p className="m-0 mt-1 text-sm text-fg-muted">{label(meta.descriptionKey)}</p> : null}
        </div>
        <PeriodPicker value={period} onChange={setPeriod} />
        <Button variant="secondary" onClick={() => { setSaving(true); }} data-testid="report-save"><Save aria-hidden size={16} />{t('report.save')}</Button>
        {catalog.data?.canExport ? <ExportMenu source={definition} /> : null}
      </div>
      <ReportView result={report.data} isError={report.isError} error={report.error} onRetry={() => { void report.refetch(); }} />
      {saving ? <SaveDialog definition={definition} onClose={() => { setSaving(false); }} onSaved={(s) => { router.push(`/reports/saved/${s.id}`); }} /> : null}
    </PageContainer>
  );
}
