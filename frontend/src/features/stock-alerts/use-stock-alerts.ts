import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { ingredientsQueryKey } from '../ingredients/use-ingredients';
import {
  fetchStockAlertCounts,
  fetchStockAlerts,
  markAlertsRead,
  type SeenAlert,
  type StockAlertList,
} from './stock-alerts-api';

export const ALERTS_POLL_MS = 30_000;

/**
 * Below the ingredients key on purpose: every stock or ingredient change made in this browser already invalidates that
 * key, so the bell refreshes immediately. Changes from other devices arrive with the next poll.
 */
const alertsKey = [...ingredientsQueryKey, 'low-stock'] as const;
const listKey = [...alertsKey, 'list'] as const;
const countsKey = [...alertsKey, 'counts'] as const;

/** One request at a time per query; no polling while the tab is hidden, and a fresh request when it is shown again. */
const LIVE = {
  retry: false,
  refetchInterval: ALERTS_POLL_MS,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: 'always',
  networkMode: 'always',
} as const;

/** 401: session ended -> re-check /auth/me so RequireAuth redirects. 403: the role changed. */
function useSessionRecovery() {
  const queryClient = useQueryClient();
  return useCallback(
    (error: unknown): never => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        void queryClient.invalidateQueries({ queryKey: sessionQueryKey });
      }
      throw error;
    },
    [queryClient],
  );
}

export function useStockAlertCounts() {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: countsKey,
    queryFn: ({ signal }) => fetchStockAlertCounts(signal).catch(recover),
    ...LIVE,
  });
}

export function useStockAlerts() {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => fetchStockAlerts(signal).catch(recover),
    ...LIVE,
    refetchOnMount: 'always',
  });
}

export function useMarkAlertsRead() {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: (seen: SeenAlert[]) => markAlertsRead(seen).catch(recover),
    networkMode: 'always',
    retry: false,
    onSuccess: async (counts, seen) => {
      // Drop polls that started before the change, so an old answer cannot show the alerts as unread again.
      await queryClient.cancelQueries({ queryKey: alertsKey });
      queryClient.setQueryData(countsKey, counts);
      queryClient.setQueryData<StockAlertList>(listKey, (list) =>
        list === undefined
          ? undefined
          : {
              ...counts,
              alerts: list.alerts.map((alert) =>
                seen.some((s) => s.id === alert.id && s.version === alert.version) ? { ...alert, isRead: true } : alert,
              ),
            },
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: alertsKey });
    },
  });
}
