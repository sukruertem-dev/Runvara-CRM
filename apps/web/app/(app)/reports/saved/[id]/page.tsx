'use client';

import { Alert, Badge, Button, EmptyState, Skeleton } from '@flexa/ui';
import { ArrowLeft, CalendarClock, Pencil, PlugZap, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { useApp } from '../../../../../lib/app-context';
import { errorText } from '../../../../../lib/catalog';
import { dateTime } from '../../../../../lib/format';
import { t } from '../../../../../lib/i18n';
import { label, useReportCatalog, useSavedReport, useSavedResult } from '../../../../../lib/reports';
import { PageContainer } from '../../../../_components/app-shell';
import { DeleteDialog, ExportMenu, SaveDialog, ScheduleDialog } from '../../_parts/report-actions';
import { ReportView } from '../../_parts/report-view';

// A saved report (MGR-06): whoever opens it sees their own data; its owner (or an Admin) changes, schedules or
// deletes it.

export default function SavedReportPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { nav } = useApp();
  const catalog = useReportCatalog();
  const saved = useSavedReport(id);
  const result = useSavedResult(id, saved.isSuccess);
  const [dialog, setDialog] = useState<'rename' | 'schedule' | 'delete' | null>(null);
  if (!nav) return null;
  if (!nav.menu.some((m) => m.id === 'reports')) return <PageContainer><EmptyState icon={PlugZap} title={t('settings.moduleOff')} description={t('settings.moduleOffBody')} /></PageContainer>;
  if (saved.isError) return <PageContainer><Alert kind="error">{errorText(saved.error)}</Alert></PageContainer>;
  if (!saved.data) return <PageContainer><Skeleton className="h-64 w-full" /></PageContainer>;
  const r = saved.data;
  const def = r.definition;
  return (
    <PageContainer wide>
      <Link href="/reports" className="mb-3 inline-flex items-center gap-1 text-sm text-fg-muted hover:text-fg"><ArrowLeft aria-hidden size={14} />{t('report.back')}</Link>
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="m-0 font-display text-xl font-bold" data-testid="report-saved-name">{r.name}</h1>
          <p className="m-0 mt-1 text-sm text-fg-muted">
            {def.kind === 'ready' ? `${label(`report.ready.${def.key}.title`, def.key)} · ` : ''}{t('report.owner', { name: r.owner.displayName })}
          </p>
          {r.description ? <p className="m-0 mt-1 text-sm">{r.description}</p> : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <Badge tone={r.visibility === 'shared' ? 'info' : 'neutral'}>{t(r.visibility === 'shared' ? 'report.shared' : 'report.private')}</Badge>
            {r.schedule?.active ? <Badge tone="neutral" icon={CalendarClock}>{t('report.next', { time: dateTime(r.schedule.nextRunAt) })}</Badge> : null}
          </div>
        </div>
        {r.canEdit && def.kind === 'query' && catalog.data?.canBuild ? <Button variant="secondary" asChild><Link href={`/reports/builder?saved=${r.id}`}><Pencil aria-hidden size={16} />{t('report.builder.title')}</Link></Button> : null}
        {r.canEdit ? <Button variant="secondary" onClick={() => { setDialog('rename'); }}>{t('report.save')}</Button> : null}
        {r.canEdit && catalog.data?.canSchedule ? <Button variant="secondary" onClick={() => { setDialog('schedule'); }} data-testid="report-schedule"><CalendarClock aria-hidden size={16} />{t('report.schedule')}</Button> : null}
        {catalog.data?.canExport ? <ExportMenu source={{ kind: 'saved', id: r.id }} /> : null}
        {r.canEdit ? <Button variant="danger" onClick={() => { setDialog('delete'); }} data-testid="report-delete"><Trash2 aria-hidden size={16} />{t('report.delete')}</Button> : null}
      </div>
      <ReportView result={result.data} isError={result.isError} error={result.error} onRetry={() => { void result.refetch(); }} />
      {dialog === 'rename' ? <SaveDialog definition={def} existing={r} onClose={() => { setDialog(null); }} onSaved={() => { setDialog(null); }} /> : null}
      {dialog === 'schedule' ? <ScheduleDialog report={r} onClose={() => { setDialog(null); }} /> : null}
      {dialog === 'delete' ? <DeleteDialog report={r} onClose={() => { setDialog(null); }} onDeleted={() => { router.push('/reports'); }} /> : null}
    </PageContainer>
  );
}
