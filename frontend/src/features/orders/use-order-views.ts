import { type QueryFunctionContext, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { trackOrders } from './order-api';
import {
  cancelOrder,
  fetchOrderDetail,
  fetchOwnerOrders,
  fetchStaffOrders,
  type OwnerOrderDetail,
  type OwnerOrderFilters,
} from './order-views-api';
import { trackedOrders, useTrackedOrders } from './tracked-orders';

/** Decision D6. */
export const ORDERS_POLL_MS = 10_000;
export const orderViewsKey = ['orders', 'views'] as const;

/** Polling pauses in a hidden tab, refreshes when it is visible again and reports a lost connection as an error. */
const LIVE = { refetchIntervalInBackground: false, refetchOnWindowFocus: 'always', networkMode: 'always' } as const;

/** 401: session ended -> re-check /auth/me so RequireAuth redirects. 403: the role changed. */
function useRecovering() {
  const queryClient = useQueryClient();
  return useCallback(
    async <T>(request: Promise<T>): Promise<T> => {
      try {
        return await request;
      } catch (error: unknown) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          void queryClient.invalidateQueries({ queryKey: sessionQueryKey });
        }
        throw error;
      }
    },
    [queryClient],
  );
}

type PageContext = QueryFunctionContext<readonly unknown[], string | null>;

/** Waiter active orders (polled) or kitchen / waiter history (manual refresh). */
export function useStaffOrders(view: 'active' | 'history') {
  const recovering = useRecovering();
  return useInfiniteQuery({
    queryKey: [...orderViewsKey, 'staff', view],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }: PageContext) => recovering(fetchStaffOrders(view, pageParam, signal)),
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
    ...LIVE,
    ...(view === 'active' ? { refetchInterval: ORDERS_POLL_MS } : {}),
  });
}

/** Owner list. Polls only while one page is loaded, so older pages the owner is reading do not keep reloading. */
export function useOwnerOrders(filters: OwnerOrderFilters) {
  const recovering = useRecovering();
  return useInfiniteQuery({
    queryKey: [...orderViewsKey, 'owner', filters.status ?? null, filters.orderNumber ?? null],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }: PageContext) => recovering(fetchOwnerOrders(filters, pageParam, signal)),
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
    ...LIVE,
    refetchInterval: (query) => ((query.state.data?.pages.length ?? 0) > 1 ? false : ORDERS_POLL_MS),
  });
}

export function useOrderDetail(id: string | null) {
  const recovering = useRecovering();
  return useQuery({
    queryKey: [...orderViewsKey, 'detail', id],
    enabled: id !== null,
    queryFn: ({ signal }) => recovering(fetchOrderDetail(id ?? '', signal)),
    retry: false,
    ...LIVE,
    refetchInterval: ORDERS_POLL_MS,
  });
}

/** Every cached view a cancellation can change: order lists and details, dashboards, billing and the kitchen queue. */
const AFFECTED_BY_CANCEL = [orderViewsKey, ['dashboard'], ['billing'], ['kitchen']] as const;

/**
 * F21 owner cancellation. Sent once (no retry, never queued offline); the button is guarded by the caller. Whatever the
 * outcome (success, conflict, lost connection), every affected view is refreshed from the server afterwards.
 */
export function useCancelOrder() {
  const queryClient = useQueryClient();
  const recovering = useRecovering();
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => recovering(cancelOrder(id, reason)),
    networkMode: 'always',
    retry: false,
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey: [...orderViewsKey, 'detail', result.order.id] });
      queryClient.setQueryData<OwnerOrderDetail>([...orderViewsKey, 'detail', result.order.id], result.order);
    },
    onSettled: () => {
      for (const queryKey of AFFECTED_BY_CANCEL) void queryClient.invalidateQueries({ queryKey });
    },
  });
}

/** Status of the orders placed from this phone. The tokens stay out of the query key and of every URL. */
export function useMyOrders() {
  const tracked = useTrackedOrders();
  return {
    tracked,
    query: useQuery({
      queryKey: ['customer', 'my-orders', tracked.map((entry) => entry.orderNumber)],
      enabled: tracked.length > 0,
      queryFn: async ({ signal }) => {
        trackedOrders.refresh();
        const tokens = trackedOrders.get().map((entry) => entry.token);
        return tokens.length === 0 ? [] : trackOrders(tokens, signal);
      },
      placeholderData: (previous) => previous,
      retry: false,
      ...LIVE,
      refetchInterval: ORDERS_POLL_MS,
    }),
  };
}
