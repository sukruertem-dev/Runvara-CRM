'use client';

import { Alert, Button, Checkbox, EmptyState, Field, Input, Select, Skeleton } from '@flexa/ui';
import { ArrowLeft, BarChart3, Play, PlugZap, Save } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useApp } from '../../../../lib/app-context';
import { errorText } from '../../../../lib/catalog';
import { t } from '../../../../lib/i18n';
import { label, useReportCatalog, useRunReport, useSavedReport, type Catalog, type Period, type Query } from '../../../../lib/reports';
import { PageContainer } from '../../../_components/app-shell';
import { ExportMenu, SaveDialog } from '../_parts/report-actions';
import { PeriodPicker, ReportView } from '../_parts/report-view';

// The report builder (docs/p11-plan.md §8, §13): data set, measures, up to two groupings, the date the period
// applies to and an RQL filter. The result is the caller's own; it can be saved, scheduled and exported.

const NONE = '-';
type Interval = 'day' | 'week' | 'month';
interface Group { field: string; interval: Interval }

export default function BuilderPage() {
  return <Suspense fallback={null}><Builder /></Suspense>;
}

function Builder() {
  const { nav } = useApp();
  const catalog = useReportCatalog();
  const savedId = useSearchParams().get('saved');
  if (!nav) return null;
  if (!nav.menu.some((m) => m.id === 'reports')) return <PageContainer><EmptyState icon={PlugZap} title={t('settings.moduleOff')} description={t('settings.moduleOffBody')} /></PageContainer>;
  if (catalog.isError) return <PageContainer><Alert kind="error">{errorText(catalog.error)}</Alert></PageContainer>;
  if (!catalog.data) return <PageContainer><Skeleton className="h-64 w-full" /></PageContainer>;
  return savedId ? <FromSaved id={savedId} catalog={catalog.data} /> : <Form catalog={catalog.data} />;
}

function FromSaved({ id, catalog }: { id: string; catalog: Catalog }) {
  const saved = useSavedReport(id);
  if (saved.isError) return <PageContainer><Alert kind="error">{errorText(saved.error)}</Alert></PageContainer>;
  if (!saved.data) return <PageContainer><Skeleton className="h-64 w-full" /></PageContainer>;
  const def = saved.data.definition;
  return def.kind === 'query' ? <Form catalog={catalog} initial={def.query} existing={saved.data} /> : <Form catalog={catalog} />;
}

