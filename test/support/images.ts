// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Images for the imageToPdf tests, every one built here. JPEG files that a reader decodes are made with sharp (a
// development dependency); JPEG files whose structure is what is tested (markers, frame headers, EXIF and Adobe
// segments) are written byte by byte, with a token of entropy-coded data that no test decodes.

import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import type { Orientation } from '../../src/exif.ts';

const bytesOf = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u16be = (n: number): number[] => [(n >> 8) & 255, n & 255];

/** A marker segment: `FF`, the marker, the length (2 + body), the body. */
export const segment = (marker: number, body: number[]): number[] => [0xff, marker, ...u16be(body.length + 2), ...body];

// ---- EXIF ----

export interface TiffEntry {
  tag: number;
  type: number;
  count: number;
  /** The value, in the first bytes of the 4-byte value field. */
  value: number;
}

/** A TIFF structure as an EXIF block holds it: IFD0 with `ifd0`, then IFD1 with `ifd1` when given. */
export function tiff(order: 'II' | 'MM', ifd0: TiffEntry[], ifd1?: TiffEntry[]): number[] {
  const le = order === 'II';
  const u16 = (n: number): number[] => (le ? [n & 255, (n >> 8) & 255] : u16be(n));
  const u32 = (n: number): number[] => (le ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255] : [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  const ifd = (entries: TiffEntry[], next: number): number[] => [
    ...u16(entries.length),
    ...entries.flatMap((e) => [...u16(e.tag), ...u16(e.type), ...u32(e.count), ...(e.type === 3 ? [...u16(e.value), 0, 0] : u32(e.value))]),
    ...u32(next),
  ];
  const first = 8;
  const second = first + 2 + 12 * ifd0.length + 4;
  return [...bytesOf(order), ...u16(42), ...u32(first), ...ifd(ifd0, ifd1 ? second : 0), ...(ifd1 ? ifd(ifd1, 0) : [])];
}

export const orientationEntry = (value: number): TiffEntry => ({ tag: 0x0112, type: 3, count: 1, value });

/** An APP1 segment holding an EXIF block. */
export const exifSegment = (block: number[]): number[] => segment(0xe1, [...bytesOf('Exif\0\0'), ...block]);

/** An APP14 Adobe segment with colour transform `transform`. */
export const adobeSegment = (transform: number): number[] => segment(0xee, [...bytesOf('Adobe'), 0, 100, 0, 0, 0, 0, transform]);

// ---- JPEG structure ----

export interface SkeletonOptions {
  width?: number;
  height?: number;
  components?: number;
  precision?: number;
  /** The frame header's marker. Default SOF0 (0xc0). */
  sof?: number;
  /** The frame header's length as written, when it is to be wrong. */
  sofLength?: number;
  /** Segments before the frame header (APPn, COM). */
  before?: number[][];
  /** Leave out the scan. */
  noSos?: boolean;
  /** Leave out the end-of-image marker. */
  noEoi?: boolean;
  /** Only the start of image and the frame header. */
  sofOnly?: boolean;
}

/**
 * A JPEG with the markers of a real one (SOI, segments, DQT, SOF, DHT, SOS, entropy-coded bytes with a stuffed zero
 * and a restart marker, EOI) and data no decoder is asked to decode.
 */
export function jpegSkeleton(o: SkeletonOptions = {}): Uint8Array {
  const width = o.width ?? 64;
  const height = o.height ?? 48;
  const nc = o.components ?? 3;
  const sofBody = [o.precision ?? 8, ...u16be(height), ...u16be(width), nc, ...Array.from({ length: nc }, (_, i) => [i + 1, 0x11, 0]).flat()];
  const sof = o.sofLength === undefined ? segment(o.sof ?? 0xc0, sofBody) : [0xff, o.sof ?? 0xc0, ...u16be(o.sofLength), ...sofBody];
  const out: number[] = [0xff, 0xd8, ...(o.before ?? []).flat()];
  if (o.sofOnly) return new Uint8Array([...out, ...sof]);
  out.push(...segment(0xdb, [0, ...new Array<number>(64).fill(1)]), ...sof);
  out.push(...segment(0xc4, [0x00, ...new Array<number>(16).fill(0)]));
  if (!o.noSos) out.push(...segment(0xda, [nc, ...Array.from({ length: nc }, (_, i) => [i + 1, 0]).flat(), 0, 63, 0]), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56);
  if (!o.noEoi) out.push(0xff, 0xd9);
  return new Uint8Array(out);
}

// ---- JPEG files a reader decodes ----

/**
 * Pixels of `w` by `h` whose colour tells where each one is: red grows from left to right, green from top to bottom,
 * blue is fixed (slopes of about one level a pixel, so that a drawing a fraction of a pixel off differs little).
 */
export function gradient(w: number, h: number): Uint8Array {
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = 3 * (y * w + x);
      px[i] = Math.round(40 + (x * 150) / Math.max(1, w - 1));
      px[i + 1] = Math.round(40 + (y * 150) / Math.max(1, h - 1));
      px[i + 2] = 110;
    }
  }
  return px;
}

