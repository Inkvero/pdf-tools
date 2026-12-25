// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A PNG made ready for a PDF page. Its chunks are read by PNG's own rules: IHDR first, PLTE, tRNS, the IDAT run,
// eXIf (for the orientation) and IEND are read, other ancillary chunks are skipped, an unknown critical chunk is
// refused, every checksum is checked, and everything after IEND is dropped. The colour type and bit depth pairs are
// those PNG defines, no others.
//
// Where it can, the image data is passed through as it is stored: a PDF reader decodes Flate data with the PNG
// predictors itself. That is the case when it is not interlaced and has no transparency beyond a colour key: grey,
// RGB, and a palette without tRNS. The data is still inflated once, counted and its filter bytes checked, then
// dropped, so that the PDF never holds data a reader would decode differently from what PNG says. Otherwise (an alpha
// channel, a palette with tRNS, interlacing) the rows are inflated and unfiltered here and written again with Flate,
// the alpha as a soft mask. Only an interlaced image is held whole (its passes fill the image in turn); every other
// path keeps one row and the one before it.
//
// What the data decodes to (height x (1 + row bytes), summed over the passes of an interlaced image) is checked
// against `maxDecodedBytes` before anything is inflated, after the sides and the pixel count; inflating stops as soon
// as the output runs past that size.

