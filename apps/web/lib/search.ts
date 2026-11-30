'use client';

import type { SearchResponse } from '@flexa/contracts';
import { useQuery } from '@tanstack/react-query';
import { request } from './api';

// Global search (P11a, docs/p11-plan.md §1): tasks and CRM records the caller may read.

export type SearchResult = (typeof SearchResponse)['_output'];
export type SearchHit = SearchResult['data'][number];

export function useGlobalSearch(term: string, opts: { enabled?: boolean; limit?: number; types?: string } = {}) {
  const q = term.trim();
  return useQuery({
    queryKey: ['search', q, opts.limit ?? 8, opts.types ?? ''],
    queryFn: ({ signal }) => request<SearchResult>(`/v1/search?${new URLSearchParams({ q, limit: String(opts.limit ?? 8), ...(opts.types ? { types: opts.types } : {}) }).toString()}`, { signal }),
    enabled: (opts.enabled ?? true) && q.length >= 2,
    staleTime: 15_000,
    retry: false,
  });
}
