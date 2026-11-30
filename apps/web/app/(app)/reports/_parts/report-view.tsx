'use client';

import { Alert, EmptyState, ErrorState, Input, Select, Skeleton, Field } from '@flexa/ui';
import { BarChart3 } from 'lucide-react';
import { errorText } from '../../../../lib/catalog';
import { formatDate, relativeTime } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { keyText, label, numeric, PRESETS, valueText, type Period, type Result, type Section } from '../../../../lib/reports';
import { BarList, Funnel, type BarDatum } from '../../_dashboard/charts';

// A computed report (P11b): per section a chart of the first measure and the full table with its totals, and a line
// saying whose data it is, which period and how fresh (docs/p11-plan.md §13).

const CUSTOM = 'custom';

export function PeriodPicker({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  const preset = value && 'preset' in value ? value.preset : CUSTOM;
  const today = new Date().toISOString().slice(0, 10);
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="report-period">
      <Field label={t('report.period')}>
        <Select
          value={preset}
          onValueChange={(v) => { onChange(v === CUSTOM ? { from: today.slice(0, 8) + '01', until: today } : { preset: v as (typeof PRESETS)[number] }); }}
          options={[...PRESETS.map((p) => ({ value: p, label: t(`report.preset.${p}`) })), { value: CUSTOM, label: t('report.preset.custom') }]}
          className="w-44"
        />
      </Field>
      {value && 'from' in value ? (
        <>
          <Field label={t('report.from')}><Input type="date" value={value.from} max={value.until} onChange={(e) => { onChange({ from: e.target.value, until: value.until }); }} className="w-40" /></Field>
          <Field label={t('report.until')}><Input type="date" value={value.until} min={value.from} onChange={(e) => { onChange({ from: value.from, until: e.target.value }); }} className="w-40" /></Field>
        </>
      ) : null}
    </div>
  );
}

function meta(r: Result): string {
  const period = `${formatDate(`${r.period.from}T12:00:00Z`)} – ${formatDate(`${r.period.until}T12:00:00Z`)}`;
  const summary = r.sections.find((s) => s.source === 'summary' && s.freshAt);
  const source = summary?.freshAt ? t('report.source.summary', { time: relativeTime(summary.freshAt) }) : t('report.source.live');
  return t('report.meta', { scope: t(`report.scope.${r.scope}`), period, source: r.cached ? `${source} · ${t('report.cached')}` : source });
}

export function ReportView({ result, isError, error, onRetry }: { result: Result | undefined; isError: boolean; error: unknown; onRetry: () => void }) {
  if (isError) return <ErrorState title={errorText(error)} retryLabel={t('common.retry')} onRetry={onRetry} />;
  if (!result) return <Skeleton className="h-64 w-full" />;
  return (
    <div className="flex flex-col gap-4" data-testid="report-result">
      <p className="m-0 text-xs text-fg-muted" data-testid="report-meta">{meta(result)}</p>
      {result.sections.map((s) => <SectionCard key={s.key} s={s} currency={result.currency} />)}
    </div>
  );
}

function SectionCard({ s, currency }: { s: Section; currency: string }) {
  const title = label(s.titleKey);
  const dims = s.columns.filter((c) => c.kind === 'dimension');
  const measures = s.columns.filter((c) => c.kind === 'measure');
  const first = measures[0];
  const names = s.rows.map((r) => r.keys.map((k, i) => keyText(k, r.labels[i] ?? null, dims[i]?.type ?? 'text')).join(' · '));
  const bars: BarDatum[] = first ? s.rows.map((r, i) => ({ label: names[i] ?? '', value: numeric(r.values[0] ?? null), display: valueText(r.values[0] ?? null, first.type, currency) })) : [];
  return (
    <section className="rounded-card border border-line bg-surface p-4" aria-labelledby={`sec-${s.key}`} data-testid={`report-section-${s.key}`}>
      <h2 id={`sec-${s.key}`} className="m-0 mb-3 text-base font-semibold">{title}</h2>
      {s.unconverted > 0 ? <Alert kind="warning" className="mb-3">{t('report.unconverted', { n: s.unconverted })}</Alert> : null}
      {dims.length === 0 ? (
        <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {measures.map((m, i) => (
            <div key={m.key} className="rounded-card border border-line p-3">
              <dt className="text-xs text-fg-muted">{label(m.labelKey)}</dt>
              <dd className="m-0 font-display text-2xl font-bold tabular-nums">{valueText(s.totals[i] ?? null, m.type, currency)}</dd>
            </div>
          ))}
        </dl>
      ) : s.rows.length === 0 ? (
        <EmptyState icon={BarChart3} title={t('report.noData')} description={t('report.noDataBody')} />
      ) : (
        <>
          {first ? (
            <div className="mb-4">
              <p className="m-0 mb-2 text-xs font-medium text-fg-muted">{label(first.labelKey)}</p>
              {s.chart === 'funnel' ? <Funnel title={title} data={bars} /> : <BarList title={title} data={bars} />}
            </div>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm" data-testid={`report-table-${s.key}`}>
              <caption className="sr-only">{t('report.table', { title })}</caption>
              <thead>
                <tr className="border-b border-line text-left text-xs text-fg-muted">
                  {s.columns.map((c) => <th key={c.key} scope="col" className={c.kind === 'measure' ? 'px-2 py-1.5 text-right font-medium' : 'px-2 py-1.5 font-medium'}>{label(c.labelKey)}</th>)}
                </tr>
              </thead>
              <tbody>
                {s.rows.map((r, i) => (
                  <tr key={r.keys.join('|') || String(i)} className="border-b border-line last:border-0">
                    {r.keys.map((k, j) => <td key={`k${String(j)}`} className="px-2 py-1.5">{keyText(k, r.labels[j] ?? null, dims[j]?.type ?? 'text')}</td>)}
                    {r.values.map((v, j) => <td key={`v${String(j)}`} className="px-2 py-1.5 text-right tabular-nums">{valueText(v, measures[j]?.type ?? 'number', currency)}</td>)}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-line font-semibold">
                  <th scope="row" colSpan={dims.length} className="px-2 py-1.5 text-left">{t('report.total')}</th>
                  {s.totals.map((v, j) => <td key={`t${String(j)}`} className="px-2 py-1.5 text-right tabular-nums">{valueText(v, measures[j]?.type ?? 'number', currency)}</td>)}
                </tr>
              </tfoot>
            </table>
          </div>
          {s.truncated ? <p className="m-0 mt-2 text-xs text-fg-muted">{t('report.truncated')}</p> : null}
        </>
      )}
    </section>
  );
}
