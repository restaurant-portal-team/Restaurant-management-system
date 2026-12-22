import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import {
  fetchKitchenQueue,
  KITCHEN_POLL_MS,
  type KitchenListStatus,
  type KitchenTransition,
  markReady,
  startPreparing,
} from './kitchen-api';

/** Prefix of every kitchen list, so one invalidation refreshes them all after a transition. */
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

/** One kitchen list; polled every 10 s, paused while the tab is hidden (TanStack default for background tabs). */
export function useKitchenQueue(status: KitchenListStatus = 'PENDING') {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: [...kitchenQueueKey, status],
    queryFn: async ({ signal }) => {
      try {
        return await fetchKitchenQueue(status, signal);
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

function useKitchenTransition(send: (orderId: string) => Promise<KitchenTransition>) {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: send,
    onError: recover,
    onSettled: () => queryClient.invalidateQueries({ queryKey: kitchenQueueKey }),
  });
}

export const useStartPreparing = () => useKitchenTransition(startPreparing);
export const useMarkReady = () => useKitchenTransition(markReady);