export type JpegKind = 'baseline' | 'progressive' | 'gray';

/** A JPEG of the gradient, stored `w` by `h`, with EXIF orientation `orientation` (1: none written). */
export async function jpeg(kind: JpegKind, orientation: Orientation, w = 128, h = 96): Promise<Uint8Array> {
  let image = sharp(gradient(w, h), { raw: { width: w, height: h, channels: 3 } });
  if (kind === 'gray') image = image.toColourspace('b-w');
  image = image.jpeg({ quality: 95, progressive: kind === 'progressive', chromaSubsampling: '4:4:4' });
  if (orientation !== 1) image = image.withMetadata({ orientation });
  return new Uint8Array(await image.toBuffer());
}

/** An image file decoded and shown upright (its EXIF orientation applied), over white, as 8-bit RGB. */
export async function decodedUpright(file: Uint8Array): Promise<{ width: number; height: number; rgb: Uint8Array }> {
  const { data, info } = await sharp(file).rotate().flatten({ background: '#ffffff' }).toColourspace('srgb').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, rgb: new Uint8Array(data) };
}

export interface Rgb {
  width: number;
  height: number;
  rgb: Uint8Array;
}

/** An image file decoded as stored (no orientation applied), over white, as 8-bit RGB. */
export async function decodedAsStored(file: Uint8Array): Promise<Rgb> {
  const { data, info } = await sharp(file).flatten({ background: '#ffffff' }).toColourspace('srgb').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, rgb: new Uint8Array(data) };
}

/** `img` turned and mirrored as EXIF orientation `o` says, to show it upright. */
export function orient(img: Rgb, o: Orientation): Rgb {
  const turned = o >= 5;
  const width = turned ? img.height : img.width;
  const height = turned ? img.width : img.height;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // The stored pixel (u, v) shown at (x, y).
      const [u, v] = {
        1: [x, y],
        2: [img.width - 1 - x, y],
        3: [img.width - 1 - x, img.height - 1 - y],
        4: [x, img.height - 1 - y],
        5: [y, x],
        6: [y, img.height - 1 - x],
        7: [img.width - 1 - y, img.height - 1 - x],
        8: [img.width - 1 - y, x],
      }[o];
      rgb.set(img.rgb.subarray(3 * (v * img.width + u), 3 * (v * img.width + u) + 3), 3 * (y * width + x));
    }
  }
  return { width, height, rgb };
}

/**
 * The mean difference per channel between the box a reader drew an image in (points from the bottom left of a page
 * `pageHeight` high, drawn at 72 pixels per inch) and the image shown upright, two pixels in from each edge of the box.
 */
export function meanDifference(page: { width: number; height: number; rgba: Uint8Array }, pageHeight: number, box: { x: number; y: number; w: number; h: number }, upright: Rgb): number {
  let sum = 0;
  let count = 0;
  const top = pageHeight - box.y - box.h;
  for (let py = Math.ceil(top) + 2; py < Math.floor(top + box.h) - 2; py += 1) {
    for (let px = Math.ceil(box.x) + 2; px < Math.floor(box.x + box.w) - 2; px += 1) {
      const u = Math.min(upright.width - 1, Math.floor(((px + 0.5 - box.x) / box.w) * upright.width));
      const v = Math.min(upright.height - 1, Math.floor(((py + 0.5 - top) / box.h) * upright.height));
      for (let c = 0; c < 3; c += 1) sum += Math.abs(page.rgba[4 * (py * page.width + px) + c] - upright.rgb[3 * (v * upright.width + u) + c]);
      count += 3;
    }
  }
  return count === 0 ? Number.POSITIVE_INFINITY : sum / count;
}

// ---- PNG ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc = (b: number[] | Uint8Array): number => {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const u32be = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