function Form({ catalog, initial, existing }: { catalog: Catalog; initial?: Query; existing?: Parameters<typeof SaveDialog>[0]['existing'] }) {
  const router = useRouter();
  const first = catalog.datasets[0];
  const [dataset, setDataset] = useState<string>(initial?.dataset ?? first?.key ?? 'tasks');
  const ds = catalog.datasets.find((d) => d.key === dataset) ?? first;
  const [measures, setMeasures] = useState<string[]>(initial?.measures ?? (ds?.measures[0] ? [ds.measures[0].key] : []));
  const toGroup = (g: { field: string; interval?: Interval | undefined } | undefined): Group | null => (g ? { field: g.field, interval: g.interval ?? 'week' } : null);
  const [g1, setG1] = useState<Group | null>(toGroup(initial?.groupBy?.[0]));
  const [g2, setG2] = useState<Group | null>(toGroup(initial?.groupBy?.[1]));
  const [dateField, setDateField] = useState<string>(initial?.dateField ?? ds?.defaultDateField ?? 'created');
  const [filter, setFilter] = useState(initial?.filter ?? '');
  const [period, setPeriod] = useState<Period>(initial?.period ?? { preset: 'last30' });
  const [saving, setSaving] = useState(false);
  const run = useRunReport();

  /** Another data set: its own measures, dates and groupings. */
  const changeDataset = (key: string) => {
    const next = catalog.datasets.find((d) => d.key === key);
    if (!next) return;
    setDataset(key);
    setMeasures(next.measures[0] ? [next.measures[0].key] : []);
    setG1(null);
    setG2(null);
    setDateField(next.defaultDateField);
    setFilter('');
  };

  if (!ds) return <PageContainer><EmptyState icon={BarChart3} title={t('report.noReady')} description={t('report.noReadyBody')} /></PageContainer>;
  const isDate = (f: string) => ds.dateFields.includes(f);
  const groupBy = [g1, g2].filter((g): g is Group => g !== null).map((g) => (isDate(g.field) ? { field: g.field, interval: g.interval } : { field: g.field }));
  const query: Query = { dataset: dataset as Query['dataset'], measures, groupBy, dateField, period, ...(filter.trim() ? { filter: filter.trim() } : {}), limit: 200 };
  const dimOptions = [{ value: NONE, label: t('report.builder.none') }, ...ds.dimensions.map((d) => ({ value: d.key, label: label(d.labelKey, d.key) }))];
  const toggle = (key: string, on: boolean) => { setMeasures(on ? [...measures, key].slice(0, 6) : measures.filter((m) => m !== key)); };

  return (
    <PageContainer wide>
      <Link href={existing ? `/reports/saved/${existing.id}` : '/reports'} className="mb-3 inline-flex items-center gap-1 text-sm text-fg-muted hover:text-fg"><ArrowLeft aria-hidden size={14} />{existing ? existing.name : t('report.back')}</Link>
      <h1 className="m-0 font-display text-xl font-bold">{t('report.builder.title')}</h1>
      <p className="m-0 mb-4 mt-1 text-sm text-fg-muted">{t('report.builder.lead')}</p>
      <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
        <form className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4" onSubmit={(e) => { e.preventDefault(); run.mutate(query); }} data-testid="report-builder">
          <Field label={t('report.builder.dataset')}>
            <Select value={dataset} onValueChange={changeDataset} options={catalog.datasets.map((d) => ({ value: d.key, label: label(d.labelKey) }))} />
          </Field>
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{t('report.builder.measures')}</legend>
            {ds.measures.map((m) => (
              <label key={m.key} className="flex items-center gap-2 text-sm">
                <Checkbox checked={measures.includes(m.key)} disabled={!measures.includes(m.key) && measures.length >= 6} onCheckedChange={(v) => { toggle(m.key, v === true); }} data-testid={`report-measure-${m.key}`} />
                {label(m.labelKey, m.key)}
              </label>
            ))}
            <p className="m-0 text-xs text-fg-muted">{t('report.builder.measuresHint')}</p>
          </fieldset>
          <GroupPicker title={t('report.builder.groupBy')} value={g1} onChange={(g) => { setG1(g); if (!g) setG2(null); }} options={dimOptions} isDate={isDate} testId="report-group1" />
          {g1 ? <GroupPicker title={t('report.builder.groupBy2')} value={g2} onChange={setG2} options={dimOptions.filter((o) => o.value !== g1.field)} isDate={isDate} testId="report-group2" /> : null}
          <Field label={t('report.builder.dateField')}>
            <Select value={dateField} onValueChange={setDateField} options={ds.dateFields.map((f) => ({ value: f, label: label(`report.dim.${f}`, f) }))} />
          </Field>
          <PeriodPicker value={period} onChange={setPeriod} />
          <Field label={t('report.builder.filter')} hint={t('report.builder.filterHint', { fields: ds.filterFields.map((f) => f.key).join(', ') })}>
            <Input value={filter} onChange={(e) => { setFilter(e.target.value); }} maxLength={2000} className="font-mono text-xs" data-testid="report-filter" />
          </Field>
          <Button type="submit" disabled={measures.length === 0 || run.isPending} data-testid="report-run"><Play aria-hidden size={16} />{t('report.builder.run')}</Button>
        </form>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={measures.length === 0} onClick={() => { setSaving(true); }} data-testid="report-save"><Save aria-hidden size={16} />{t('report.save')}</Button>
            {catalog.canExport ? <ExportMenu source={{ kind: 'query', query }} /> : null}
          </div>
          {run.isIdle ? <EmptyState icon={BarChart3} title={t('report.builder.empty')} description={t('report.builder.emptyBody')} />
            : <ReportView result={run.data} isError={run.isError} error={run.error} onRetry={() => { run.mutate(query); }} />}
        </div>
      </div>
      {saving ? <SaveDialog definition={{ kind: 'query', query }} existing={existing} onClose={() => { setSaving(false); }} onSaved={(s) => { router.push(`/reports/saved/${s.id}`); }} /> : null}
    </PageContainer>
  );
}

function GroupPicker({ title, value, onChange, options, isDate, testId }: {
  title: string; value: Group | null; onChange: (g: Group | null) => void; options: { value: string; label: string }[]; isDate: (f: string) => boolean; testId: string;
}) {
  return (
    <div className="flex flex-wrap gap-2" data-testid={testId}>
      <Field label={title} className="min-w-0 flex-1">
        <Select value={value?.field ?? NONE} onValueChange={(v) => { onChange(v === NONE ? null : { field: v, interval: value?.interval ?? 'week' }); }} options={options} />
      </Field>
      {value && isDate(value.field) ? (
        <Field label={t('report.builder.interval')} className="w-28">
          <Select value={value.interval} onValueChange={(v) => { onChange({ ...value, interval: v as Interval }); }} options={(['day', 'week', 'month'] as const).map((i) => ({ value: i, label: t(`report.builder.interval.${i}`) }))} />
        </Field>
      ) : null}
    </div>
  );
}
