'use client';

import type { ImportListResponse, ImportStart, ImportView } from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request, requestBlob, requestUpload } from './api';
import { useRealtimeEvent } from './realtime';

// Record imports (P11a, docs/p11-plan.md §3) and the caller's personal data (§5).

type Out<T extends { _output: unknown }> = T['_output'];
type In<T extends { _input: unknown }> = T['_input'];
export type RecordImport = Out<typeof ImportView>;
const KEY = ['imports'] as const;
const RUNNING = new Set(['validating', 'queued', 'running']);

export const useImports = () => useQuery({ queryKey: KEY, queryFn: ({ signal }) => request<Out<typeof ImportListResponse>>('/v1/imports', { signal }), retry: false });

/** One import; refreshed by its progress events, and polled while it runs (in case an event is missed). */
export function useImport(id: string | null) {
  const qc = useQueryClient();
  useRealtimeEvent((e) => { if (e.type === 'import.progress') void qc.invalidateQueries({ queryKey: [...KEY, id] }); });
  return useQuery({
    queryKey: [...KEY, id],
    queryFn: ({ signal }) => request<RecordImport>(`/v1/imports/${id ?? ''}`, { signal }),
    enabled: id !== null,
    refetchInterval: (q) => (q.state.data && RUNNING.has(q.state.data.status) ? 1500 : false),
    retry: false,
  });
}

export function useUploadImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { type: string; file: File }) => {
      const xlsx = /\.xlsx$/i.test(v.file.name);
      return requestUpload<RecordImport>(`/v1/imports?${new URLSearchParams({ type: v.type, name: v.file.name }).toString()}`, v.file,
        xlsx ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv');
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: KEY }); },
  });
}

export function useStartImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; mode: 'dry-run' | 'run'; body: In<typeof ImportStart> }) => request<RecordImport>(`/v1/imports/${v.id}/${v.mode}`, { method: 'POST', body: v.body }),
    onSuccess: (r) => { qc.setQueryData([...KEY, r.id], r); },
  });
}

export function useCancelImport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<RecordImport>(`/v1/imports/${id}/cancel`, { method: 'POST' }),
    onSuccess: (r) => { qc.setQueryData([...KEY, r.id], r); },
  });
}

/** Saves a downloaded file under its name. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export const downloadImportErrors = async (id: string): Promise<void> => { saveBlob(await requestBlob(`/v1/imports/${id}/errors.csv`), `import-errors-${id}.csv`); };
export const downloadMyData = async (): Promise<void> => {
  const data = await request<unknown>('/v1/me/data-export');
  saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `flexa-my-data-${new Date().toISOString().slice(0, 10)}.json`);
};
