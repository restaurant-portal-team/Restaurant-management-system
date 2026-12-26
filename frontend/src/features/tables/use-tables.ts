import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { fetchTables, type TableChanges, updateTable } from './tables-api';

export const tablesQueryKey = ['tables'] as const;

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

export function useTablesList() {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: tablesQueryKey,
    queryFn: async ({ signal }) => {
      try {
        return await fetchTables(signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    retry: false,
  });
}

/** Edit / deactivate / reactivate. The response contains no ordering link, so the mutation cache is fine. */
export function useUpdateTable() {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: ({ id, changes }: { id: string; changes: TableChanges }) => updateTable(id, changes),
    onError: recover,
    onSettled: () => queryClient.invalidateQueries({ queryKey: tablesQueryKey }),
  });
}

export type OneTimeResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Runs a request whose response contains a one-time ordering link (create / rotate) OUTSIDE TanStack Query, so
 * the link never enters the query or mutation cache (which outlive the dialog and are not cleared on logout).
 *
 * - Each run gets a generation number and an AbortController. cancel() (dialog closed) and unmount bump the
 *   generation and abort the request; a late response is then discarded (resolves to null) and can never
 *   restore sensitive state. Note: an aborted request may still have been committed by the server; the table
 *   list is refreshed so the Owner can issue a new link.
 */
export function useOneTimeLinkRequest() {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);

  const cancel = useCallback(() => {
    generation.current += 1;
    controller.current?.abort();
    controller.current = null;
    setPending(false);
  }, []);

  useEffect(
    () => () => {
      generation.current += 1;
      controller.current?.abort();
    },
    [],
  );

  const run = useCallback(
    async <T>(request: (signal: AbortSignal) => Promise<T>): Promise<OneTimeResult<T> | null> => {
      controller.current?.abort();
      generation.current += 1;
      const id = generation.current;
      const abort = new AbortController();
      controller.current = abort;
      setPending(true);
      try {
        const value = await request(abort.signal);
        return id === generation.current ? { ok: true, value } : null;
      } catch (error: unknown) {
        if (id !== generation.current) return null;
        recover(error);
        return { ok: false, error };
      } finally {
        if (id === generation.current) {
          controller.current = null;
          setPending(false);
        }
        void queryClient.invalidateQueries({ queryKey: tablesQueryKey });
      }
    },
    [queryClient, recover],
  );

  return { pending, run, cancel };
}
