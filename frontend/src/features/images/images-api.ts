import { ApiError, apiDelete, apiGet, apiPost } from '../../lib/api-client';
import { type StaffRole } from '../auth/auth-api';
import { parseImageUrl } from './image-url';

/** An image as returned by the API: a URL plus, for private images, when the signed URL stops working. */
export interface ImageView {
  url: string;
  expiresAt: string | null;
}

/** GET /api/v1/me/profile (Maintenance Phase 3). */
export interface MyProfile {
  id: string;
  fullName: string;
  email: string;
  role: StaffRole;
  avatar: ImageView | null;
  imageUploadsEnabled: boolean;
}

/** Which image an upload replaces. The owner manages dish images and the logo; everyone manages only their own picture. */
export type ImageTarget = { kind: 'avatar' } | { kind: 'logo' } | { kind: 'dish'; menuItemId: string };

interface UploadIntent {
  uploadId: string;
  upload: { url: string; fields: Record<string, string> };
}

const unexpected = () => new ApiError('Unexpected response from the server.', null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const ROLES: readonly string[] = ['OWNER', 'KITCHEN_STAFF', 'WAITER'];

export function parseImageView(value: unknown): ImageView | null {
  if (!isRecord(value)) return null;
  const url = parseImageUrl(value['url']);
  if (url === null) return null;
  return { url, expiresAt: typeof value['expiresAt'] === 'string' ? value['expiresAt'] : null };
}

function basePath(target: ImageTarget): string {
  if (target.kind === 'avatar') return '/me/avatar';
  if (target.kind === 'logo') return '/settings/logo';
  return `/menu-items/${encodeURIComponent(target.menuItemId)}/image`;
}

export async function fetchMyProfile(signal?: AbortSignal): Promise<MyProfile> {
  const body = await apiGet<{ profile?: unknown; imageUploadsEnabled?: unknown }>('/me/profile', { signal });
  const profile = body.profile;
  if (!isRecord(profile)) throw unexpected();
  const { id, fullName, email, role } = profile;
  if (typeof id !== 'string' || typeof fullName !== 'string' || typeof email !== 'string' || typeof role !== 'string') {
    throw unexpected();
  }
  if (!ROLES.includes(role)) throw unexpected();
  return {
    id,
    fullName,
    email,
    role: role as StaffRole,
    avatar: parseImageView(profile['avatar']),
    imageUploadsEnabled: body.imageUploadsEnabled === true,
  };
}

/** GET /api/v1/branding (public): the published logo URL, or null for the Restonex mark. */
export async function fetchBranding(signal?: AbortSignal): Promise<{ logoUrl: string | null }> {
  const body = await apiGet<{ logoUrl?: unknown }>('/branding', { signal });
  return { logoUrl: parseImageUrl(body.logoUrl) };
}

function parseIntent(value: unknown): UploadIntent {
  const uploadId = isRecord(value) ? value['uploadId'] : undefined;
  const upload = isRecord(value) ? value['upload'] : undefined;
  if (typeof uploadId !== 'string' || !isRecord(upload)) throw unexpected();
  const { url, fields } = upload;
  if (parseImageUrl(url) === null || !isRecord(fields)) throw unexpected();
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v !== 'string') throw unexpected();
    clean[k] = v;
  }
  return { uploadId, upload: { url: url as string, fields: clean } };
}

/**
 * Sends the file straight to object storage with the presigned POST (fields first, file last). XMLHttpRequest is used
 * only for upload progress. No cookies are sent to storage (withCredentials stays false).
 */
function postToStorage(
  intent: UploadIntent,
  file: File,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(intent.upload.fields)) form.append(k, v);
    form.append('Content-Type', file.type);
    form.append('file', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', intent.upload.url);
    xhr.timeout = 120_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new ApiError('The image could not be uploaded. Please try again.', xhr.status));
    };
    const failed = () => {
      reject(new ApiError('The image could not be uploaded. Check your connection and try again.', null));
    };
    xhr.onerror = failed;
    xhr.ontimeout = failed;
    xhr.onabort = () => {
      reject(new ApiError('The upload was cancelled.', null));
    };
    signal?.addEventListener('abort', () => {
      xhr.abort();
    });
    xhr.send(form);
  });
}

/** Full upload: authorise -> direct upload -> server-side verification and publication. Returns the new image. */
export async function uploadImage(
  target: ImageTarget,
  file: File,
  onProgress: (fraction: number) => void = () => undefined,
  signal?: AbortSignal,
): Promise<ImageView | null> {
  const path = basePath(target);
  const intent = parseIntent(await apiPost<unknown>(`${path}/uploads`));
  await postToStorage(intent, file, onProgress, signal);
  const body = await apiPost<Record<string, unknown>>(`${path}/uploads/${encodeURIComponent(intent.uploadId)}/confirm`, undefined, {
    // Verification and re-encoding happen on the server; allow more than the default ten seconds.
    timeoutMs: 45_000,
  });
  const key = target.kind === 'dish' ? 'image' : target.kind;
  return parseImageView(body[key]);
}

export function removeImage(target: ImageTarget): Promise<void> {
  return apiDelete(basePath(target));
}
