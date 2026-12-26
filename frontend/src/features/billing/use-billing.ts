import {
  type QueryFunctionContext,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { ORDERS_POLL_MS, orderViewsKey } from '../orders/use-order-views';
import { tablesQueryKey } from '../tables/use-tables';
import { fetchBill, fetchBillingOrders, type PaymentInput, type PaymentState, recordPayment } from './billing-api';

const billingKey = ['billing'] as const;
const listKey = [...billingKey, 'list'] as const;
const billKey = (id: string | null) => [...billingKey, 'bill', id] as const;
const LIVE = { refetchIntervalInBackground: false, refetchOnWindowFocus: 'always', networkMode: 'always' } as const;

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

/** Polls only while one page is loaded, so older pages the owner is reading do not keep reloading. */
export function useBillingOrders(payment: PaymentState) {
  const recover = useSessionRecovery();
  return useInfiniteQuery({
    queryKey: [...listKey, payment],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }: QueryFunctionContext<readonly unknown[], string | null>) =>
      fetchBillingOrders(payment, pageParam, signal).catch(recover),
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
    ...LIVE,
    refetchInterval: (query) => ((query.state.data?.pages.length ?? 0) > 1 ? false : ORDERS_POLL_MS),
  });
}

export function useBill(id: string | null) {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: billKey(id),
    enabled: id !== null,
    queryFn: ({ signal }) => fetchBill(id ?? '', signal).catch(recover),
    retry: false,
    ...LIVE,
  });
}

export function useRecordPayment() {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: PaymentInput }) => recordPayment(id, input).catch(recover),
    // Never queue a payment offline and send it later on its own.
    networkMode: 'always',
    retry: false,
    onSuccess: async ({ bill }) => {
      // Drop requests that started before the payment, so a stale answer cannot show the order as unpaid again.
      await queryClient.cancelQueries({ queryKey: billingKey });
      queryClient.setQueryData(billKey(bill.id), bill);
    },
    onSettled: () => {
      // The payment also changes All Orders and may free the table.
      for (const queryKey of [billingKey, orderViewsKey, tablesQueryKey]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
}
