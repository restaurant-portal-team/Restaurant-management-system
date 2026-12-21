import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { fetchKitchenQueue, KITCHEN_POLL_MS, startPreparing } from './kitchen-api';

export const kitchenQueueKey = ['kitchen', 'queue'] as const;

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

/** PENDING orders; polled every 10 s, paused while the tab is hidden (TanStack default for background tabs). */
export function useKitchenQueue() {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: kitchenQueueKey,
    queryFn: async ({ signal }) => {
      try {
        return await fetchKitchenQueue(signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    refetchInterval: KITCHEN_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  });
}

export function useStartPreparing() {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: (orderId: string) => startPreparing(orderId),
    onError: recover,
    onSettled: () => queryClient.invalidateQueries({ queryKey: kitchenQueueKey }),
  });
}
