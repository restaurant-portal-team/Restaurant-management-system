import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeQrPixels } from '../../test/qr-decoder';
import { downloadQrPng, QR_MIN_PIXELS, QR_QUIET_ZONE, qrFileName, qrMatrix, qrScale, renderQrBitmap } from './qr-image';

const token = (seed: string) => seed.repeat(43).slice(0, 43);
const URLS = [
  `http://localhost:5173/menu#table=${token('Ab9_-')}`,
  `https://restonex.example.com/menu#table=${token('Zz0x')}`,
  `https://a-very-long-subdomain.of.the.public.restaurant-domain.example.com:8443/menu#table=${token('q-_7')}`,
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('QR image generation (verified with an independent decoder)', () => {
  it.each(URLS)('the rendered PNG pixels decode back to the exact URL: %s', (url) => {
    const matrix = qrMatrix(url);
    const scale = qrScale(matrix.length);
    const bitmap = renderQrBitmap(matrix, scale);
    const decoded = decodeQrPixels(bitmap.width, bitmap.height, bitmap.data);
    expect(decoded.text).toBe(url);
    expect(decoded.errorCorrection).toBe('M');
    expect(decoded.scale).toBe(scale);
    expect(decoded.quietZoneModules).toBe(QR_QUIET_ZONE);
    expect(bitmap.width).toBeGreaterThanOrEqual(QR_MIN_PIXELS);
  });

  it('uses integer module scaling and a white quiet zone', () => {
    const matrix = qrMatrix(URLS[0] ?? '');
    const scale = qrScale(matrix.length);
    expect(Number.isInteger(scale)).toBe(true);
    const bitmap = renderQrBitmap(matrix, scale);
    const margin = QR_QUIET_ZONE * scale;
    // Every quiet-zone pixel is checked with the same comparison as before (channel value === 255). Failures are
    // counted, with a few coordinates kept for diagnostics, and asserted once (approved test-only optimisation).
    let checked = 0;
    let invalid = 0;
    const samples: string[] = [];
    for (let y = 0; y < bitmap.height; y += 1) {
      for (let x = 0; x < bitmap.width; x += 1) {
        const inside = x >= margin && y >= margin && x < bitmap.width - margin && y < bitmap.height - margin;
        if (inside) continue;
        checked += 1;
        if (bitmap.data[(y * bitmap.width + x) * 4] !== 255) {
          invalid += 1;
          if (samples.length < 5) samples.push(`${String(x)},${String(y)}`);
        }
      }
    }
    const innerWidth = bitmap.width - 2 * margin;
    const innerHeight = bitmap.height - 2 * margin;
    expect(checked, 'every quiet-zone pixel was checked').toBe(bitmap.width * bitmap.height - innerWidth * innerHeight);
    expect({ invalid, samples }, 'non-white quiet-zone pixels').toEqual({ invalid: 0, samples: [] });
  });

  it('a corrupted image fails independent verification (the decoder is not a rubber stamp)', () => {
    const matrix = qrMatrix(URLS[1] ?? '');
    const scale = qrScale(matrix.length);
    const bitmap = renderQrBitmap(matrix, scale);
    // Invert a block of data modules in the bottom-right region.
    const n = matrix.length;
    for (let row = n - 6; row < n - 1; row += 1) {
      for (let col = n - 6; col < n - 1; col += 1) {
        const cy = (row + QR_QUIET_ZONE) * scale + Math.floor(scale / 2);
        const cx = (col + QR_QUIET_ZONE) * scale + Math.floor(scale / 2);
        for (let y = cy - Math.floor(scale / 2); y < cy - Math.floor(scale / 2) + scale; y += 1) {
          for (let x = cx - Math.floor(scale / 2); x < cx - Math.floor(scale / 2) + scale; x += 1) {
            const i = (y * bitmap.width + x) * 4;
            const v = (bitmap.data[i] ?? 0) < 128 ? 255 : 0;
            bitmap.data[i] = v;
            bitmap.data[i + 1] = v;
            bitmap.data[i + 2] = v;
          }
        }
      }
    }
    expect(() => decodeQrPixels(bitmap.width, bitmap.height, bitmap.data)).toThrow();
  });

  it('names the file after the table', () => {
    expect(qrFileName(12)).toBe('table-12-qr.png');
  });

  it('downloads through a temporary object URL that is revoked right after the click', async () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:qr-test');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const canvas = document.createElement('canvas');
    canvas.toBlob = (callback: BlobCallback) => {
      callback(new Blob(['png'], { type: 'image/png' }));
    };
    await expect(downloadQrPng(canvas, 'table-3-qr.png')).resolves.toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(document.querySelector('a[download]')).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:qr-test');
    vi.useRealTimers();
  });
});
