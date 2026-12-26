import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { fetchReadyOrders, markServed, type ReadyOrders, WAITER_POLL_MS } from './waiter-api';

export const readyOrdersKey = ['waiter', 'ready-orders'] as const;

/** 401: session ended -> re-check /auth/me so RequireAuth redirects. 403: the role changed. */
function useSessionRecovery() {
  const queryClient = useQueryClient();
  return useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        void queryClient.invalidateQueries({ queryKey: sessionQueryKey });
      }
    },
    [queryClient],
  );
}

/**
 * READY orders. Polled every 10 s, paused while the tab is hidden and refreshed when it becomes visible again. A poll
 * never starts while another request for this list is running, and earlier data stays on screen if a refresh fails.
 */
export function useReadyOrders() {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: readyOrdersKey,
    queryFn: async ({ signal }) => {
      try {
        return await fetchReadyOrders(signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    refetchInterval: WAITER_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: 'always',
    // Report a lost connection as an error instead of pausing silently.
    networkMode: 'always',
    retry: false,
  });
}

export function useMarkServed() {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: (orderId: string) => markServed(orderId),
    // Never queue the action offline and send it later on its own.
    networkMode: 'always',
    retry: false,
    onSuccess: async (_, orderId) => {
      // Drop any list request that started before the change, so a stale answer cannot bring the order back.
      await queryClient.cancelQueries({ queryKey: readyOrdersKey });
      queryClient.setQueryData<ReadyOrders>(readyOrdersKey, (current) =>
        current === undefined
          ? current
          : { ...current, orders: current.orders.filter((order) => order.id !== orderId) },
      );
    },
    onError: recover,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: readyOrdersKey });
    },
  });
}
