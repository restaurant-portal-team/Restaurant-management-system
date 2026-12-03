/**
 * TEST-ONLY, independent QR decoder (ISO/IEC 18004) used to verify that the generated PNG pixels really decode
 * to the ordering URL. It shares no code with qrcode-generator: it locates the symbol in the pixel image,
 * samples modules, reads and BCH-checks the format information, removes the mask, reads codewords in the
 * standard zigzag order, de-interleaves blocks, verifies every Reed-Solomon block (all syndromes must be zero)
 * and decodes the Byte-mode segment(s).
 *
 * Supported: error correction level M, versions 1-10, Byte mode (what the app generates). Anything else throws.
 */
export interface DecodedQr {
  text: string;
  version: number;
  moduleCount: number;
  scale: number;
  quietZoneModules: number;
  errorCorrection: 'L' | 'M' | 'Q' | 'H';
}

/** Level M block structure per version: [ecCodewordsPerBlock, [blockCount, dataCodewords][]] */
const BLOCKS_M: Record<number, [number, [number, number][]]> = {
  1: [10, [[1, 16]]],
  2: [16, [[1, 28]]],
  3: [26, [[1, 44]]],
  4: [18, [[2, 32]]],
  5: [24, [[2, 43]]],
  6: [16, [[4, 27]]],
  7: [18, [[4, 31]]],
  8: [
    22,
    [
      [2, 38],
      [2, 39],
    ],
  ],
  9: [
    22,
    [
      [3, 36],
      [2, 37],
    ],
  ],
  10: [
    26,
    [
      [4, 43],
      [1, 44],
    ],
  ],
};

const ALIGNMENT: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const EC_BITS: Record<number, DecodedQr['errorCorrection']> = { 0b01: 'L', 0b00: 'M', 0b11: 'Q', 0b10: 'H' };

function bch15(data: number): number {
  let value = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) if (value & (1 << bit)) value ^= 0x537 << (bit - 10);
  return value & 0x3ff;
}

/** GF(256) with primitive polynomial 0x11D. */
const EXP = new Array<number>(512);
const LOG = new Array<number>(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255] ?? 0;
}
const gfMul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : (EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)] ?? 0));

