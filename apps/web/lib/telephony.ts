'use client';

import type { CallListResponse, CallView, ClickToCall, DncCreate, DncListResponse, ExtensionSet, NumberCreate, ProviderCreate, ProviderPatch, ProviderSecret, ProviderTest, ScreenPop, TelephonyConfigView, TelephonyQueueCreate } from '@flexa/contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';
import { useRealtimeEvent } from './realtime';

// Telephony configuration, calls, screen pop and click-to-call (P10a, docs/p10-plan.md).

type Out<T extends { _output: unknown }> = T['_output'];
type In<T extends { _input: unknown }> = T['_input'];
export type TelephonyConfig = Out<typeof TelephonyConfigView>;
export type Call = Out<typeof CallView>;
export type Pop = Out<typeof ScreenPop>;

const CONFIG = ['telephony', 'config'] as const;
const CALLS = ['calls'] as const;
const T = '/v1/telephony';

export const useTelephonyConfig = (enabled = true) => useQuery({ queryKey: CONFIG, queryFn: ({ signal }) => request<TelephonyConfig>(`${T}/config`, { signal }), enabled, retry: false });

function useConfigWrite<V>(fn: (v: V) => Promise<TelephonyConfig>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: (c) => { qc.setQueryData(CONFIG, c); } });
}
export function useCreateProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: In<typeof ProviderCreate>) => request<Out<typeof ProviderSecret>>(`${T}/providers`, { method: 'POST', body }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CONFIG }); },
  });
}
export function usePatchProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; body: In<typeof ProviderPatch> }) => request(`${T}/providers/${v.id}`, { method: 'PATCH', body: v.body }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CONFIG }); },
  });
}
export function useRotateSecret() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<Out<typeof ProviderSecret>>(`${T}/providers/${id}/rotate-secret`, { method: 'POST' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CONFIG }); },
  });
}
export function useTestProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<Out<typeof ProviderTest>>(`${T}/providers/${id}/test`, { method: 'POST' }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CONFIG }); },
  });
}
export const useAddNumber = () => useConfigWrite((body: In<typeof NumberCreate>) => request<TelephonyConfig>(`${T}/numbers`, { method: 'POST', body }));
export const useRemoveNumber = () => useConfigWrite((id: string) => request<TelephonyConfig>(`${T}/numbers/${id}`, { method: 'DELETE' }));
export const useAddQueue = () => useConfigWrite((body: In<typeof TelephonyQueueCreate>) => request<TelephonyConfig>(`${T}/queues`, { method: 'POST', body }));
export const useSetExtension = () => useConfigWrite((body: In<typeof ExtensionSet>) => request<TelephonyConfig>(`${T}/extensions`, { method: 'PUT', body }));
export const useRemoveExtension = () => useConfigWrite((v: { providerId: string; extension: string }) => request<TelephonyConfig>(`${T}/extensions/${v.providerId}/${encodeURIComponent(v.extension)}`, { method: 'DELETE' }));

const DNC = ['telephony', 'dnc'] as const;
export const useDnc = (enabled = true) => useQuery({ queryKey: DNC, queryFn: ({ signal }) => request<Out<typeof DncListResponse>>(`${T}/dnc`, { signal }), enabled, retry: false });
export function useDncWrite() {
  const qc = useQueryClient();
  const done = (r: Out<typeof DncListResponse>) => { qc.setQueryData(DNC, r); };
  return {
    add: useMutation({ mutationFn: (body: In<typeof DncCreate>) => request<Out<typeof DncListResponse>>(`${T}/dnc`, { method: 'POST', body }), onSuccess: done }),
    remove: useMutation({ mutationFn: (e164: string) => request<Out<typeof DncListResponse>>(`${T}/dnc/${encodeURIComponent(e164)}`, { method: 'DELETE' }), onSuccess: done }),
  };
}

// ------------------------------------------------------------------ calls
export function useCalls(filter: { status?: string; mine?: boolean }) {
  const qc = useQueryClient();
  useRealtimeEvent((e) => { if (e.type.startsWith('call.')) void qc.invalidateQueries({ queryKey: CALLS }); });
  return useInfiniteQuery({
    queryKey: [...CALLS, 'list', filter.status ?? '', filter.mine ? 'mine' : ''],
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const p = new URLSearchParams({ ...(filter.status ? { status: filter.status } : {}), ...(filter.mine ? { mine: 'true' } : {}), ...(pageParam ? { cursor: pageParam } : {}) });
      return request<Out<typeof CallListResponse>>(`/v1/calls?${p.toString()}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
export const useScreenPop = (callId: string | null) =>
  useQuery({ queryKey: [...CALLS, 'pop', callId ?? ''], queryFn: ({ signal }) => request<Pop>(`/v1/calls/${callId ?? ''}/screen-pop`, { signal }), enabled: callId !== null, retry: false });
export function useLinkCall(callId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { type: 'contact' | 'account' | 'lead'; id: string }) => request<Call>(`/v1/calls/${callId}/related`, { method: 'PUT', body }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CALLS }); },
  });
}
export function useClickToCall() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: In<typeof ClickToCall>) => request<Call>('/v1/calls', { method: 'POST', body, idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: CALLS }); },
  });
}