/** A PNG chunk: length, type, data, CRC (wrong when `badCrc`). */
export function chunk(type: string, data: number[] | Uint8Array, badCrc = false): number[] {
  const body = [...bytesOf(type), ...data];
  return [...u32be(data.length), ...body, ...u32be((crc(body) ^ (badCrc ? 1 : 0)) >>> 0)];
}

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export interface PngOptions {
  type: 0 | 2 | 3 | 4 | 6;
  depth: 1 | 2 | 4 | 8 | 16;
  w: number;
  h: number;
  interlace?: boolean;
  /** tRNS: for grey and RGB a colour key (the first pixel's colour), for a palette the alpha of each entry. */
  trns?: boolean;
  /** An eXIf chunk with this orientation. */
  orientation?: number;
  /** Sizes of the IDAT chunks in order (`'rest'` takes what is left); one chunk by default. */
  idatChunks?: (number | 'rest')[];
  /** Bytes after IEND. */
  afterIend?: Uint8Array;
  /** Only the signature, IHDR and IEND. */
  ihdrOnly?: boolean;
  /** The first row's filter byte is 5. */
  badFilter?: boolean;
  /** The data holds only this many rows (of a non-interlaced image). */
  rows?: number;
  /** Chunks inserted before the first IDAT. */
  beforeIdat?: number[][];
}

/** The number of palette entries `png` writes for a depth. */
const paletteEntries = (depth: number): number => Math.min(1 << depth, 64);

/** The value of channel `c` of pixel (x, y): smooth ramps, so that a drawing a fraction of a pixel off differs little. */
function sampleOf(o: PngOptions, x: number, y: number, c: number): number {
  const max = (1 << o.depth) - 1;
  const fx = o.w > 1 ? x / (o.w - 1) : 0;
  const fy = o.h > 1 ? y / (o.h - 1) : 0;
  if (o.type === 3) return Math.min(paletteEntries(o.depth) - 1, Math.floor(fx * paletteEntries(o.depth)));
  const colours = o.type === 0 || o.type === 4 ? [0.2 + 0.6 * fx] : [0.15 + 0.6 * fx, 0.15 + 0.6 * fy, 0.45];
  const alpha = 1 - 0.6 * fy;
  const v = c < colours.length ? colours[c] : alpha;
  return Math.round(v * max);
}

/** The palette `png` writes, and the alpha of each entry for tRNS. */
function palette(o: PngOptions): { plte: number[]; alpha: number[] } {
  const n = paletteEntries(o.depth);
  const plte: number[] = [];
  const alpha: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const f = n > 1 ? i / (n - 1) : 0;
    plte.push(Math.round(40 + 180 * f), Math.round(200 - 120 * f), 110);
    alpha.push(Math.round(255 - 150 * f));
  }
  return { plte, alpha };
}

const paethOf = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** A PNG written here: every colour type and depth, interlaced or not, its rows filtered with each filter in turn. */
export function png(o: PngOptions): Uint8Array {
  const channels = CHANNELS[o.type];
  const bits = channels * o.depth;
  const bpp = Math.max(1, bits / 8);
  const ihdr = chunk('IHDR', [...u32be(o.w), ...u32be(o.h), o.depth, o.type, 0, 0, o.interlace ? 1 : 0]);
  const out: number[] = [...PNG_SIGNATURE, ...ihdr];
  if (o.ihdrOnly) return new Uint8Array([...out, ...chunk('IEND', [])]);
  if (o.orientation !== undefined) out.push(...chunk('eXIf', tiff('MM', [orientationEntry(o.orientation)])));
  if (o.type === 3) {
    const { plte, alpha } = palette(o);
    out.push(...chunk('PLTE', plte));
    if (o.trns) out.push(...chunk('tRNS', alpha));
  } else if (o.trns && (o.type === 0 || o.type === 2)) {
    const key: number[] = [];
    for (let c = 0; c < channels; c += 1) key.push(...u16be(sampleOf(o, 0, 0, c)));
    out.push(...chunk('tRNS', key));
  }
  for (const extra of o.beforeIdat ?? []) out.push(...extra);
  // The raw data: each pass's rows, filtered.
  const raw: number[] = [];
  const passes = o.interlace ? ADAM7 : ([[0, 0, 1, 1]] as const);
  let filterTurn = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((o.w - x0) / dx);
    const ph = Math.ceil((o.h - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const rowBytes = Math.ceil((pw * bits) / 8);
    let prev = new Uint8Array(rowBytes);
    const rowCount = o.rows ?? ph;
    for (let py = 0; py < rowCount; py += 1) {
      const row = new Uint8Array(rowBytes);
      for (let px = 0; px < pw; px += 1) {
        for (let c = 0; c < channels; c += 1) {
          const v = sampleOf(o, x0 + px * dx, y0 + py * dy, c);
          const at = (px * channels + c) * o.depth;
          if (o.depth === 16) {
            row[at >> 3] = v >> 8;
            row[(at >> 3) + 1] = v & 255;
          } else if (o.depth === 8) row[at >> 3] = v;
          else row[at >> 3] |= v << (8 - o.depth - (at & 7));
        }
      }
      const filter = filterTurn++ % 5;
      const line = [o.badFilter && raw.length === 0 ? 5 : filter];
      for (let i = 0; i < rowBytes; i += 1) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        const pred = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paethOf(a, b, c) : 0;
        line.push((row[i] - pred) & 255);
      }
      raw.push(...line);
      prev = row;
    }
  }
  const data = new Uint8Array(deflateSync(new Uint8Array(raw)));
  const sizes = o.idatChunks ?? ['rest'];
  let at = 0;
  for (const size of sizes) {
    const n = size === 'rest' ? data.length - at : Math.min(size, data.length - at);
    out.push(...chunk('IDAT', data.subarray(at, at + n)));
    at += n;
  }
  out.push(...chunk('IEND', []));
  return new Uint8Array([...out, ...(o.afterIend ?? [])]);
}

