import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api-client';
import type { KitchenOrder, KitchenTransition } from './kitchen-api';

/** Safe, user-facing text for a failed order request. `forbidden` is the role-specific 403 text. */
export function orderErrorMessage(error: unknown, fallback: string, forbidden: string): string {
  if (error instanceof ApiError) {
    if (error.status === null) return error.message;
    if (error.status === 401) return 'Your session has ended. Please sign in again.';
    if (error.status === 403) return forbidden;
    if (error.status === 429) return 'Too many requests. Please wait a moment and try again.';
    if (error.message !== 'The request failed.') return error.message;
  }
  return fallback;
}

export function kitchenErrorMessage(error: unknown, fallback: string): string {
  return orderErrorMessage(error, fallback, 'Your account can no longer use the kitchen.');
}

/** Re-renders every 30 s so "waiting" times stay current between polls. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [intervalMs]);
  return now;
}

interface TransitionMutation {
  mutate: (
    orderId: string,
    options: {
      onSuccess: (result: KitchenTransition) => void;
      onError: (error: unknown) => void;
      onSettled: () => void;
    },
  ) => void;
}

/** Notice, problem and focus handling shared by the accept (F12) and mark-ready (F13) actions. */
export function useKitchenAction(
  mutation: TransitionMutation,
  text: { done: (orderNumber: number) => string; failed: (orderNumber: number) => string },
) {
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Set in the click itself (the mutation's own state arrives a tick later), so a double click cannot send twice.
  const [busyId, setBusyId] = useState<string | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);

  return {
    notice,
    problem,
    listHeading,
    busyId,
    dismiss: () => {
      setProblem(null);
    },
    run: (order: KitchenOrder) => {
      setNotice(null);
      setProblem(null);
      setBusyId(order.id);
      mutation.mutate(order.id, {
        onSuccess: () => {
          setNotice(text.done(order.orderNumber));
          // The card leaves the list: keep keyboard focus on the list instead of <body>.
          listHeading.current?.focus();
        },
        onError: (error) => {
          setProblem(kitchenErrorMessage(error, text.failed(order.orderNumber)));
        },
        onSettled: () => {
          setBusyId(null);
        },
      });
    },
  };
}
