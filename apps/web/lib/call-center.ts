'use client';

import type {
  AgentBoardResponse, AgentStateSet, AgentStateView, CallbackListResponse, CallbackView, CallView, DispositionListResponse, ManualCall, MonitorView,
  ReconciliationListResponse, ReconciliationView, RecordingListen, RecordingListResponse, RecordingPauseView, TelephonyStatus, WrapUp,
} from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';
import { useRealtimeEvent } from './realtime';

// Call center (P10b, docs/p10-plan.md §8–15): wrap-up, agent state, the supervisor board and monitoring, callbacks,
// recordings, the PBX connection (manual mode) and reconciliation.

type Out<T extends { _output: unknown }> = T['_output'];
type In<T extends { _input: unknown }> = T['_input'];
export type AgentStateNow = Out<typeof AgentStateView>;
export type Board = Out<typeof AgentBoardResponse>;
export type Callback = Out<typeof CallbackView>;
export type Dispositions = Out<typeof DispositionListResponse>;
export type TelStatus = Out<typeof TelephonyStatus>;
export type Reconciliation = Out<typeof ReconciliationView>;

const CALLS = ['calls'] as const;
const STATE = ['call-center', 'agent-state'] as const;
const BOARD = ['call-center', 'board'] as const;
const CALLBACKS = ['call-center', 'callbacks'] as const;
const STATUS = ['call-center', 'status'] as const;
const RECON = ['call-center', 'reconciliations'] as const;

export const useDispositions = (enabled = true) =>
  useQuery({ queryKey: ['call-center', 'dispositions'], queryFn: ({ signal }) => request<Dispositions>('/v1/call-center/dispositions', { signal }), enabled, staleTime: 60_000, retry: false });

export function useWrapUp(callId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: In<typeof WrapUp>) => request<Out<typeof CallView>>(`/v1/calls/${callId}/wrap-up`, { method: 'POST', body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: CALLS });
      void qc.invalidateQueries({ queryKey: STATE });
      void qc.invalidateQueries({ queryKey: CALLBACKS });
    },
  });
}

// ------------------------------------------------------------------ agent state
export function useAgentState(enabled = true) {
  const qc = useQueryClient();
  useRealtimeEvent((e) => { if (e.type === 'agent.state_changed' || e.type.startsWith('call.')) void qc.invalidateQueries({ queryKey: STATE }); });
  return useQuery({ queryKey: STATE, queryFn: ({ signal }) => request<AgentStateNow>('/v1/me/agent-state', { signal }), enabled, retry: false });
}
export function useSetAgentState() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: In<typeof AgentStateSet>) => request<AgentStateNow>('/v1/me/agent-state', { method: 'PUT', body }),
    onSuccess: (s) => { qc.setQueryData(STATE, s); },
  });
}

// ------------------------------------------------------------------ supervisor board and monitoring
export const useAgentBoard = () =>
  useQuery({ queryKey: BOARD, queryFn: ({ signal }) => request<Board>('/v1/call-center/agents', { signal }), refetchInterval: 10_000, retry: false });
export function useMonitor() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { callId: string; mode: 'listen' | 'whisper' | 'barge' }) => request<Out<typeof MonitorView>>(`/v1/calls/${v.callId}/monitor`, { method: 'POST', body: { mode: v.mode } }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: BOARD }); },
  });
}

// ------------------------------------------------------------------ callbacks
export function useCallbacks(scope: 'mine' | 'queue' | 'team') {
  const qc = useQueryClient();
  useRealtimeEvent((e) => { if (e.type.startsWith('callback.')) void qc.invalidateQueries({ queryKey: CALLBACKS }); });
  return useQuery({ queryKey: [...CALLBACKS, scope], queryFn: ({ signal }) => request<Out<typeof CallbackListResponse>>(`/v1/callbacks?scope=${scope}`, { signal }), retry: false });
}
export function useCallbackAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; action: 'claim' } | { id: string; action: 'complete'; outcome: 'done' | 'canceled' }) =>
      request<Callback>(`/v1/callbacks/${v.id}/${v.action}`, { method: 'POST', ...(v.action === 'complete' ? { body: { outcome: v.outcome } } : {}) }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CALLBACKS }); },
  });
}

// ------------------------------------------------------------------ recordings
export const useRecordings = (callId: string, enabled: boolean) =>
  useQuery({ queryKey: [...CALLS, 'recordings', callId], queryFn: ({ signal }) => request<Out<typeof RecordingListResponse>>(`/v1/calls/${callId}/recordings`, { signal }), enabled, retry: false });
/** A short-lived link; the browser plays it through the same-origin API proxy. */
export const listenUrl = async (recordingId: string): Promise<string> =>
  `/api${(await request<Out<typeof RecordingListen>>(`/v1/recordings/${recordingId}/listen`, { method: 'POST' })).url}`;
export function usePauseRecording(callId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'pause' | 'resume') => request<Out<typeof RecordingPauseView>>(`/v1/calls/${callId}/recording/${action}`, { method: 'POST' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CALLS }); },
  });
}

// ------------------------------------------------------------------ PBX connection, manual mode, reconciliation
export function useTelephonyStatus(enabled = true) {
  const qc = useQueryClient();
  useRealtimeEvent((e) => { if (e.type.startsWith('telephony.')) void qc.invalidateQueries({ queryKey: STATUS }); });
  return useQuery({ queryKey: STATUS, queryFn: ({ signal }) => request<TelStatus>('/v1/telephony/status', { signal }), enabled, refetchInterval: 60_000, retry: false });
}
export function useManualCall() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: In<typeof ManualCall>) => request<Out<typeof CallView>>('/v1/calls/manual', { method: 'POST', body, idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CALLS }); },
  });
}
export const useReconciliations = (enabled = true) =>
  useQuery({ queryKey: RECON, queryFn: ({ signal }) => request<Out<typeof ReconciliationListResponse>>('/v1/telephony/reconciliations', { signal }), enabled, retry: false });
export function useReconcileNow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (providerId: string) => request<Reconciliation>(`/v1/telephony/providers/${providerId}/reconcile`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: RECON });
      void qc.invalidateQueries({ queryKey: STATUS });
      void qc.invalidateQueries({ queryKey: CALLS });
    },
  });
}

/** A plain note as the rich-text document the API takes (paragraph per line). */
export function noteDoc(text: string): unknown {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  return { type: 'doc', content: lines.map((l) => ({ type: 'paragraph', content: [{ type: 'text', text: l }] })) };
}
