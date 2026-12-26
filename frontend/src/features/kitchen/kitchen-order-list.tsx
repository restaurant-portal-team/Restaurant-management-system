import type { ReactNode } from 'react';
import { OrderListFrame, type OrderListMessages, type OrderListText } from '../orders/order-list-frame';
import type { KitchenListStatus, KitchenOrder } from './kitchen-api';
import { kitchenErrorMessage } from './kitchen-shared';
import { useKitchenQueue } from './use-kitchen';

interface KitchenOrderListProps extends OrderListText, OrderListMessages {
  status: KitchenListStatus;
  renderOrder: (order: KitchenOrder, now: number) => ReactNode;
}

/** One polled kitchen list in the shared order frame. */
export function KitchenOrderList({ status, ...frame }: KitchenOrderListProps) {
  const { data, error, isPending, isError, isFetching, refetch } = useKitchenQueue(status);
  return (
    <OrderListFrame
      eyebrow="Kitchen"
      errorMessage={kitchenErrorMessage}
      queue={{
        orders: data,
        error,
        isPending,
        isError,
        isFetching,
        refetch: () => {
          void refetch();
        },
      }}
      {...frame}
    />
  );
}
