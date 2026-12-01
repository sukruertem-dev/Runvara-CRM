'use client';

import type { AiAboutMeResponse, AiReportListResponse, AiReportRequest, AiReportRunView, AiReportSubjects, AiResult, AiSummaryView, z } from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, request } from './api';

// The AI assistant's screens (P12b, docs/p12-plan.md §11): the daily summary, person reports and the transparency log.
// Every figure is the report engine's, computed by the API with the caller's rights; the narrative is the model's,
// checked and labelled as AI.

export type Result = z.output<typeof AiResult>;
export type Summary = z.output<typeof AiSummaryView>;
export type Run = z.output<typeof AiReportRunView>;
export type RunList = z.output<typeof AiReportListResponse>;
export type Subjects = z.output<typeof AiReportSubjects>;
export type AboutMe = z.output<typeof AiAboutMeResponse>;
export type ReportInput = z.input<typeof AiReportRequest>;
export type ReportScope = Run['scope'][number];

export const REPORT_SCOPES: readonly ReportScope[] = ['tasks', 'notes', 'sales', 'calls'];
const KEY = ['ai'] as const;

/** Today's summary; null when none was made under the caller's current rights yet. */
export const useSummary = (enabled = true) =>
  useQuery({
    queryKey: [...KEY, 'summary'],
    queryFn: async ({ signal }) => {
      try {
        return await request<Summary>('/v1/ai/summary', { signal });
      } catch (e) {
        if (e instanceof ApiError && e.status === 404 && e.code === 'NOT_FOUND') return null;
        throw e;
      }
    },
    enabled,
    retry: false,
  });

export function useMakeSummary() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (refresh: boolean) => request<Summary>('/v1/ai/summary', { method: 'POST', body: { refresh } }),
    onSuccess: (s) => { qc.setQueryData([...KEY, 'summary'], s); },
  });
}

export const useSubjects = () =>
  useQuery({ queryKey: [...KEY, 'subjects'], queryFn: ({ signal }) => request<Subjects>('/v1/ai/reports/subjects', { signal }), retry: false });

export const useRuns = () =>
  useQuery({ queryKey: [...KEY, 'runs'], queryFn: ({ signal }) => request<RunList>('/v1/ai/reports', { signal }), retry: false });

export const useRun = (id: string | null) =>
  useQuery({ queryKey: [...KEY, 'run', id], queryFn: ({ signal }) => request<Run>(`/v1/ai/reports/${id ?? ''}`, { signal }), enabled: id !== null, retry: false });

export function useCreateReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ReportInput) => request<Run>('/v1/ai/reports', { method: 'POST', body: v }),
    onSuccess: (r) => { qc.setQueryData([...KEY, 'run', r.id], r); void qc.invalidateQueries({ queryKey: [...KEY, 'runs'] }); },
  });
}

export function useRegenerate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<Run>(`/v1/ai/reports/${id}/regenerate`, { method: 'POST' }),
    onSuccess: (r) => { qc.setQueryData([...KEY, 'run', r.id], r); void qc.invalidateQueries({ queryKey: [...KEY, 'runs'] }); },
  });
}

export const useAboutMe = () =>
  useQuery({ queryKey: [...KEY, 'about-me'], queryFn: ({ signal }) => request<AboutMe>('/v1/ai/about-me', { signal }), retry: false });

/** Where a source opens: a note on its record, a person on the board, a target on the targets page, else the record. */
export function sourceHref(item: Result['packet']['items'][number]): string | null {
  if (item.link) return `/r/${item.link.type}/${item.link.id}${item.type === 'note' ? `#note-${item.recordId}` : ''}`;
  if (item.type === 'person') return '/manager';
  if (item.type === 'target') return '/targets';
  if (item.type === 'task' || ['account', 'contact', 'lead', 'opportunity', 'case'].includes(item.type)) return `/r/${item.type}/${item.recordId}`;
  return null;
}
