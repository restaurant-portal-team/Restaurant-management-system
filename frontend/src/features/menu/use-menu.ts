import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../../lib/api-client';
import { sessionQueryKey } from '../auth/use-auth';
import {
  type CategoryChanges,
  createCategory,
  createMenuItem,
  fetchCategories,
  fetchMenuItems,
  type MenuItemChanges,
  type NewCategory,
  type NewMenuItem,
  updateCategory,
  updateMenuItem,
} from './menu-api';

export const menuQueryKey = ['menu'] as const;
const categoriesKey = [...menuQueryKey, 'categories'] as const;
const itemsKey = [...menuQueryKey, 'items'] as const;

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

function useMenuQuery<T>(key: readonly string[], fn: (signal: AbortSignal) => Promise<T>) {
  const recover = useSessionRecovery();
  return useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      try {
        return await fn(signal);
      } catch (error: unknown) {
        recover(error);
        throw error;
      }
    },
    retry: false,
  });
}

export const useMenuCategories = () => useMenuQuery(categoriesKey, fetchCategories);
export const useMenuItems = () => useMenuQuery(itemsKey, fetchMenuItems);

/** Every menu mutation refreshes both lists (category counts depend on dishes and vice versa). */
function useMenuMutation<TVariables, TResult>(fn: (variables: TVariables) => Promise<TResult>) {
  const queryClient = useQueryClient();
  const recover = useSessionRecovery();
  return useMutation({
    mutationFn: fn,
    onError: recover,
    onSettled: () => queryClient.invalidateQueries({ queryKey: menuQueryKey }),
  });
}

export const useCreateCategory = () => useMenuMutation((input: NewCategory) => createCategory(input));
export const useUpdateCategory = () =>
  useMenuMutation(({ id, changes }: { id: string; changes: CategoryChanges }) => updateCategory(id, changes));
export const useCreateMenuItem = () => useMenuMutation((input: NewMenuItem) => createMenuItem(input));
export const useUpdateMenuItem = () =>
  useMenuMutation(({ id, changes }: { id: string; changes: MenuItemChanges }) => updateMenuItem(id, changes));
