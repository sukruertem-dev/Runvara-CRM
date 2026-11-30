'use client';

import type { HandoverListResponse, HandoverRequest, HandoverView, Leaderboard, ManagerBoard, ReassignPreview, ReassignRequest, ReassignResult, TeamActivity, WallboardQueues, z } from '@flexa/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api';

// The manager's screens (P11c, docs/p11-plan.md §16–22): the team board, team activity, reassignment and hand-over,
// wallboard queues and the leaderboard. Every figure is computed by the API within the caller's scope.

export type Board = z.output<typeof ManagerBoard>;
export type BoardPerson = Board['people'][number];
export type Activity = z.output<typeof TeamActivity>;
export type Preview = z.output<typeof ReassignPreview>;
export type ReassignInput = z.input<typeof ReassignRequest>;
export type Handover = z.output<typeof HandoverView>;
export type HandoverInput = z.input<typeof HandoverRequest>;
export type Queues = z.output<typeof WallboardQueues>;
export type Ranking = z.output<typeof Leaderboard>;
export type Period = 'today' | 'week' | 'month';
export type RecordKind = Preview['types'][number]['type'];

export const PERIODS: readonly Period[] = ['today', 'week', 'month'];
const KEY = ['manager'] as const;

export const useBoard = (period: Period) =>
  useQuery({ queryKey: [...KEY, 'board', period], queryFn: ({ signal }) => request<Board>(`/v1/manager/board?period=${period}`, { signal }), retry: false, refetchInterval: 60_000 });

export function useTeamActivity(period: Period, userId: string | null) {
  return useQuery({
    queryKey: [...KEY, 'activity', period, userId],
    queryFn: ({ signal }) => request<Activity>(`/v1/manager/activity?period=${period}${userId ? `&userId=${userId}` : ''}`, { signal }),
    retry: false,
  });
}

export const useReassignPreview = (from: string | null) =>
  useQuery({
    queryKey: [...KEY, 'preview', from],
    queryFn: ({ signal }) => request<Preview>(`/v1/manager/reassignments/preview?from=${from ?? ''}`, { signal }),
    enabled: from !== null,
    retry: false,
  });

export function useReassign() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: ReassignInput) => request<z.output<typeof ReassignResult>>('/v1/manager/reassignments', { method: 'POST', body: v }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: KEY }); },
  });
}

export function useHandover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: HandoverInput) => request<Handover>('/v1/manager/handovers', { method: 'POST', body: v }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: KEY }); },
  });
}

export const useHandovers = () =>
  useQuery({ queryKey: [...KEY, 'handovers'], queryFn: ({ signal }) => request<z.output<typeof HandoverListResponse>>('/v1/manager/handovers', { signal }), retry: false });

export const useWallboardQueues = () =>
  useQuery({ queryKey: ['wallboard', 'queues'], queryFn: ({ signal }) => request<Queues>('/v1/wallboard/queues', { signal }), refetchInterval: 10_000, retry: false });

export function useLeaderboard(metric: string | null, period: Period) {
  return useQuery({
    queryKey: ['leaderboard', metric, period],
    queryFn: ({ signal }) => request<Ranking>(`/v1/leaderboard?period=${period}${metric ? `&metric=${metric}` : ''}`, { signal }),
    retry: false,
  });
}
