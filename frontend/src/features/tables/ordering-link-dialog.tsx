import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog } from '../../components/ui/dialog';
import { FormField } from '../../components/ui/form-field';
import { Icon } from '../../components/ui/icon';
import { clearQrCanvas, downloadQrPng, drawQrCanvas, qrFileName } from './qr-image';
import type { OrderingLink } from './tables-api';

export interface OrderingLinkState {
  tableNumber: number;
  label: string | null;
  link: OrderingLink;
  reason: 'created' | 'rotated';
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLoopbackLink(url: string): boolean {
  try {
    return LOOPBACK.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Shows a table's ordering link and QR code ONCE. The link lives only in the parent's component state while
 * this dialog is open; closing or unmounting clears the canvas pixels and drops every reference. The server
 * keeps only a hash, so the link and QR cannot be shown again; a new link replaces the old one.
 */
export function OrderingLinkDialog({ state, onClose }: { state: OrderingLinkState | null; onClose: () => void }) {
  const [copied, setCopied] = useState<'yes' | 'manual' | null>(null);
  const [downloadState, setDownloadState] = useState<'done' | 'failed' | null>(null);
  const [qrReady, setQrReady] = useState<boolean | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const url = state?.link.url ?? null;
  const caption = state ? `Table ${String(state.tableNumber)}${state.label ? ` · ${state.label}` : ''}` : '';

  useEffect(() => {
    const canvas = canvasRef.current;
    if (url === null || !canvas) return;
    setQrReady(drawQrCanvas(canvas, url, caption));
    return () => {
      clearQrCanvas(canvas);
    };
  }, [url, caption]);

  function close() {
    setCopied(null);
    setDownloadState(null);
    setQrReady(null);
    clearQrCanvas(canvasRef.current);
    onClose();
  }

  async function copy() {
    if (url === null) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied('yes');
    } catch {
      inputRef.current?.select();
      setCopied('manual');
    }
  }

  async function download() {
    if (!state || !canvasRef.current) return;
    setDownloadState((await downloadQrPng(canvasRef.current, qrFileName(state.tableNumber))) ? 'done' : 'failed');
  }

  const title = state
    ? state.reason === 'created'
      ? `Table ${String(state.tableNumber)} was added`
      : `New ordering link for Table ${String(state.tableNumber)}`
    : 'Ordering link';

  return (
    <Dialog
      open={state !== null}
      onClose={close}
      title={title}
      description="Copy the link or download the QR code now. They are shown only once: after you close this window they cannot be retrieved again (you would have to create a new link)."
      footer={<Button onClick={close}>Done</Button>}
    >
      {state && url !== null ? (
        <div className="space-y-3.5">
          {/* Always white: the QR must print and scan with dark modules on a light background in both themes. */}
          <div className="flex flex-col items-center gap-3 rounded-lg border border-line bg-white p-4">
            <canvas
              ref={canvasRef}
              role="img"
              aria-label={`QR code for Table ${String(state.tableNumber)}`}
              className="h-auto w-48 max-w-full [image-rendering:pixelated]"
            />
            {qrReady === false ? (
              <p role="alert" className="text-sm text-danger">
                This browser cannot draw the QR code. Copy the link instead.
              </p>
            ) : null}
          </div>

          <FormField label={`Ordering link for Table ${String(state.tableNumber)}`}>
            <input
              readOnly
              value={url}
              ref={inputRef}
              autoComplete="off"
              spellCheck={false}
              onFocus={(e) => {
                e.target.select();
              }}
              className="block h-9 w-full rounded-lg border border-line bg-surface-sunken px-3 font-mono text-xs text-ink focus:border-brand-500 focus:ring-3 focus:ring-brand-500/15 focus:outline-none"
            />
          </FormField>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                void copy();
              }}
            >
              <Icon name={copied === 'yes' ? 'check' : 'copy'} className="size-4" />
              {copied === 'yes' ? 'Copied' : 'Copy link'}
            </Button>
            <Button
              variant="secondary"
              disabled={qrReady !== true}
              onClick={() => {
                void download();
              }}
            >
              <Icon name="download" className="size-4" />
              Download QR (PNG)
            </Button>
          </div>
          <p role="status" aria-live="polite" className="text-[0.8125rem] text-ink-muted">
            {copied === 'yes'
              ? 'Link copied to the clipboard.'
              : copied === 'manual'
                ? 'Press Ctrl+C to copy the selected link.'
                : downloadState === 'done'
                  ? `Saved ${qrFileName(state.tableNumber)}. Print it at 100% scale.`
                  : downloadState === 'failed'
                    ? 'The QR image could not be saved. Copy the link instead.'
                    : ''}
          </p>

          {isLoopbackLink(url) ? (
            <p className="flex gap-2 rounded-lg bg-surface-sunken px-3 py-2.5 text-xs text-ink-muted">
              <Icon name="info" className="mt-px size-4 shrink-0" />
              This is a local development link (localhost). A phone scanning this QR code cannot open it, because
              localhost on the phone means the phone itself. Printed QR codes need the public web address.
            </p>
          ) : null}
          <p className="flex gap-2 rounded-lg bg-warning/12 px-3 py-2.5 text-xs text-warning">
            <Icon name="alert" className="mt-px size-4 shrink-0" />
            Anyone with this link can open the ordering page for this table. Keep printed codes on the table they belong
            to, and create a new link if one is lost.
          </p>
        </div>
      ) : null}
    </Dialog>
  );
}
