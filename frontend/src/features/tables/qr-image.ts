import qrcode from 'qrcode-generator';

/**
 * F06 QR codes, generated entirely in the browser (no network, no external service).
 *
 * Reliability for printing: error correction level M, a 4-module quiet zone (ISO/IEC 18004 minimum), integer
 * pixels per module (no anti-aliasing) and at least 1024 px for the code itself. The PNG has a white
 * background in every theme, with a caption below the code.
 */
export const QR_QUIET_ZONE = 4;
export const QR_MIN_PIXELS = 1024;
const CAPTION_HEIGHT_RATIO = 0.16;

export type QrMatrix = boolean[][];

export function qrMatrix(text: string): QrMatrix {
  const qr = qrcode(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_unused, col) => qr.isDark(row, col)));
}

/** Integer pixels per module so that the code (with quiet zone) is at least minPixels wide. */
export function qrScale(moduleCount: number, minPixels = QR_MIN_PIXELS): number {
  return Math.max(1, Math.ceil(minPixels / (moduleCount + 2 * QR_QUIET_ZONE)));
}

export interface QrBitmap {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Uint8ClampedArray;
}

/** Pure rendering of the matrix to RGBA pixels: black modules on white, with the quiet zone. */
export function renderQrBitmap(matrix: QrMatrix, scale: number): QrBitmap {
  const modules = matrix.length + 2 * QR_QUIET_ZONE;
  const width = modules * scale;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  matrix.forEach((cells, row) => {
    cells.forEach((dark, col) => {
      if (!dark) return;
      const top = (row + QR_QUIET_ZONE) * scale;
      const left = (col + QR_QUIET_ZONE) * scale;
      for (let y = top; y < top + scale; y += 1) {
        for (let x = left; x < left + scale; x += 1) {
          const i = (y * width + x) * 4;
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
        }
      }
    });
  });
  return { width, height: width, data };
}

/**
 * Draws the QR code and caption onto the canvas. Returns false if the browser has no 2D canvas.
 * The text is drawn as pixels (no HTML), so labels cannot inject markup.
 */
export function drawQrCanvas(canvas: HTMLCanvasElement, text: string, caption: string): boolean {
  const context = canvas.getContext('2d');
  if (!context) return false;
  const matrix = qrMatrix(text);
  const bitmap = renderQrBitmap(matrix, qrScale(matrix.length));
  const captionHeight = Math.round(bitmap.width * CAPTION_HEIGHT_RATIO);
  canvas.width = bitmap.width;
  canvas.height = bitmap.height + captionHeight;
  context.imageSmoothingEnabled = false;
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const image = context.createImageData(bitmap.width, bitmap.height);
  image.data.set(bitmap.data);
  context.putImageData(image, 0, 0);
  context.fillStyle = '#000000';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.font = `600 ${String(Math.round(captionHeight * 0.42))}px system-ui, sans-serif`;
  context.fillText(caption, canvas.width / 2, bitmap.height + captionHeight / 2, canvas.width * 0.9);
  return true;
}

/** Releases the pixel buffer (best effort; browsers decide when memory is actually reclaimed). */
export function clearQrCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export function qrFileName(tableNumber: number): string {
  return `table-${String(tableNumber)}-qr.png`;
}

/** Downloads the canvas as PNG through a temporary object URL that is revoked right after the click. */
export function downloadQrPng(canvas: HTMLCanvasElement, fileName: string): Promise<boolean> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        resolve(false);
        return;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      document.body.append(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 0);
      }
      resolve(true);
    }, 'image/png');
  });
}