import { createDeflate, createInflate, type Deflate } from 'node:zlib';
import { imageInvalid, limitError, PdfToolsError } from './errors.ts';
import { exifOrientation, type Orientation } from './exif.ts';
import type { ImageLimits } from './types.ts';
import type { StreamBody } from './update.ts';
import { PdfDict, PdfName, PdfString, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

export interface PngImage {
  width: number;
  height: number;
  orientation: Orientation;
  image: StreamBody;
  smask: StreamBody | undefined;
}

/** Bytes inflated or deflated per piece, and the most decoded rows handled between two checks of the budget. */
const PIECE = 64 * 1024;
/** Work done before the event loop gets a turn. */
const SLICE_MS = 8;

// CRC-32 of PNG (and zlib), with its table: `zlib.crc32` is missing in the earliest Node 22 releases.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** The CRC-32 of `b` from `from` to `to`, in pieces of `PIECE` bytes with a turn of the event loop between them. */
async function crc32(b: Uint8Array, from: number, to: number, pace: Pace): Promise<number> {
  let c = 0xffffffff;
  for (let start = from; start < to; start += PIECE) {
    const end = Math.min(to, start + PIECE);
    for (let i = start; i < end; i += 1) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8);
    await pace.tick();
  }
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (b: Uint8Array, at: number): number => b[at] * 0x1000000 + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

/** Bit depths PNG allows for each colour type. */
const DEPTHS: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
/** Samples per pixel of each colour type. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** The passes of Adam7 interlacing: first column, first row, column step, row step. */
const ADAM7: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

interface Header {
  width: number;
  height: number;
  depth: number;
  type: number;
  interlaced: boolean;
}

interface Chunks {
  header: Header;
  palette: Uint8Array | undefined;
  trns: Uint8Array | undefined;
  idat: Uint8Array[];
  orientation: Orientation;
}

/** Gives the event loop a turn after each slice of work, and checks the time limit and the abort. */
class Pace {
  private slice = performance.now();
  readonly work: Work;
  constructor(work: Work) {
    this.work = work;
  }
  async tick(): Promise<void> {
    this.work.checkpoint();
    if (performance.now() - this.slice > SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      this.work.checkpoint();
      this.slice = performance.now();
    }
  }
}

const isLetter = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const typeOf = (b: Uint8Array, at: number): string => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** The passes of the image: each one's width and height in pixels, without the empty ones. */
function passesOf(h: Header): { x0: number; y0: number; dx: number; dy: number; w: number; h: number }[] {
  if (!h.interlaced) return [{ x0: 0, y0: 0, dx: 1, dy: 1, w: h.width, h: h.height }];
  return ADAM7.map(([x0, y0, dx, dy]) => ({ x0, y0, dx, dy, w: Math.ceil((h.width - x0) / dx), h: Math.ceil((h.height - y0) / dy) })).filter((p) => p.w > 0 && p.h > 0);
}

const rowBytesOf = (h: Header, width: number): number => Math.ceil((width * CHANNELS[h.type] * h.depth) / 8);

async function readChunks(bytes: Uint8Array, limits: ImageLimits, pace: Pace): Promise<Chunks> {
  const n = bytes.length;
  let at = 8;
  let header: Header | undefined;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  let orientation: Orientation = 1;
  let exifSeen = false;
  const idat: Uint8Array[] = [];
  let idatDone = false;
  for (;;) {
    await pace.tick();
    if (at + 12 > n) throw imageInvalid('png-chunks');
    const length = u32(bytes, at);
    if (length > 0x7fffffff || at + 12 + length > n) throw imageInvalid('png-chunks');
    for (let i = 4; i < 8; i += 1) if (!isLetter(bytes[at + i])) throw imageInvalid('png-chunks');
    const type = typeOf(bytes, at + 4);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if ((await crc32(bytes, at + 4, at + 8 + length, pace)) !== u32(bytes, at + 8 + length)) throw imageInvalid('png-crc');
    at += 12 + length;
    if (!header) {
      if (type !== 'IHDR' || length !== 13) throw imageInvalid('png-chunks');
      const width = u32(data, 0);
      const height = u32(data, 4);
      const depth = data[8];
      const colourType = data[9];
      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) throw imageInvalid('png-chunks');
      if (!DEPTHS[colourType]?.includes(depth) || data[10] !== 0 || data[11] !== 0 || data[12] > 1) throw imageInvalid('png-kind');
      if (width > limits.maxWidth) throw limitError('maxWidth', limits.maxWidth, 'the image is wider than allowed');
      if (height > limits.maxHeight) throw limitError('maxHeight', limits.maxHeight, 'the image is higher than allowed');
      if (width * height > limits.maxPixels) throw limitError('maxPixels', limits.maxPixels, 'the image has more pixels than allowed');
      header = { width, height, depth, type: colourType, interlaced: data[12] === 1 };
      let decoded = 0;
      for (const p of passesOf(header)) decoded += p.h * (1 + rowBytesOf(header, p.w));
      if (decoded > limits.maxDecodedBytes) throw limitError('maxDecodedBytes', limits.maxDecodedBytes, 'the image decodes to more bytes than allowed');
      continue;
    }
    if (idat.length > 0 && type !== 'IDAT') idatDone = true;
    switch (type) {
      case 'IHDR':
        throw imageInvalid('png-chunks');
      case 'PLTE':
        if (palette || idat.length > 0 || header.type === 0 || header.type === 4) throw imageInvalid('png-chunks');
        if (length === 0 || length % 3 !== 0 || length / 3 > 256) throw imageInvalid('png-chunks');
        palette = data;
        break;
      case 'tRNS': {
        if (trns || idat.length > 0) throw imageInvalid('png-chunks');
        const ok = header.type === 0 ? length === 2 : header.type === 2 ? length === 6 : header.type === 3 ? palette !== undefined && length <= palette.length / 3 : false;
        if (!ok) throw imageInvalid('png-chunks');
        trns = data;
        break;
      }
      case 'IDAT':
        if (idatDone) throw imageInvalid('png-chunks');
        if (header.type === 3 && !palette) throw imageInvalid('png-chunks');
        idat.push(data);
        break;
      case 'eXIf':
        if (!exifSeen) {
          exifSeen = true;
          orientation = exifOrientation(data, pace.work);
        }
        break;
      case 'IEND':
        if (idat.length === 0) throw imageInvalid('png-chunks');
        return { header, palette, trns, idat, orientation };
      default:
        // An unknown chunk: skipped when ancillary (lower-case first letter), refused when critical.
        if (type.charCodeAt(0) < 0x61) throw imageInvalid('png-chunks');
    }
  }
}

/**
 * Inflates the IDAT data, piece by piece, and hands each piece to `take`. The output must come to exactly `expected`
 * bytes: more stops the inflating at once, less, or data zlib cannot inflate, is `png-data`.
 */
async function inflateIdat(idat: readonly Uint8Array[], expected: number, pace: Pace, take: (piece: Uint8Array) => Promise<void>): Promise<void> {
  const inflate = createInflate({ chunkSize: PIECE });
  let failed = false;
  inflate.on('error', () => {
    failed = true;
  });
  const feeding = (async () => {
    for (const part of idat) {
      if (inflate.destroyed || failed) return;
      if (part.length === 0) continue;
      if (!inflate.write(part)) await new Promise<void>((resolve) => {
        const done = (): void => {
          inflate.off('drain', done);
          inflate.off('close', done);
          resolve();
        };
        inflate.on('drain', done);
        inflate.on('close', done);
      });
    }
    if (!inflate.destroyed) inflate.end();
  })();
  let total = 0;
  try {
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > expected) throw imageInvalid('png-data');
      await take(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length));
      await pace.tick();
    }
  } catch (error) {
    inflate.destroy();
    if (error instanceof PdfToolsError) throw error;
    throw imageInvalid('png-data');
  }
  await feeding;
  if (failed || total !== expected) throw imageInvalid('png-data');
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * Cuts the inflated data into the rows of each pass and unfilters them; `row` is called with each row (its filter byte
 * removed), the pass it belongs to and its number in the pass. The row and the one before it are all that is kept.
 */
