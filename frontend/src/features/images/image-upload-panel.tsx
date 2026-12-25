import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { Spinner } from '../../components/ui/spinner';
import { ApiError } from '../../lib/api-client';
import { cn } from '../../lib/cn';
import type { ImageTarget } from './images-api';
import { ACCEPT_ATTRIBUTE, imageFileProblem } from './image-url';
import { useImageActions } from './use-images';

function friendly(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'Too many uploads right now. Please wait a minute and try again.';
    if (error.status === 503) return 'Image uploads are temporarily unavailable. Please try again later.';
    if (error.status === 409) return 'The image was changed at the same time. Please check it and try again.';
    return error.message;
  }
  return 'Something went wrong. Please try again.';
}

/**
 * Upload / preview / replace / remove for one image (Maintenance Phase 3). The file goes straight to object storage;
 * the server verifies and re-encodes it before it is shown anywhere. `children(previewUrl)` renders the current image
 * (or the local preview of the picked file).
 */
export function ImageUploadPanel({
  target,
  hasImage,
  enabled,
  label,
  hint = 'JPG, PNG or WebP, up to 5 MB. Photos are resized and their location data is removed.',
  children,
  className,
}: {
  target: ImageTarget;
  hasImage: boolean;
  enabled: boolean;
  /** e.g. "profile picture", "logo", "dish photo". */
  label: string;
  hint?: string;
  children: (previewUrl: string | null) => ReactNode;
  className?: string;
}) {
  const { upload, remove, progress } = useImageActions(target);
  const inputRef = useRef<HTMLInputElement>(null);
  // The picked file and its local object URL (preview) live together; the URL is revoked when replaced or unmounted.
  const [picked, setPicked] = useState<{ file: File; url: string } | null>(null);
  const file = picked?.file ?? null;
  const previewUrl = picked?.url ?? null;
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const hintId = useId();
  const problemId = useId();
  const busy = upload.isPending || remove.isPending;

  useEffect(
    () => () => {
      if (picked) URL.revokeObjectURL(picked.url);
    },
    [picked],
  );
  const setFile = (next: File | null) => {
    setPicked(next ? { file: next, url: URL.createObjectURL(next) } : null);
  };

  const pick = (picked: File | undefined) => {
    setNotice(null);
    setConfirmRemove(false);
    if (!picked) return;
    const issue = imageFileProblem(picked);
    setProblem(issue);
    setFile(issue === null ? picked : null);
  };

  const save = () => {
    if (!file) return;
    setProblem(null);
    upload.mutate(file, {
      onSuccess: () => {
        setFile(null);
        setNotice(`Your ${label} was updated.`);
      },
      onError: (error) => {
        setProblem(friendly(error));
      },
    });
  };

  const doRemove = () => {
    setProblem(null);
    remove.mutate(undefined, {
      onSuccess: () => {
        setConfirmRemove(false);
        setNotice(`The ${label} was removed.`);
      },
      onError: (error) => {
        setProblem(friendly(error));
      },
    });
  };

  return (
    <div className={cn('flex flex-col gap-5 sm:flex-row sm:items-center', className)}>
      <div className="relative shrink-0 self-center sm:self-auto">
        {children(previewUrl)}
        {upload.isPending ? (
          <span className="absolute inset-0 grid place-items-center rounded-[inherit] bg-black/35 text-white">
            <Spinner label={`Uploading ${label}`} />
          </span>
        ) : null}
      </div>

      <div className="min-w-0 flex-1 space-y-3">
        {!enabled ? (
          <p className="text-sm text-ink-muted">Image uploads are not enabled on this server yet.</p>
        ) : (
          <>
            <input
              ref={inputRef}
              type="file"
              accept={ACCEPT_ATTRIBUTE}
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                pick(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            <div className="flex flex-wrap gap-2">
              {file ? (
                <>
                  <Button onClick={save} disabled={busy}>
                    <Icon name="check" className="size-4" />
                    {upload.isPending ? 'Uploading…' : `Save ${label}`}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setFile(null);
                      setProblem(null);
                    }}
                  >
                    Cancel
                  </Button>
                </>
              ) : (
                <Button
                  variant={hasImage ? 'secondary' : 'primary'}
                  disabled={busy}
                  aria-describedby={problem ? `${hintId} ${problemId}` : hintId}
                  onClick={() => inputRef.current?.click()}
                >
                  <Icon name="image" className="size-4" />
                  {hasImage ? `Replace ${label}` : `Upload ${label}`}
                </Button>
              )}
              {hasImage && !file ? (
                confirmRemove ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <Button variant="secondary" onClick={doRemove} disabled={busy} className="text-danger">
                      {remove.isPending ? <Spinner label="Removing" /> : null}
                      Yes, remove
                    </Button>
                    <Button variant="ghost" disabled={busy} onClick={() => {
                        setConfirmRemove(false);
                      }}>
                      Keep it
                    </Button>
                  </span>
                ) : (
                  <Button variant="ghost" disabled={busy} onClick={() => {
                      setConfirmRemove(true);
                    }}>
                    <Icon name="trash" className="size-4" />
                    Remove
                  </Button>
                )
              ) : null}
            </div>

            {progress !== null ? (
              <div
                role="progressbar"
                aria-label={`Uploading ${label}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(progress * 100)}
                className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-surface-sunken"
              >
                <div
                  className="h-full rounded-full bg-brand-600 transition-[width] duration-200 motion-reduce:transition-none"
                  style={{ width: `${String(Math.max(4, Math.round(progress * 100)))}%` }}
                />
              </div>
            ) : null}

            <p id={hintId} className="text-xs text-ink-muted">
              {hint}
            </p>
          </>
        )}
        {problem ? (
          <p id={problemId} role="alert" className="text-sm text-danger">
            {problem}
          </p>
        ) : null}
        <p role="status" className={cn('text-sm text-success', notice ? '' : 'sr-only')}>
          {notice ?? ''}
        </p>
      </div>
    </div>
  );
}
