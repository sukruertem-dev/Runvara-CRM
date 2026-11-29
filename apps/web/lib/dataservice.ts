'use client';

import type {
  DialerListCreate, DialerListListResponse, DialerListPatch, DialerListPreview, DialerListView, DsAccessLogResponse, DsClientCreate, DsClientListResponse,
  DsClientPatch, DsClientSecret, DsClientView, DsUsageResponse,
} from '@flexa/contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';

// Data Service clients, access log and usage (A36), dialer lists (A34) — P10c, docs/p10-plan.md §17–20.

type Out<T extends { _output: unknown }> = T['_output'];
type In<T extends { _input: unknown }> = T['_input'];
export type DsClients = Out<typeof DsClientListResponse>;
export type DsClient = Out<typeof DsClientView>;
export type DsAccess = Out<typeof DsAccessLogResponse>['data'][number];
export type DialerList = Out<typeof DialerListView>;
export type DialerPreview = Out<typeof DialerListPreview>;

const CLIENTS = ['dataservice', 'clients'] as const;
const LOG = ['dataservice', 'access-log'] as const;
const USAGE = ['dataservice', 'usage'] as const;
const LISTS = ['dialer', 'lists'] as const;
const C = '/v1/dataservice-clients';

export const useDsClients = () => useQuery({ queryKey: CLIENTS, queryFn: ({ signal }) => request<DsClients>(C, { signal }), retry: false });
export const useDsUsage = () => useQuery({ queryKey: USAGE, queryFn: ({ signal }) => request<Out<typeof DsUsageResponse>>(`${C}/usage`, { signal }), retry: false });

export function useDsAccessLog(filter: { clientId: string | null; outcome: string | null }) {
  return useInfiniteQuery({
    queryKey: [...LOG, filter],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const q = new URLSearchParams({ limit: '50' });
      if (filter.clientId) q.set('clientId', filter.clientId);
      if (filter.outcome) q.set('outcome', filter.outcome);
      if (pageParam) q.set('cursor', pageParam);
      return request<Out<typeof DsAccessLogResponse>>(`${C}/access-log?${q.toString()}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
  });
}

function useClientWrite<V, R>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => { void qc.invalidateQueries({ queryKey: ['dataservice'] }); } });
}
export const useCreateDsClient = () => useClientWrite((body: In<typeof DsClientCreate>) => request<Out<typeof DsClientSecret>>(C, { method: 'POST', body }));
export const usePatchDsClient = () => useClientWrite((v: { id: string; body: In<typeof DsClientPatch> }) => request<DsClient>(`${C}/${v.id}`, { method: 'PATCH', body: v.body }));
export const useRotateDsKey = () => useClientWrite((id: string) => request<Out<typeof DsClientSecret>>(`${C}/${id}/rotate-key`, { method: 'POST' }));
export const useRevokeDsClient = () => useClientWrite((id: string) => request<DsClient>(`${C}/${id}/revoke`, { method: 'POST' }));

// ------------------------------------------------------------------ dialer lists
export const useDialerLists = () => useQuery({ queryKey: LISTS, queryFn: ({ signal }) => request<Out<typeof DialerListListResponse>>('/v1/dialer/lists', { signal }), retry: false });
export const useDialerPreview = (id: string | null) =>
  useQuery({ queryKey: [...LISTS, id, 'preview'], queryFn: ({ signal }) => request<DialerPreview>(`/v1/dialer/lists/${id ?? ''}/preview`, { signal }), enabled: id !== null, retry: false });

function useListWrite<V, R>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => { void qc.invalidateQueries({ queryKey: LISTS }); } });
}
export const useCreateDialerList = () => useListWrite((body: In<typeof DialerListCreate>) => request<DialerList>('/v1/dialer/lists', { method: 'POST', body }));
export const usePatchDialerList = () => useListWrite((v: { id: string; version: number; body: In<typeof DialerListPatch> }) =>
  request<DialerList>(`/v1/dialer/lists/${v.id}`, { method: 'PATCH', body: v.body, ifMatch: v.version }));
export const useDeleteDialerList = () => useListWrite((id: string) => request<null>(`/v1/dialer/lists/${id}`, { method: 'DELETE' }));
