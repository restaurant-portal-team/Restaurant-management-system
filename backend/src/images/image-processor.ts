import sharp, { type Metadata, type ResizeOptions, type SharpOptions } from 'sharp';
import type { ImageKind } from '../generated/prisma/enums.js';
import { MAX_INPUT_DIMENSION, MAX_INPUT_PIXELS } from './image-keys.js';

/** Reason codes returned to the client (stable, no internal detail). */
export type ImageRejection = 'UNSUPPORTED_FORMAT' | 'MALFORMED' | 'ANIMATED' | 'DIMENSIONS' | 'EMPTY';

export class ImageRejectedError extends Error {
  override readonly name = 'ImageRejectedError';
  constructor(readonly reason: ImageRejection) {
    super(reason);
  }
}

export class ProcessorBusyError extends Error {
  override readonly name = 'ProcessorBusyError';
}

export interface ProcessedImage {
  data: Buffer;
  width: number;
  height: number;
  sourceFormat: 'jpeg' | 'png' | 'webp';
}

/** Output geometry per kind (decision D7): dish 1600 px inside, avatar 512 px square cover, logo 1024 px inside. */
const GEOMETRY: Record<ImageKind, ResizeOptions> = {
  DISH: { width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true },
  AVATAR: { width: 512, height: 512, fit: 'cover', position: 'centre' },
  LOGO: { width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true },
};

const PROCESSING_TIMEOUT_SECONDS = 15;

// No libvips operation cache (memory), one libvips thread per image; parallelism is bounded by the limiter below.
sharp.cache(false);
sharp.concurrency(1);

/** Magic bytes: the only formats accepted (JPEG, PNG, WebP). SVG, GIF, HEIC, TIFF, executables, ... are rejected. */
export function sniffFormat(bytes: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'png';
  }
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return 'webp';
  }
  return null;
}

/** APNG carries an acTL chunk before the first IDAT; animated WebP an ANIM chunk. Both are rejected. */
export function isAnimated(bytes: Buffer, format: 'jpeg' | 'png' | 'webp'): boolean {
  if (format === 'png') {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString('latin1', offset + 4, offset + 8);
      if (type === 'acTL') return true;
      if (type === 'IDAT' || type === 'IEND') return false;
      offset += 12 + length;
    }
    return false;
  }
  if (format === 'webp') {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const type = bytes.toString('latin1', offset, offset + 4);
      const length = bytes.readUInt32LE(offset + 4);
      if (type === 'ANIM' || type === 'ANMF') return true;
      if (type === 'VP8X' && length >= 1 && offset + 8 < bytes.length && ((bytes[offset + 8] ?? 0) & 0x02) !== 0) return true;
      offset += 8 + length + (length % 2);
    }
  }
  return false;
}

/**
 * Verifies and re-encodes the EXACT bytes that were downloaded (never re-reads the staging object), so a staging object
 * replaced after the download can never be promoted. Output: WebP, auto-rotated, without EXIF/GPS/XMP/ICC metadata.
 */
export async function processImage(bytes: Buffer, kind: ImageKind): Promise<ProcessedImage> {
  if (bytes.length === 0) throw new ImageRejectedError('EMPTY');
  const format = sniffFormat(bytes);
  if (format === null) throw new ImageRejectedError('UNSUPPORTED_FORMAT');
  if (isAnimated(bytes, format)) throw new ImageRejectedError('ANIMATED');

  const options: SharpOptions = { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', animated: false };
  let metadata: Metadata;
  try {
    metadata = await sharp(bytes, options).metadata();
  } catch {
    throw new ImageRejectedError('MALFORMED');
  }
  if (metadata.format !== format) throw new ImageRejectedError('UNSUPPORTED_FORMAT');
  if ((metadata.pages ?? 1) > 1) throw new ImageRejectedError('ANIMATED');
  const { width, height } = metadata;
  if (width < 1 || height < 1 || width > MAX_INPUT_DIMENSION || height > MAX_INPUT_DIMENSION || width * height > MAX_INPUT_PIXELS) {
    throw new ImageRejectedError('DIMENSIONS');
  }
  try {
    const { data, info } = await sharp(bytes, options)
      .timeout({ seconds: PROCESSING_TIMEOUT_SECONDS })
      .rotate()
      .resize(GEOMETRY[kind])
      .webp({ quality: 82, effort: 4 })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, sourceFormat: format };
  } catch {
    throw new ImageRejectedError('MALFORMED');
  }
}

/** Bounded processing: at most `limit` images decode at once, at most `queue` wait; beyond that the caller gets 503. */
export class ProcessingLimiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly limit = 2,
    private readonly queue = 8,
  ) {}

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      if (this.waiting.length >= this.queue) throw new ProcessorBusyError('image processing busy');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await job();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