class Rows {
  private pass = 0;
  private y = 0;
  private fill = 0;
  private cur: Uint8Array;
  private prev: Uint8Array;
  private readonly bpp: number;
  private readonly passes: ReturnType<typeof passesOf>;
  private readonly header: Header;
  private readonly row: (data: Uint8Array, pass: ReturnType<typeof passesOf>[number], y: number) => void;
  constructor(header: Header, row: (data: Uint8Array, pass: ReturnType<typeof passesOf>[number], y: number) => void) {
    this.header = header;
    this.row = row;
    this.passes = passesOf(header);
    this.bpp = Math.max(1, (CHANNELS[header.type] * header.depth) / 8);
    const size = 1 + rowBytesOf(header, this.passes[0].w);
    this.cur = new Uint8Array(size);
    this.prev = new Uint8Array(size);
  }

  take(piece: Uint8Array): void {
    let i = 0;
    while (i < piece.length) {
      const p = this.passes[this.pass];
      if (!p) throw imageInvalid('png-data');
      const size = 1 + rowBytesOf(this.header, p.w);
      const n = Math.min(size - this.fill, piece.length - i);
      this.cur.set(piece.subarray(i, i + n), this.fill);
      this.fill += n;
      i += n;
      if (this.fill < size) break;
      this.finishRow(size, p);
    }
  }

  private finishRow(size: number, p: ReturnType<typeof passesOf>[number]): void {
    const cur = this.cur;
    const prev = this.prev;
    const filter = cur[0];
    if (filter > 4) throw imageInvalid('png-data');
    const bpp = this.bpp;
    // Offsets by one: byte 0 is the filter type, in both rows (prev's is unused).
    for (let i = 1; i < size; i += 1) {
      const a = i > bpp ? cur[i - bpp] : 0;
      const b = this.y === 0 ? 0 : prev[i];
      const c = i > bpp && this.y > 0 ? prev[i - bpp] : 0;
      switch (filter) {
        case 1:
          cur[i] = (cur[i] + a) & 255;
          break;
        case 2:
          cur[i] = (cur[i] + b) & 255;
          break;
        case 3:
          cur[i] = (cur[i] + ((a + b) >> 1)) & 255;
          break;
        case 4:
          cur[i] = (cur[i] + paeth(a, b, c)) & 255;
          break;
        default:
          break;
      }
    }
    this.row(cur.subarray(1, size), p, this.y);
    this.prev = cur;
    this.cur = prev;
    this.fill = 0;
    this.y += 1;
    if (this.y === p.h) {
      this.y = 0;
      this.pass += 1;
      const next = this.passes[this.pass];
      if (next) {
        const nextSize = 1 + rowBytesOf(this.header, next.w);
        if (this.cur.length < nextSize) this.cur = new Uint8Array(nextSize);
        if (this.prev.length < nextSize) this.prev = new Uint8Array(nextSize);
      }
    }
  }
}

/** Only the filter bytes of each row are looked at: the data is passed through as stored. */
class FilterCheck {
  private pass = 0;
  private y = 0;
  private at = 0;
  private readonly passes: ReturnType<typeof passesOf>;
  private readonly header: Header;
  constructor(header: Header) {
    this.header = header;
    this.passes = passesOf(header);
  }
  take(piece: Uint8Array): void {
    let i = 0;
    while (i < piece.length) {
      const p = this.passes[this.pass];
      if (!p) throw imageInvalid('png-data');
      const size = 1 + rowBytesOf(this.header, p.w);
      if (this.at === 0 && piece[i] > 4) throw imageInvalid('png-data');
      const n = Math.min(size - this.at, piece.length - i);
      this.at += n;
      i += n;
      if (this.at === size) {
        this.at = 0;
        this.y += 1;
        if (this.y === p.h) {
          this.y = 0;
          this.pass += 1;
        }
      }
    }
  }
}

