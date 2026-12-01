'use client';

import type { AiAboutMeResponse, AiGlossaryResponse, AiQueryAnswer, AiQueryHistoryResponse, AiReportDefinitionInput, AiReportDefinitionView, AiReportListResponse, AiReportRequest, AiReportRunView, AiReportSubjects, AiResult, AiStatus, AiSummaryView, AiUsageResponse, z } from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, request, requestBlob } from './api';
import { ck } from './config';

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

// ------------------------------------------------------------------ P12c: smart query, record summary, feedback, saved reports
export type QueryAnswer = z.output<typeof AiQueryAnswer>;
export type QueryHistory = z.output<typeof AiQueryHistoryResponse>;
export type Definition = z.output<typeof AiReportDefinitionView>;
export type DefinitionInput = z.input<typeof AiReportDefinitionInput>;
export type Feature = Result['feature'];

export function useAsk() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (question: string) => request<QueryAnswer>('/v1/ai/query', { method: 'POST', body: { question } }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: [...KEY, 'queries'] }); },
  });
}

export const useQueries = () =>
  useQuery({ queryKey: [...KEY, 'queries'], queryFn: ({ signal }) => request<QueryHistory>('/v1/ai/queries', { signal }), retry: false });

export function useForgetQuery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string | null) => request<unknown>(id ? `/v1/ai/queries/${id}` : '/v1/ai/queries', { method: 'DELETE' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: [...KEY, 'queries'] }); },
  });
}

export const useRecordSummary = () =>
  useMutation({ mutationFn: (v: { type: string; id: string }) => request<Result>(`/v1/ai/records/${v.type}/${v.id}/summary`, { method: 'POST' }) });

export function useAcceptTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { related: { type: string; id: string }; title: string; dueAt: string | null }) => request<{ id: string }>('/v1/ai/suggestions/task', { method: 'POST', body: v }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['tasks'] }); },
  });
}

export const useFeedback = () =>
  useMutation({ mutationFn: (v: { feature: Feature; targetId: string | null; rating: 'up' | 'down' }) => request<{ id: string }>('/v1/ai/feedback', { method: 'POST', body: v }) });

export const useDefinitions = () =>
  useQuery({ queryKey: [...KEY, 'definitions'], queryFn: ({ signal }) => request<{ data: Definition[] }>('/v1/ai/report-definitions', { signal }), retry: false });

export function useSaveDefinition() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string | null; body: DefinitionInput }) =>
      request<Definition>(v.id ? `/v1/ai/report-definitions/${v.id}` : '/v1/ai/report-definitions', { method: v.id ? 'PUT' : 'POST', body: v.body }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: [...KEY, 'definitions'] }); },
  });
}

export function useDeleteDefinition() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<unknown>(`/v1/ai/report-definitions/${id}`, { method: 'DELETE' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: [...KEY, 'definitions'] }); },
  });
}

/** AIR-08: the report as a file, saved by the browser. */
export async function downloadReport(id: string, format: 'md' | 'pdf', fileName: string): Promise<void> {
  const blob = await requestBlob(`/v1/ai/reports/${id}/export?format=${format}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

// ------------------------------------------------------------------ P12d: the Admin's AI screen
export type AiStatusView = z.output<typeof AiStatus>;
export type UsageLog = z.output<typeof AiUsageResponse>;
export type Glossary = z.output<typeof AiGlossaryResponse>;

export const useAiStatus = (enabled = true) =>
  useQuery({ queryKey: [...KEY, 'status'], queryFn: ({ signal }) => request<AiStatusView>('/v1/ai/status', { signal }), enabled, retry: false });

export function useKillSwitch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => request<AiStatusView>('/v1/ai/kill-switch', { method: 'POST', body: { enabled } }),
    onSuccess: (s) => { qc.setQueryData([...KEY, 'status'], s); void qc.invalidateQueries({ queryKey: ck.all }); },
  });
}

export const useGlossary = () =>
  useQuery({ queryKey: [...KEY, 'glossary'], queryFn: ({ signal }) => request<Glossary>('/v1/ai/glossary', { signal }), retry: false });

export function useSaveGlossary() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (entries: Glossary['entries']) => request<Glossary>('/v1/ai/glossary', { method: 'PUT', body: { entries } }),
    onSuccess: (g) => { qc.setQueryData([...KEY, 'glossary'], g); },
  });
}

export const useUsageLog = (days: number) =>
  useQuery({ queryKey: [...KEY, 'usage', days], queryFn: ({ signal }) => request<UsageLog>(`/v1/ai/usage?days=${String(days)}`, { signal }), retry: false });

export const useFeedbackSummary = () =>
  useQuery({ queryKey: [...KEY, 'feedback'], queryFn: ({ signal }) => request<{ data: { feature: string; up: number; down: number }[] }>('/v1/ai/feedback', { signal }), retry: false });
