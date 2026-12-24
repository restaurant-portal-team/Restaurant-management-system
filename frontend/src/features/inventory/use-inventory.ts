import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { ingredientsQueryKey } from '../ingredients/use-ingredients';
import { fetchMovements, type MovementType } from './inventory-api';

export const movementsQueryKey = ['inventory', 'movements'] as const;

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

/** Current stock summary + the latest movements of one ingredient (for the adjustment form). */
export function useIngredientStock(ingredientId: string | null) {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: [...movementsQueryKey, 'ingredient', ingredientId],
    enabled: ingredientId !== null,
    queryFn: async ({ signal }) => {
      try {
        return await fetchMovements({ ingredientId: ingredientId ?? '', limit: 5 }, signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    retry: false,
  });
}

/** Stock history with cursor pagination ("Load more"). */
export function useMovementHistory(filters: { ingredientId?: string; type?: MovementType }) {
  const recover = useSessionRecovery();
  return useInfiniteQuery({
    queryKey: [...movementsQueryKey, 'history', filters.ingredientId ?? null, filters.type ?? null],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      try {
        return await fetchMovements({ ...filters, limit: 25, ...(pageParam ? { cursor: pageParam } : {}) }, signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
  });
}

/** After any mutation outcome, refresh the authoritative stock everywhere it is shown. */
export function useRefreshStock() {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: movementsQueryKey }),
      queryClient.invalidateQueries({ queryKey: ingredientsQueryKey }),
    ]);
  }, [queryClient]);
}
