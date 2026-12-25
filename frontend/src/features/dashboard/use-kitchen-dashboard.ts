import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { fetchKitchenDashboard, type KitchenDashboard } from './kitchen-dashboard-api';
import { DASHBOARD_POLL_MS, retryDelay, shouldRetry } from './use-owner-dashboard';

export const KITCHEN_DASHBOARD_POLL_MS = DASHBOARD_POLL_MS;
export const kitchenDashboardQueryKey = ['dashboard', 'kitchen'] as const;
/** Figures whose snapshot (generatedAt) is older than this are flagged as possibly out of date (three missed polls). */
export const KITCHEN_STALE_MS = 3 * KITCHEN_DASHBOARD_POLL_MS;

/** Age of the server snapshot itself, not of the last fetch (an older snapshot kept by newerOf ages correctly). */
export function snapshotAgeMs(data: KitchenDashboard, now: number): number {
  return Math.max(0, now - Date.parse(data.generatedAt));
}

/** Keeps the newer snapshot: an answer generated before the one on screen can never replace it. */
/** Authorization lost (session expired or role changed): figures must no longer be shown. */
export function isAuthorizationLoss(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function newerOf(current: KitchenDashboard | undefined, incoming: KitchenDashboard): KitchenDashboard {
  if (current !== undefined && Date.parse(incoming.generatedAt) < Date.parse(current.generatedAt)) return current;
  return incoming;
}

/**
 * F19 polling: every 30 s, never while the tab is hidden, a fresh request when it becomes visible, one request at a
 * time per account (the key includes the user id; TanStack Query de-duplicates; a manual refresh joins the running one), and the last good figures stay on screen
 * during background refreshes and failures. 401/403 re-check the session through the existing auth flow; the page
 * then hides the figures, and gcTime 0 drops them from the cache as soon as the page unmounts (no stale data is kept
 * for the next visitor of this tab).
 */
export function useKitchenDashboard(userId: string | undefined) {
  // Scoped to the signed-in account: figures cached for one account can never be served to another.
  const queryKey = [...kitchenDashboardQueryKey, userId ?? ''] as const;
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
      const incoming = await fetchKitchenDashboard(signal).catch(recover);
      return newerOf(queryClient.getQueryData<KitchenDashboard>(queryKey), incoming);
    },
    refetchInterval: KITCHEN_DASHBOARD_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
    networkMode: 'always',
    staleTime: 0,
    gcTime: 0,
    retry: shouldRetry,
    retryDelay,
  });
}