/** A deflater whose output is collected; written to in pieces, with the event loop given turns. */
class Deflater {
  private readonly stream: Deflate = createDeflate({ level: 6 });
  private readonly out: Buffer[] = [];
  private readonly done: Promise<void>;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  constructor() {
    this.stream.on('data', (b: Buffer) => this.out.push(b));
    this.done = new Promise((resolve, reject) => {
      this.stream.on('end', resolve);
      this.stream.on('error', reject);
    });
  }
  /** Keeps a copy of `bytes`; hands the pieces to zlib once they make up `PIECE` bytes. */
  async write(bytes: Uint8Array): Promise<void> {
    this.pending.push(bytes.slice());
    this.pendingBytes += bytes.length;
    if (this.pendingBytes >= PIECE) await this.flush();
  }
  private async flush(): Promise<void> {
    if (this.pendingBytes === 0) return;
    const piece = Buffer.concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    if (!this.stream.write(piece)) await new Promise((resolve) => this.stream.once('drain', resolve));
  }
  async end(): Promise<Uint8Array> {
    await this.flush();
    this.stream.end();
    await this.done;
    return new Uint8Array(Buffer.concat(this.out));
  }
}

const name = (n: string): PdfName => new PdfName(n);
const bytesString = (b: Uint8Array): PdfString => {
  const copy = b.slice();
  return new PdfString(() => copy, undefined, copy.length);
};

/** The colour space of the image's colour samples. */
function colourSpace(c: Chunks): PdfValue {
  if (c.header.type === 0 || c.header.type === 4) return name('DeviceGray');
  if (c.header.type === 2 || c.header.type === 6) return name('DeviceRGB');
  const entries = c.palette!.length / 3;
  return [name('Indexed'), name('DeviceRGB'), entries - 1, bytesString(c.palette!)];
}

/**
 * The colour key mask of a grey or RGB image with tRNS: each sample's value, as a range of one. Bits above the depth
 * are masked off, as PNG says decoders do (not clamped: a key of 0x0100 at 8 bits is 0, not 255).
 */
function colourKey(c: Chunks): [string, PdfValue][] {
  if (!c.trns || (c.header.type !== 0 && c.header.type !== 2)) return [];
  const max = (1 << c.header.depth) - 1;
  const key: number[] = [];
  for (let i = 0; i < c.trns.length; i += 2) {
    const v = ((c.trns[i] << 8) | c.trns[i + 1]) & max;
    key.push(v, v);
  }
  return [['Mask', key]];
}

