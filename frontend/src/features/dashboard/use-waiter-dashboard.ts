import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { sessionQueryKey } from '../auth/use-auth';
import { isAuthorizationLoss } from './use-kitchen-dashboard';
import { DASHBOARD_POLL_MS, retryDelay, shouldRetry } from './use-owner-dashboard';
import { fetchWaiterDashboard, type WaiterDashboard } from './waiter-dashboard-api';

export const WAITER_DASHBOARD_POLL_MS = DASHBOARD_POLL_MS;
export const waiterDashboardQueryKey = ['dashboard', 'waiter'] as const;
/** Figures whose snapshot (generatedAt) is older than this are flagged as possibly out of date (three missed polls). */
export const WAITER_STALE_MS = 3 * WAITER_DASHBOARD_POLL_MS;

/** Age of the server snapshot itself (generatedAt), not of the last fetch. */
export function waiterSnapshotAgeMs(data: WaiterDashboard, now: number): number {
  return Math.max(0, now - Date.parse(data.generatedAt));
}

/** Keeps the newer snapshot: an answer generated before the one on screen can never replace it. */
export function newerWaiterSnapshot(current: WaiterDashboard | undefined, incoming: WaiterDashboard): WaiterDashboard {
  if (current !== undefined && Date.parse(incoming.generatedAt) < Date.parse(current.generatedAt)) return current;
  return incoming;
}

/**
 * F20 polling (same rules as F19): every 30 s, never while the tab is hidden, a fresh request when it becomes visible,
 * one request at a time per account (the key includes the user id), last good figures kept during refresh failures.
 * 401/403 re-check the session; the page hides the figures at once and gcTime 0 drops them when the page unmounts.
 */
export function useWaiterDashboard(userId: string | undefined) {
  // Scoped to the signed-in account: "Served by you" cached for one waiter can never be served to another.
  const queryKey = [...waiterDashboardQueryKey, userId ?? ''] as const;
  const queryClient = useQueryClient();
  const recover = useCallback(
    (error: unknown): never => {
      if (isAuthorizationLoss(error)) {
        void queryClient.invalidateQueries({ queryKey: sessionQueryKey });
      }
      throw error;
    },
    [queryClient],
  );
  return useQuery({
    queryKey,
    enabled: userId !== undefined,
    queryFn: async ({ signal }) => {
      const incoming = await fetchWaiterDashboard(signal).catch(recover);
      return newerWaiterSnapshot(queryClient.getQueryData<WaiterDashboard>(queryKey), incoming);
    },
    refetchInterval: WAITER_DASHBOARD_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
    networkMode: 'always',
    staleTime: 0,
    gcTime: 0,
    retry: shouldRetry,
    retryDelay,
  });
}
