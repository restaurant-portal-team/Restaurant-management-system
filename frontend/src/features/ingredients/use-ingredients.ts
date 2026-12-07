import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import {
  createIngredient,
  fetchIngredients,
  type IngredientChanges,
  type NewIngredient,
  updateIngredient,
} from './ingredients-api';

export const ingredientsQueryKey = ['ingredients'] as const;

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

export function useIngredientsList() {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: ingredientsQueryKey,
    queryFn: async ({ signal }) => {
      try {
        return await fetchIngredients(signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    retry: false,
  });
}

function useIngredientMutation<TVariables, TResult>(fn: (variables: TVariables) => Promise<TResult>) {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: fn,
    onError: recover,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ingredientsQueryKey }),
  });
}

export const useCreateIngredient = () => useIngredientMutation((input: NewIngredient) => createIngredient(input));
export const useUpdateIngredient = () =>
  useIngredientMutation(({ id, changes }: { id: string; changes: IngredientChanges }) => updateIngredient(id, changes));
