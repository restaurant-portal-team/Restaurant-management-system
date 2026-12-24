import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import { menuQueryKey } from '../menu/use-menu';
import { fetchRecipe, type RecipeLineInput, saveRecipe } from './recipe-api';

/** Under the menu key, so every menu mutation (and every recipe save) refreshes dish lists and recipes together. */
export const recipeQueryKey = (menuItemId: string) => [...menuQueryKey, 'recipe', menuItemId] as const;

function useRecover() {
  const queryClient = useQueryClient();
  return (error: unknown) => {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      void queryClient.invalidateQueries({ queryKey: sessionQueryKey });
    }
  };
}

export function useRecipe(menuItemId: string) {
  const recover = useRecover();
  return useQuery({
    queryKey: recipeQueryKey(menuItemId),
    queryFn: async ({ signal }) => {
      try {
        return await fetchRecipe(menuItemId, signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    retry: false,
  });
}

export function useSaveRecipe() {
  const queryClient = useQueryClient();
  const recover = useRecover();
  return useMutation({
    mutationFn: ({ menuItemId, lines }: { menuItemId: string; lines: RecipeLineInput[] }) =>
      saveRecipe(menuItemId, lines),
    onError: recover,
    onSettled: () => queryClient.invalidateQueries({ queryKey: menuQueryKey }),
  });
}
