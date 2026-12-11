'use client';

import type { UserAccessView as Access, UserListResponse as List, UserRolesSet as RolesSet, UserSegmentsSet as SegmentsSet } from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';
import { qk } from './query';

// Members with their roles, segments and teams (A04, A05). The API lists everyone for an Admin and the members
// of their teams for a Manager.

export type Member = (typeof List)['_output']['data'][number];
export type RoleKey = (typeof RolesSet)['_output']['roles'][number];
export type SegmentGrant = (typeof SegmentsSet)['_input']['segments'][number];

const MEMBERS = ['members'] as const;

export function useMembers() {
  return useQuery({ queryKey: MEMBERS, queryFn: () => request<(typeof List)['_output']>('/v1/users') });
}

/** Saves only what changed. Roles go first: they are the part another rule may refuse (the last Admin). */
export function useSetAccess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId, roles, segments }: { userId: string; roles: readonly RoleKey[] | null; segments: readonly SegmentGrant[] | null }) => {
      if (roles) await request<(typeof Access)['_output']>(`/v1/users/${userId}/roles`, { method: 'PUT', body: { roles } });
      if (segments) await request<(typeof Access)['_output']>(`/v1/users/${userId}/segments`, { method: 'PUT', body: { segments } });
    },
    // Also after a refusal: the first of the two may have been saved. One's own menu follows one's segments.
    onSettled: async () => { await Promise.all([qc.invalidateQueries({ queryKey: MEMBERS }), qc.invalidateQueries({ queryKey: qk.navigation })]); },
  });
}
