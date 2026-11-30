'use client';

import type {
  DialerAgentCampaignList, DialerCampaignCreate, DialerCampaignListResponse, DialerCampaignPatch, DialerCampaignView, DialerEntryView, DialerNext,
  QaAcknowledge, QaEvaluationListResponse, QaEvaluationView, QaFormInput, QaFormListResponse, QaFormView, QaSampleRequest, QaSampleResult, QaScoreInput, QaSummary, z,
} from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';

// Dialer campaigns and call quality (P11d, docs/p11-plan.md §24–27). Every check (DNC, consent, calling hours, scope)
// is the API's; the screens show what it answers.

export type Campaign = z.output<typeof DialerCampaignView>;
export type CampaignInput = z.input<typeof DialerCampaignCreate>;
export type AgentCampaign = z.output<typeof DialerAgentCampaignList>['data'][number];
export type Entry = z.output<typeof DialerEntryView>;
export type QaForm = z.output<typeof QaFormView>;
export type QaFormDraft = z.input<typeof QaFormInput>;
export type Evaluation = z.output<typeof QaEvaluationView>;
export type QaBox = 'todo' | 'done' | 'mine' | 'all';

const CAMPAIGNS = ['dialer', 'campaigns'] as const;
const MINE = ['dialer', 'mine'] as const;
const QA = ['qa'] as const;

// ------------------------------------------------------------------ campaigns (managers)
export const useCampaigns = (enabled = true) =>
  useQuery({ queryKey: CAMPAIGNS, queryFn: ({ signal }) => request<z.output<typeof DialerCampaignListResponse>>('/v1/dialer/campaigns', { signal }), retry: false, enabled, refetchInterval: 30_000 });

function useCampaignWrite<V, R>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => { void qc.invalidateQueries({ queryKey: CAMPAIGNS }); } });
}
export const useCreateCampaign = () => useCampaignWrite((body: CampaignInput) => request<Campaign>('/v1/dialer/campaigns', { method: 'POST', body }));
export const usePatchCampaign = () => useCampaignWrite((v: { id: string; version: number; body: z.input<typeof DialerCampaignPatch> }) =>
  request<Campaign>(`/v1/dialer/campaigns/${v.id}`, { method: 'PATCH', body: v.body, ifMatch: v.version }));
export const useCampaignAction = () => useCampaignWrite((v: { id: string; action: 'start' | 'pause' | 'finish' }) =>
  request<Campaign>(`/v1/dialer/campaigns/${v.id}/${v.action}`, { method: 'POST' }));

// ------------------------------------------------------------------ campaigns (agents)
export const useMyCampaigns = (enabled = true) =>
  useQuery({ queryKey: MINE, queryFn: ({ signal }) => request<z.output<typeof DialerAgentCampaignList>>('/v1/dialer/my-campaigns', { signal }), retry: false, enabled, refetchInterval: 15_000 });

export const useNextEntry = () => useMutation({ mutationFn: (campaignId: string) => request<z.output<typeof DialerNext>>(`/v1/dialer/campaigns/${campaignId}/next`, { method: 'POST' }) });
export function useEntryAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; action: 'dial' | 'skip' }) => request<Entry>(`/v1/dialer/entries/${v.id}/${v.action}`, { method: 'POST' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: MINE }); },
  });
}

// ------------------------------------------------------------------ quality
export const useQaForms = () => useQuery({ queryKey: [...QA, 'forms'], queryFn: ({ signal }) => request<z.output<typeof QaFormListResponse>>('/v1/qa/forms', { signal }), retry: false });
export const useEvaluations = (box: QaBox) =>
  useQuery({ queryKey: [...QA, 'evaluations', box], queryFn: ({ signal }) => request<z.output<typeof QaEvaluationListResponse>>(`/v1/qa/evaluations?box=${box}`, { signal }), retry: false });
export const useEvaluation = (id: string) =>
  useQuery({ queryKey: [...QA, 'evaluation', id], queryFn: ({ signal }) => request<Evaluation>(`/v1/qa/evaluations/${id}`, { signal }), retry: false });
export const useQaSummary = (enabled: boolean) =>
  useQuery({ queryKey: [...QA, 'summary'], queryFn: ({ signal }) => request<z.output<typeof QaSummary>>('/v1/qa/summary', { signal }), retry: false, enabled });

function useQaWrite<V, R>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => { void qc.invalidateQueries({ queryKey: QA }); } });
}
export const useSaveQaForm = () => useQaWrite((v: { id: string | null; version: number; body: QaFormDraft }) =>
  (v.id ? request<QaForm>(`/v1/qa/forms/${v.id}`, { method: 'PUT', body: v.body, ifMatch: v.version }) : request<QaForm>('/v1/qa/forms', { method: 'POST', body: v.body })));
export const useSample = () => useQaWrite((body: z.input<typeof QaSampleRequest>) => request<z.output<typeof QaSampleResult>>('/v1/qa/samples', { method: 'POST', body }));
export const useScore = () => useQaWrite((v: { id: string; version: number; body: z.input<typeof QaScoreInput> }) =>
  request<Evaluation>(`/v1/qa/evaluations/${v.id}`, { method: 'PUT', body: v.body, ifMatch: v.version }));
export const useAcknowledge = () => useQaWrite((v: { id: string; body: z.input<typeof QaAcknowledge> }) =>
  request<Evaluation>(`/v1/qa/evaluations/${v.id}/acknowledge`, { method: 'POST', body: v.body }));
