import sharp from 'sharp';

/** Test images generated in memory (Maintenance Phase 3). */
export async function jpegWithGps(width = 1200, height = 900): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 80, b: 40 } } })
    .withExif({
      IFD0: { Make: 'TestCam', Model: 'Secret Model', Copyright: 'zz-mp3' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '31/1 31/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '74/1 20/1 0/1' },
    })
    .jpeg({ quality: 80 })
    .toBuffer();
}

export async function png(width = 300, height = 200, alpha = true): Promise<Buffer> {
  return sharp({ create: { width, height, channels: alpha ? 4 : 3, background: { r: 10, g: 120, b: 200, alpha: 0.5 } } })
    .png()
    .toBuffer();
}

export async function webp(width = 640, height = 480): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 160, b: 90 } } })
    .webp()
    .toBuffer();
}

/** A small file that decodes to a huge image (decompression bomb): 10000 x 10000 pixels. */
export async function bombPng(): Promise<Buffer> {
  return sharp({ create: { width: 10_000, height: 10_000, channels: 3, background: { r: 0, g: 0, b: 0 } }, limitInputPixels: false })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** 7000 x 6000 = 42 MP: within 8000 px per side but over the 40 MP limit. */
export async function overPixelLimitJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 7000, height: 6000, channels: 3, background: { r: 0, g: 0, b: 0 } }, limitInputPixels: false })
    .jpeg({ quality: 10 })
    .toBuffer();
}

export const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
export const GIF = Buffer.from('474946383961010001000000002c00000000010001000002024401003b', 'hex');
export const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]);

/** A PNG with an acTL chunk before IDAT (APNG). */
export async function apng(): Promise<Buffer> {
  const base = await png(20, 20, false);
  const acTL = Buffer.alloc(20);
  acTL.writeUInt32BE(8, 0);
  acTL.write('acTL', 4, 'latin1');
  acTL.writeUInt32BE(2, 8);
  acTL.writeUInt32BE(0, 12);
  // CRC is not validated by the pre-decode check.
  const ihdrEnd = 8 + 25; // signature + IHDR chunk (13 data bytes + 12)
  return Buffer.concat([base.subarray(0, ihdrEnd), acTL, base.subarray(ihdrEnd)]);
}

/** A WebP container whose VP8X header marks it as animated. */
export function animatedWebp(): Buffer {
  const vp8x = Buffer.alloc(18);
  vp8x.write('VP8X', 0, 'latin1');
  vp8x.writeUInt32LE(10, 4);
  vp8x[8] = 0x02; // animation flag
  const anim = Buffer.alloc(14);
  anim.write('ANIM', 0, 'latin1');
  anim.writeUInt32LE(6, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), vp8x, anim]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

export async function truncatedJpeg(): Promise<Buffer> {
  const full = await jpegWithGps(400, 300);
  return full.subarray(0, Math.floor(full.length / 3));
}
