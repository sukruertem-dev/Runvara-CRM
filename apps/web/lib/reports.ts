'use client';

import type { ReportCatalog, ReportDeliveryListResponse, ReportExportRequest, ReportQuery, ReportResult, ReportScheduleInput, ReportScheduleView, SavedReportCreate, SavedReportDefinition, SavedReportListResponse, SavedReportPatch, SavedReportView, z } from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request, requestBlobPost } from './api';
import { formatDate, formatNumber } from './format';
import { t, tOptional } from './i18n';
import { saveBlob } from './transfer';

// The report engine's screens (P11b, docs/p11-plan.md §13): the catalogue, ready reports, the builder, saved and
// scheduled reports, exports. Every number comes from the API computed with the caller's own rights.

export type Catalog = z.output<typeof ReportCatalog>;
export type Result = z.output<typeof ReportResult>;
export type Section = Result['sections'][number];
export type Query = z.input<typeof ReportQuery>;
export type Period = Query['period'];
export type Saved = z.output<typeof SavedReportView>;
export type Definition = z.input<typeof SavedReportDefinition>;
export type Schedule = z.output<typeof ReportScheduleView>;
export type ScheduleInput = z.input<typeof ReportScheduleInput>;
export type ExportSource = z.input<typeof ReportExportRequest>['source'];

const KEY = ['reports'] as const;

export const useReportCatalog = () => useQuery({ queryKey: [...KEY, 'catalog'], queryFn: ({ signal }) => request<Catalog>('/v1/reports/catalog', { signal }), retry: false, staleTime: 60_000 });

const periodParams = (p: Period | undefined): string => {
  if (!p) return '';
  return 'preset' in p ? `?preset=${p.preset}` : `?from=${p.from}&until=${p.until}`;
};

export function useReadyReport(key: string, period: Period | undefined) {
  return useQuery({
    queryKey: [...KEY, 'ready', key, period],
    queryFn: ({ signal }) => request<Result>(`/v1/reports/ready/${encodeURIComponent(key)}${periodParams(period)}`, { signal }),
    retry: false,
  });
}

export const useRunReport = () => useMutation({ mutationFn: (q: Query) => request<Result>('/v1/reports/run', { method: 'POST', body: q }) });

export const useSavedReports = () => useQuery({ queryKey: [...KEY, 'saved'], queryFn: ({ signal }) => request<z.output<typeof SavedReportListResponse>>('/v1/reports/saved', { signal }), retry: false });
export const useSavedReport = (id: string) => useQuery({ queryKey: [...KEY, 'saved', id], queryFn: ({ signal }) => request<Saved>(`/v1/reports/saved/${id}`, { signal }), retry: false });
export const useSavedResult = (id: string, enabled: boolean) => useQuery({
  queryKey: [...KEY, 'saved', id, 'result'], queryFn: ({ signal }) => request<Result>(`/v1/reports/saved/${id}/result`, { signal }), retry: false, enabled,
});
export const useDeliveries = (id: string, enabled: boolean) => useQuery({
  queryKey: [...KEY, 'saved', id, 'deliveries'], queryFn: ({ signal }) => request<z.output<typeof ReportDeliveryListResponse>>(`/v1/reports/saved/${id}/deliveries`, { signal }), retry: false, enabled,
});

function useSavedWrite<V, R>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => { void qc.invalidateQueries({ queryKey: [...KEY, 'saved'] }); } });
}
export const useCreateSaved = () => useSavedWrite((v: z.input<typeof SavedReportCreate>) => request<Saved>('/v1/reports/saved', { method: 'POST', body: v }));
export const useUpdateSaved = () => useSavedWrite((v: { id: string; version: number; body: z.input<typeof SavedReportPatch> }) => request<Saved>(`/v1/reports/saved/${v.id}`, { method: 'PATCH', body: v.body, ifMatch: v.version }));
export const useDeleteSaved = () => useSavedWrite((id: string) => request<null>(`/v1/reports/saved/${id}`, { method: 'DELETE' }));
export const useSchedule = () => useSavedWrite((v: { id: string; body: ScheduleInput }) => request<Schedule>(`/v1/reports/saved/${v.id}/schedule`, { method: 'PUT', body: v.body }));
export const useUnschedule = () => useSavedWrite((id: string) => request<null>(`/v1/reports/saved/${id}/schedule`, { method: 'DELETE' }));

export async function exportReport(source: ExportSource, format: 'csv' | 'xlsx'): Promise<void> {
  const blob = await requestBlobPost('/v1/reports/export', { source, format });
  saveBlob(blob, `flexa-report-${new Date().toISOString().slice(0, 10)}.${format}`);
}

// ---------------------------------------------------------------- labels and values
/** A label key from the API (data set, dimension, measure, section, ready report) in the current language. */
export const label = (key: string, fallback?: string): string => tOptional(key) ?? fallback ?? key;
/** A grouped value: its label from the API (a person, a stage), the name of a known value, or the value itself. */
export function keyText(key: string | null, labelText: string | null, type: string): string {
  if (labelText) return labelText;
  if (key === null) return t('report.enum.none');
  if (type === 'date') return formatDate(`${key}T12:00:00Z`);
  return label(`report.enum.${key}`, key);
}

export function valueText(v: number | string | null, type: string, currency: string): string {
  if (v === null) return '–';
  const n = typeof v === 'string' ? Number(v) : v;
  switch (type) {
    case 'money': return formatNumber(n, { style: 'currency', currency, maximumFractionDigits: 0 });
    case 'percent': return formatNumber(n / 100, { style: 'percent', maximumFractionDigits: 1 });
    case 'hours': return t('report.unit.hours', { n: formatNumber(n, { maximumFractionDigits: 1 }) });
    case 'days': return t('report.unit.days', { n: formatNumber(n, { maximumFractionDigits: 1 }) });
    case 'seconds': return t('report.unit.seconds', { n: formatNumber(n, { maximumFractionDigits: 0 }) });
    default: return formatNumber(n, { maximumFractionDigits: 2 });
  }
}

/** A plain number for bars (money and decimals as numbers). */
export const numeric = (v: number | string | null): number => (v === null ? 0 : typeof v === 'string' ? Number(v) : v);

export const PRESETS = ['last7', 'last30', 'last90', 'thisMonth', 'lastMonth', 'thisQuarter', 'thisYear'] as const;