/** The IDAT data of a PNG, joined. */
export function idatOf(file: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let at = 8;
  while (at + 12 <= file.length) {
    const length = ((file[at] << 24) >>> 0) + ((file[at + 1] << 16) | (file[at + 2] << 8) | file[at + 3]);
    const type = String.fromCharCode(...file.subarray(at + 4, at + 8));
    if (type === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') break;
    at += 12 + length;
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** The PNG up to and with its IEND chunk. */
export function untilIend(file: Uint8Array): Uint8Array {
  const i = Buffer.from(file).lastIndexOf(Buffer.from('IEND'));
  return file.subarray(0, i + 8);
}

/** A PNG chunk built from typed arrays, for large data. */
function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array([...u32be(data.length), ...bytesOf(type)]);
  let c = 0xffffffff;
  for (let i = 4; i < 8; i += 1) c = CRC_TABLE[(c ^ head[i]) & 255] ^ (c >>> 8);
  for (let i = 0; i < data.length; i += 1) c = CRC_TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
  return new Uint8Array(Buffer.concat([head, data, new Uint8Array(u32be((c ^ 0xffffffff) >>> 0))]));
}

/**
 * A large 8-bit RGBA PNG (`w` by `h`, interlaced or not) of smooth ramps with some noise, its rows filtered with Sub,
 * built with typed arrays (for the timing tests).
 */
export function bigRgbaPng(w: number, h: number, interlace = false): Uint8Array {
  const passes = interlace ? ADAM7 : ([[0, 0, 1, 1]] as const);
  let size = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((w - x0) / dx);
    const ph = Math.ceil((h - y0) / dy);
    if (pw > 0 && ph > 0) size += ph * (1 + 4 * pw);
  }
  const raw = new Uint8Array(size);
  let at = 0;
  let noise = 12345;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((w - x0) / dx);
    const ph = Math.ceil((h - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    for (let py = 0; py < ph; py += 1) {
      const y = y0 + py * dy;
      raw[at++] = 1; // Sub
      let last = [0, 0, 0, 0];
      for (let px = 0; px < pw; px += 1) {
        const x = x0 + px * dx;
        noise = (noise * 1103515245 + 12345) & 0x7fffffff;
        const px4 = [(x * 255) / w + (noise & 7), (y * 255) / h, 128 + (noise & 15), 255 - (y * 128) / h].map((v) => Math.round(v) & 255);
        for (let c = 0; c < 4; c += 1) raw[at++] = (px4[c] - last[c]) & 255;
        last = px4;
      }
    }
  }
  const ihdr = new Uint8Array([...u32be(w), ...u32be(h), 8, 6, 0, 0, interlace ? 1 : 0]);
  return new Uint8Array(Buffer.concat([new Uint8Array(PNG_SIGNATURE), chunkBytes('IHDR', ihdr), chunkBytes('IDAT', new Uint8Array(deflateSync(raw, { level: 1 }))), chunkBytes('IEND', new Uint8Array(0))]));
}

/** A large baseline JPEG (`w` by `h`) of the gradient, for the timing tests. */
export async function bigJpeg(w: number, h: number): Promise<Uint8Array> {
  return new Uint8Array(await sharp(gradient(w, h), { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 90 }).toBuffer());
}
