import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSession } from '../auth/use-auth';
import { fetchBranding, fetchMyProfile, type ImageTarget, removeImage, uploadImage } from './images-api';

/** Signed avatar URLs live five minutes; refresh well before that so a visible picture never expires. */
const PROFILE_REFRESH_MS = 4 * 60_000;

/** Profile query key includes the user id: a different account never sees a cached (private) URL of another. */
export const myProfileKey = (userId: string | undefined) => ['me', 'profile', userId ?? 'anonymous'] as const;
export const brandingKey = ['branding'] as const;

export function useMyProfile() {
  const session = useSession();
  const userId = session.data?.id;
  return useQuery({
    queryKey: myProfileKey(userId),
    queryFn: ({ signal }) => fetchMyProfile(signal),
    enabled: userId !== undefined,
    staleTime: PROFILE_REFRESH_MS,
    refetchInterval: PROFILE_REFRESH_MS,
    retry: 1,
  });
}

export function useBranding() {
  return useQuery({
    queryKey: brandingKey,
    queryFn: ({ signal }) => fetchBranding(signal),
    staleTime: 5 * 60_000,
    retry: 1,
  });
}

/** Query keys whose data shows the image of `target`. */
function affectedKeys(target: ImageTarget): readonly (readonly string[])[] {
  if (target.kind === 'avatar') return [['me']];
  if (target.kind === 'logo') return [brandingKey];
  return [['menu'], ['customer', 'menu']];
}

/** Upload (with progress) and removal for one image target; refreshes every view that shows it. */
export function useImageActions(target: ImageTarget) {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<number | null>(null);
  const refresh = async () => {
    await Promise.all(affectedKeys(target).map((queryKey) => queryClient.invalidateQueries({ queryKey })));
  };
  const upload = useMutation({
    mutationFn: (file: File) => {
      setProgress(0);
      return uploadImage(target, file, setProgress);
    },
    onSettled: async () => {
      setProgress(null);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => removeImage(target),
    onSettled: refresh,
  });
  return { upload, remove, progress };
}