function syndromesAreZero(block: number[], ecCount: number): boolean {
  for (let i = 0; i < ecCount; i += 1) {
    const alpha = EXP[i] ?? 0;
    let value = 0;
    for (const coefficient of block) value = gfMul(value, alpha) ^ coefficient;
    if (value !== 0) return false;
  }
  return true;
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

export function decodeQrPixels(width: number, height: number, rgba: Uint8ClampedArray): DecodedQr {
  const dark = (x: number, y: number): boolean => {
    const i = (y * width + x) * 4;
    return (rgba[i] ?? 255) < 128;
  };

  // 1. Locate the symbol: first dark pixel scanning rows top-down is the top-left finder corner.
  let top = -1;
  let left = -1;
  for (let y = 0; y < height && top < 0; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (dark(x, y)) {
        top = y;
        left = x;
        break;
      }
    }
  }
  if (top < 0) throw new Error('no dark pixels');
  let run = 0;
  while (left + run < width && dark(left + run, top)) run += 1;
  if (run % 7 !== 0) throw new Error('finder width is not a multiple of 7 pixels');
  const scale = run / 7;
  let right = width - 1;
  while (right > left && !dark(right, top)) right -= 1;
  const span = right - left + 1;
  if (span % scale !== 0) throw new Error('symbol width is not a whole number of modules');
  const n = span / scale;
  const version = (n - 17) / 4;
  if (!Number.isInteger(version) || version < 1) throw new Error('invalid symbol size');

  const module = (row: number, col: number): boolean =>
    dark(left + col * scale + Math.floor(scale / 2), top + row * scale + Math.floor(scale / 2));

  // 2. Quiet zone (white margin, in modules) and the three finder patterns.
  const quietZoneModules = Math.min(left, top, width - 1 - right, height - 1 - (top + span - 1)) / scale;
  const finderOk = (r0: number, c0: number): boolean => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        if (module(r0 + r, c0 + c) !== (ring !== 2)) return false;
      }
    }
    return true;
  };
  if (!finderOk(0, 0) || !finderOk(0, n - 7) || !finderOk(n - 7, 0)) throw new Error('finder patterns not found');

  // 3. Format information (copy around the top-left finder), BCH-validated.
  const positions: [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  let raw = 0;
  for (const [row, col] of positions) raw = (raw << 1) | (module(row, col) ? 1 : 0);
  let format = -1;
  for (let data = 0; data < 32; data += 1) {
    if ((((data << 10) | bch15(data)) ^ 0x5412) === raw) format = data;
  }
  if (format < 0) throw new Error('format information failed the BCH check');
  const errorCorrection = EC_BITS[format >> 3] ?? 'M';
  const mask = format & 0b111;
  if (errorCorrection !== 'M') throw new Error(`unsupported error correction ${errorCorrection}`);
  const structure = BLOCKS_M[version];
  const centers = ALIGNMENT[version];
  if (!structure || !centers) throw new Error(`unsupported version ${String(version)}`);

  // 4. Function-pattern map.
  const reserved: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const reserve = (row0: number, col0: number, rows: number, cols: number) => {
    for (let r = row0; r < row0 + rows; r += 1)
      for (let c = col0; c < col0 + cols; c += 1) (reserved[r] ?? [])[c] = true;
  };
  reserve(0, 0, 9, 9);
  reserve(0, n - 8, 9, 8);
  reserve(n - 8, 0, 8, 9);
  centers.forEach((rowCenter, i) => {
    centers.forEach((colCenter, j) => {
      const last = centers.length - 1;
      if ((i === 0 && (j === 0 || j === last)) || (i === last && j === 0)) return;
      reserve(rowCenter - 2, colCenter - 2, 5, 5);
    });
  });
  reserve(6, 9, 1, n - 17);
  reserve(9, 6, n - 17, 1);
  if (version >= 7) {
    reserve(0, n - 11, 6, 3);
    reserve(n - 11, 0, 3, 6);
  }

  // 5. Codewords in zigzag order, unmasked.
  const codewords: number[] = [];
  let current = 0;
  let bits = 0;
  let upward = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let k = 0; k < n; k += 1) {
      const row = upward ? n - 1 - k : k;
      for (let c = 0; c < 2; c += 1) {
        const x = col - c;
        if (reserved[row]?.[x]) continue;
        const bit = module(row, x) !== maskBit(mask, row, x);
        current = (current << 1) | (bit ? 1 : 0);
        bits += 1;
        if (bits === 8) {
          codewords.push(current);
          current = 0;
          bits = 0;
        }
      }
    }
    upward = !upward;
  }

  // 6. De-interleave, verify Reed-Solomon, collect data codewords.
  const [ecCount, groups] = structure;
  const sizes = groups.flatMap(([count, size]) => new Array<number>(count).fill(size));
  const blocks: number[][] = sizes.map(() => []);
  let index = 0;
  const maxData = Math.max(...sizes);
  for (let i = 0; i < maxData; i += 1) {
    sizes.forEach((size, b) => {
      if (i < size) {
        blocks[b]?.push(codewords[index] ?? 0);
        index += 1;
      }
    });
  }
  for (let i = 0; i < ecCount; i += 1) {
    blocks.forEach((block) => {
      block.push(codewords[index] ?? 0);
      index += 1;
    });
  }
  blocks.forEach((block, b) => {
    if (!syndromesAreZero(block, ecCount)) throw new Error(`Reed-Solomon check failed for block ${String(b)}`);
  });
  const data = blocks.flatMap((block, b) => block.slice(0, sizes[b] ?? 0));

  // 7. Parse Byte-mode segments.
  let position = 0;
  const read = (length: number): number => {
    let value = 0;
    for (let i = 0; i < length; i += 1) {
      const byte = data[Math.floor(position / 8)] ?? 0;
      value = (value << 1) | ((byte >> (7 - (position % 8))) & 1);
      position += 1;
    }
    return value;
  };
  const bytes: number[] = [];
  while (position + 4 <= data.length * 8) {
    const mode = read(4);
    if (mode === 0) break;
    if (mode !== 0b0100) throw new Error(`unsupported mode ${String(mode)}`);
    const length = read(version <= 9 ? 8 : 16);
    for (let i = 0; i < length; i += 1) bytes.push(read(8));
  }
  return {
    text: new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)),
    version,
    moduleCount: n,
    scale,
    quietZoneModules,
    errorCorrection,
  };
}
