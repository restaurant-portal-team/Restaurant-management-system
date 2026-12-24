import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { type DashboardQuery, fetchOwnerDashboard } from './dashboard-api';

export const DASHBOARD_POLL_MS = 30_000;
export const dashboardQueryKey = ['dashboard', 'owner'] as const;
const MAX_RETRIES = 3;

/** Network failures, rate limiting and server errors may pass; validation and permission errors will not. */
export function isRetryable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.status === null || error.status === 429 || error.status >= 500;
}

export function shouldRetry(failureCount: number, error: unknown): boolean {
  return failureCount < MAX_RETRIES && isRetryable(error);
}

/** Exponential backoff: 2 s, 4 s, 8 s ... (max 30 s); after a 429 at least 15 s, doubling. */
export function retryDelay(attempt: number, error: unknown): number {
  const base = error instanceof ApiError && error.status === 429 ? 15_000 : 2_000;
  return Math.min(base * 2 ** attempt, 60_000);
}

/**
 * The selected period is part of the key, so an answer for a previous selection is stored under its own key and can
 * never replace the figures of the current one. One request at a time per key (TanStack Query de-duplicates), no
 * polling while the tab is hidden, a fresh request when it becomes visible, and the last good figures stay on screen
 * during background refreshes.
 */
export function useOwnerDashboard(query: DashboardQuery) {
  const queryClient = useQueryClient();
  const recover = useCallback(
    (error: unknown): never => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        void queryClient.invalidateQueries({ queryKey: sessionQueryKey });
      }
      throw error;
    },
    [queryClient],
  );
  return useQuery({
    queryKey: [...dashboardQueryKey, query],
    queryFn: ({ signal }) => fetchOwnerDashboard(query, signal).catch(recover),
    refetchInterval: DASHBOARD_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
    networkMode: 'always',
    staleTime: 0,
    retry: shouldRetry,
    retryDelay,
  });
}
