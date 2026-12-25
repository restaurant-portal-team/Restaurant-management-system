import sharp from 'sharp';
import {
  animatedWebp,
  apng,
  bombPng,
  EXE,
  GIF,
  jpegWithGps,
  overPixelLimitJpeg,
  png,
  SVG,
  truncatedJpeg,
  webp,
} from '../../test/support/image-fixtures.js';
import { ImageRejectedError, isAnimated, processImage, ProcessingLimiter, ProcessorBusyError, sniffFormat } from './image-processor.js';

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ImageRejectedError);
    return (error as ImageRejectedError).reason;
  }
  throw new Error('expected a rejection');
}

describe('image processor (Maintenance Phase 3)', () => {
  it('accepts JPEG, PNG and WebP and always outputs WebP', async () => {
    for (const input of [await jpegWithGps(), await png(), await webp()]) {
      const out = await processImage(input, 'DISH');
      expect(sniffFormat(out.data)).toBe('webp');
      expect((await sharp(out.data).metadata()).format).toBe('webp');
    }
  });

  it('strips EXIF / GPS / camera metadata', async () => {
    const input = await jpegWithGps();
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const out = await processImage(input, 'AVATAR');
    const meta = await sharp(out.data).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(out.data.includes(Buffer.from('Secret Model'))).toBe(false);
    expect(out.data.includes(Buffer.from('GPS'))).toBe(false);
  });

  it('resizes per kind: avatar 512x512 cover, dish within 1600 px, small images never enlarged', async () => {
    const avatar = await processImage(await jpegWithGps(1200, 900), 'AVATAR');
    expect([avatar.width, avatar.height]).toEqual([512, 512]);
    const dish = await processImage(await jpegWithGps(4000, 2000), 'DISH');
    expect([dish.width, dish.height]).toEqual([1600, 800]);
    const small = await processImage(await png(300, 200), 'DISH');
    expect([small.width, small.height]).toEqual([300, 200]);
    const logo = await processImage(await png(2048, 1024), 'LOGO');
    expect([logo.width, logo.height]).toEqual([1024, 512]);
    expect((await sharp(logo.data).metadata()).hasAlpha).toBe(true);
  });

  it.each([
    ['SVG (script inside)', SVG, 'UNSUPPORTED_FORMAT'],
    ['GIF', GIF, 'UNSUPPORTED_FORMAT'],
    ['Windows executable', EXE, 'UNSUPPORTED_FORMAT'],
    ['empty file', Buffer.alloc(0), 'EMPTY'],
    ['JPEG magic with garbage', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(500, 7)]), 'MALFORMED'],
  ])('rejects %s', async (_label, input, reason) => {
    expect(await rejection(processImage(input, 'DISH'))).toBe(reason);
  });

  it('rejects a truncated JPEG', async () => {
    expect(await rejection(processImage(await truncatedJpeg(), 'DISH'))).toBe('MALFORMED');
  });

  it('rejects animated PNG and animated WebP before decoding', async () => {
    const a = await apng();
    expect(isAnimated(a, 'png')).toBe(true);
    expect(await rejection(processImage(a, 'DISH'))).toBe('ANIMATED');
    const w = animatedWebp();
    expect(isAnimated(w, 'webp')).toBe(true);
    expect(await rejection(processImage(w, 'DISH'))).toBe('ANIMATED');
    expect(isAnimated(await png(), 'png')).toBe(false);
    expect(isAnimated(await webp(), 'webp')).toBe(false);
  });

  it('rejects a decompression bomb (10000 x 10000 in a small file) and images over 40 MP', async () => {
    const bomb = await bombPng();
    expect(bomb.length).toBeLessThan(5 * 1024 * 1024);
    expect(['DIMENSIONS', 'MALFORMED']).toContain(await rejection(processImage(bomb, 'DISH')));
    expect(['DIMENSIONS', 'MALFORMED']).toContain(await rejection(processImage(await overPixelLimitJpeg(), 'DISH')));
  }, 60_000);

  it('the limiter bounds concurrency and refuses work beyond its queue', async () => {
    const limiter = new ProcessingLimiter(1, 1);
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const job = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await gate;
      active -= 1;
    };
    const first = limiter.run(job);
    const second = limiter.run(job);
    await expect(limiter.run(job)).rejects.toBeInstanceOf(ProcessorBusyError);
    release();
    await Promise.all([first, second]);
    expect(peak).toBe(1);
  });
});