export async function readPng(bytes: Uint8Array, limits: ImageLimits, work: Work): Promise<PngImage> {
  const pace = new Pace(work);
  const chunks = await readChunks(bytes, limits, pace);
  const { header } = chunks;
  const passes = passesOf(header);
  let expected = 0;
  for (const p of passes) expected += p.h * (1 + rowBytesOf(header, p.w));
  const hasAlpha = header.type === 4 || header.type === 6;
  const paletteAlpha = header.type === 3 && chunks.trns !== undefined;
  const base = { width: header.width, height: header.height, orientation: chunks.orientation };

  if (!header.interlaced && !hasAlpha && !paletteAlpha) {
    // Passed through: the stored data, checked first.
    const check = new FilterCheck(header);
    await inflateIdat(chunks.idat, expected, pace, async (piece) => check.take(piece));
    let length = 0;
    for (const part of chunks.idat) length += part.length;
    const data = new Uint8Array(length);
    let at = 0;
    for (const part of chunks.idat) {
      data.set(part, at);
      at += part.length;
    }
    const parms = new PdfDict([
      ['Predictor', 15],
      ['Colors', CHANNELS[header.type]],
      ['BitsPerComponent', header.depth],
      ['Columns', header.width],
    ]);
    const dict = new PdfDict([['ColorSpace', colourSpace(chunks)], ['BitsPerComponent', header.depth], ['Filter', name('FlateDecode')], ['DecodeParms', parms], ...colourKey(chunks)]);
    return { ...base, image: { dict, data }, smask: undefined };
  }

  // Decoded: the colour samples, and the alpha (from the channel or the palette) as a soft mask.
  const d = header.depth;
  const sampleBytes = d === 16 ? 2 : 1;
  const colourChannels = header.type === 6 || header.type === 2 ? 3 : 1;
  const alphaDepth = paletteAlpha ? 8 : d;
  const colourRowBytes = Math.ceil((header.width * colourChannels * d) / 8);
  const alphaRowBytes = Math.ceil((header.width * alphaDepth) / 8);
  const withAlpha = hasAlpha || paletteAlpha;
  const alphaOf = (index: number): number => (chunks.trns && index < chunks.trns.length ? chunks.trns[index] : 255);

  /** Sample `x` of a row of `bits`-bit samples. */
  const sampleAt = (row: Uint8Array, x: number, bits: number): number => {
    if (bits === 8) return row[x];
    if (bits === 16) return (row[2 * x] << 8) | row[2 * x + 1];
    const bit = x * bits;
    return (row[bit >> 3] >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
  };
  const setSample = (row: Uint8Array, offset: number, x: number, bits: number, v: number): void => {
    if (bits === 8) row[offset + x] = v;
    else if (bits === 16) {
      row[offset + 2 * x] = v >> 8;
      row[offset + 2 * x + 1] = v & 255;
    } else {
      const bit = x * bits;
      const shift = 8 - bits - (bit & 7);
      row[offset + (bit >> 3)] = (row[offset + (bit >> 3)] & ~(((1 << bits) - 1) << shift)) | (v << shift);
    }
  };

  const colourOut = new Deflater();
  const alphaOut = withAlpha ? new Deflater() : undefined;
  if (!header.interlaced) {
    // One row at a time: split into colour and alpha, each to its deflater.
    const colourRow = new Uint8Array(colourRowBytes);
    const alphaRow = new Uint8Array(alphaRowBytes);
    const ready: Promise<void>[] = [];
    const rows = new Rows(header, (row) => {
      if (paletteAlpha) {
        colourRow.set(row.subarray(0, colourRowBytes));
        for (let x = 0; x < header.width; x += 1) alphaRow[x] = alphaOf(sampleAt(row, x, d));
      } else {
        // Each pixel: its colour samples, then its alpha sample (each one or two bytes).
        const colourBytes = colourChannels * sampleBytes;
        let from = 0;
        let c = 0;
        let a = 0;
        for (let x = 0; x < header.width; x += 1) {
          for (let k = 0; k < colourBytes; k += 1) colourRow[c++] = row[from++];
          for (let k = 0; k < sampleBytes; k += 1) alphaRow[a++] = row[from++];
        }
      }
      ready.push(colourOut.write(colourRow), alphaOut!.write(alphaRow));
    });
    await inflateIdat(chunks.idat, expected, pace, async (piece) => {
      rows.take(piece);
      await Promise.all(ready.splice(0));
    });
  } else {
    // Interlaced: the passes fill the whole image, which is then written.
    const colour = new Uint8Array(colourRowBytes * header.height);
    const alpha = withAlpha ? new Uint8Array(alphaRowBytes * header.height) : undefined;
    const rows = new Rows(header, (row, p, py) => {
      const y = p.y0 + py * p.dy;
      for (let px = 0; px < p.w; px += 1) {
        const x = p.x0 + px * p.dx;
        if (paletteAlpha) {
          const index = sampleAt(row, px, d);
          setSample(colour, y * colourRowBytes, x, d, index);
          alpha![y * alphaRowBytes + x] = alphaOf(index);
        } else {
          const channels = colourChannels + (hasAlpha ? 1 : 0);
          for (let c = 0; c < colourChannels; c += 1) setSample(colour, y * colourRowBytes, x * colourChannels + c, d, sampleAt(row, px * channels + c, d));
          if (alpha) setSample(alpha, y * alphaRowBytes, x, d, sampleAt(row, px * channels + colourChannels, d));
        }
      }
    });
    await inflateIdat(chunks.idat, expected, pace, async (piece) => rows.take(piece));
    for (let at = 0; at < colour.length; at += PIECE) {
      await colourOut.write(colour.subarray(at, Math.min(colour.length, at + PIECE)));
      await pace.tick();
    }
    if (alpha && alphaOut) {
      for (let at = 0; at < alpha.length; at += PIECE) {
        await alphaOut.write(alpha.subarray(at, Math.min(alpha.length, at + PIECE)));
        await pace.tick();
      }
    }
  }
  const colourData = await colourOut.end();
  const dict = new PdfDict([['ColorSpace', colourSpace(chunks)], ['BitsPerComponent', d], ['Filter', name('FlateDecode')], ...(withAlpha ? [] : colourKey(chunks))]);
  let smask: StreamBody | undefined;
  if (alphaOut) {
    const alphaData = await alphaOut.end();
    smask = { dict: new PdfDict([['ColorSpace', name('DeviceGray')], ['BitsPerComponent', alphaDepth], ['Filter', name('FlateDecode')]]), data: alphaData };
  }
  return { ...base, image: { dict, data: colourData }, smask };
}
