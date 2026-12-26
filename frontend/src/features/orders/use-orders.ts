import { useMutation, useQuery } from '@tanstack/react-query';
import { fetchPublicMenu, type OrderLineInput, placeOrder, verifyTable } from './order-api';

export const customerMenuKey = ['customer', 'menu'] as const;
export const tableKey = (tableToken: string) => ['customer', 'table', tableToken] as const;

/** The live public menu; refreshed when the guest comes back to the tab. */
export function useCustomerMenu() {
  return useQuery({ queryKey: customerMenuKey, queryFn: ({ signal }) => fetchPublicMenu(signal), staleTime: 30_000 });
}

export function useVerifiedTable(tableToken: string | null) {
  return useQuery({
    queryKey: tableKey(tableToken ?? ''),
    queryFn: () => verifyTable(tableToken ?? ''),
    enabled: tableToken !== null,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

export function usePlaceOrder() {
  return useMutation({
    mutationFn: (input: { tableToken: string; trackingToken: string; items: OrderLineInput[] }) => placeOrder(input),
  });
}
