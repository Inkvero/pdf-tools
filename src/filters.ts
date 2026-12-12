// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Stream decoding for the streams this library reads: object streams, cross-reference streams, the XMP
// metadata stream and embedded files. Every decoder stops at the room the budget leaves (`maxStreamBytes` for one stream,
// `maxInflateBytes` for all together); Flate uses zlib with `maxOutputLength`. The general-purpose filters
// are read (Flate, LZW, ASCIIHex, ASCII85, RunLength, with PNG and TIFF predictors); an image filter on one of
// these streams, or one this library does not know, is `DAMAGED`.

import { constants, inflateSync } from 'node:zlib';
import { damaged, limitError } from './errors.ts';
import { isWhite } from './bytes.ts';
import { PdfDict, PdfName, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

/** The most filters one stream may chain. */
const MAX_FILTERS = 8;

/**
 * Bytes a decoder reads or writes between two checks of the time limit and the abort, each followed by a turn
 * given to the event loop (a `yield`): input bytes, and output bytes too where a loop writes more than it reads.
 */
const STEP_BYTES = 4096;

/** Output that stops at the room the budget leaves. */
class Out {
  private buf: Uint8Array;
  length = 0;
  private readonly room: number;
  private readonly limit: 'maxStreamBytes' | 'maxInflateBytes';
  private readonly work: Work;
  constructor(work: Work, guess: number) {
    const { room, limit } = work.inflateRoom();
    this.room = room;
    this.limit = limit;
    this.work = work;
    this.buf = new Uint8Array(Math.max(16, Math.min(guess, room)));
  }
  private grow(need: number): void {
    if (need > this.room) throw limitError(this.limit, this.work.limits[this.limit], 'a stream decompresses to too many bytes');
    let size = this.buf.length;
    while (size < need) size *= 2;
    const next = new Uint8Array(Math.min(size, Math.max(need, this.room)));
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  push(byte: number): void {
    if (this.length >= this.buf.length) this.grow(this.length + 1);
    this.buf[this.length] = byte;
    this.length += 1;
  }
  /** Repeats `count` bytes starting at `from` of the output so far (LZW). */
  copyWithin(from: number, count: number): void {
    if (this.length + count > this.buf.length) this.grow(this.length + count);
    this.buf.copyWithin(this.length, from, from + count);
    this.length += count;
  }
  byteAt(i: number): number {
    return this.buf[i];
  }
  done(): Uint8Array {
    this.work.inflate(this.length);
    return this.buf.length === this.length ? this.buf : this.buf.slice(0, this.length);
  }
}

function inflate(data: Uint8Array, work: Work): Uint8Array {
  if (data.length === 0) return data;
  const { room, limit } = work.inflateRoom();
  let out: Buffer;
  try {
    // Z_SYNC_FLUSH returns what a truncated stream holds instead of failing, as PDF readers do.
    out = inflateSync(data, { maxOutputLength: Math.max(1, room), finishFlush: constants.Z_SYNC_FLUSH });
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw limitError(limit, work.limits[limit], 'a stream decompresses to too many bytes');
    }
    throw damaged('compressed data');
  }
  if (out.length > room) throw limitError(limit, work.limits[limit], 'a stream decompresses to too many bytes');
  work.inflate(out.length);
  // A copy of exactly the output, so that nothing kept from it (a string of an object) holds zlib's larger buffer.
  return out.byteOffset === 0 && out.buffer.byteLength === out.length ? new Uint8Array(out.buffer) : new Uint8Array(out);
}

/**
 * Flate data read as one whole zlib stream: header, final block and Adler-32 checksum, as every reader reads
 * it alike (bytes after it are ignored by all). Throws `DAMAGED` for data that ends early, a wrong checksum, a
 * preset dictionary or a header that is not zlib, where readers extract different bytes; the limits as
 * `inflate` does. Used only to check embedded files; the streams the library reads use `inflate`.
 */
export function inflateWhole(data: Uint8Array, work: Work): Uint8Array {
  const { room, limit } = work.inflateRoom();
  let out: Buffer;
  try {
    out = inflateSync(data, { maxOutputLength: Math.max(1, room) });
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw limitError(limit, work.limits[limit], 'a stream decompresses to too many bytes');
    }
    throw damaged('compressed data');
  }
  if (out.length > room) throw limitError(limit, work.limits[limit], 'a stream decompresses to too many bytes');
  work.inflate(out.length);
  return out.byteOffset === 0 && out.buffer.byteLength === out.length ? new Uint8Array(out.buffer) : new Uint8Array(out);
}

/**
 * Whether Flate data is one whole zlib stream (as `inflateWhole` requires), inflating at most `bound` bytes: for a
 * stream of the file structure already decoded within the budget, so not counted against it again. qpdf warns
 * about data that ends before its checksum; other readers read it as far as it goes.
 */
export function flateIsWhole(data: Uint8Array, bound: number): boolean {
  try {
    inflateSync(data, { maxOutputLength: Math.max(1, bound) });
    return true;
  } catch {
    return false;
  }
}

function* lzw(data: Uint8Array, earlyChange: number, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length * 3);
  let mark = STEP_BYTES;
  // Each code is an earlier output range: where it starts and how long it is (codes 258 and up), so a
  // code is written by copying, without building strings.
  const start = new Int32Array(4096);
  const size = new Int32Array(4096);
  let next = 258;
  let width = 9;
  let previous = -1;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < data.length; i += 1) {
    acc = ((acc << 8) | data[i]) >>> 0;
    bits += 8;
    while (bits >= width) {
      // A code may copy up to 4,096 bytes: the output counts as well as the input.
      if (i + out.length >= mark) {
        work.checkpoint();
        yield;
        mark = i + out.length + STEP_BYTES;
      }
      const code = (acc >>> (bits - width)) & ((1 << width) - 1);
      bits -= width;
      acc &= (1 << bits) - 1;
      if (code === 256) {
        next = 258;
        width = 9;
        previous = -1;
        continue;
      }
      if (code === 257) return out.done();
      const at = out.length;
      if (code < 256) {
        out.push(code);
      } else if (code < next) {
        out.copyWithin(start[code], size[code]);
      } else if (code === next && previous >= 0) {
        // The code being defined: the previous string plus its own first byte.
        if (previous < 256) out.push(previous);
        else out.copyWithin(start[previous], size[previous]);
        out.push(out.byteAt(at));
      } else {
        throw damaged('LZW data');
      }
      if (previous >= 0 && next < 4096) {
        // The new code is the previous string plus the first byte of this one: in the output, the range
        // from the previous string's start, one byte longer.
        const prevLen = previous < 256 ? 1 : size[previous];
        start[next] = at - prevLen;
        size[next] = prevLen + 1;
        next += 1;
      }
      if (next + earlyChange >= 1 << width && width < 12) width += 1;
      previous = code;
    }
  }
  return out.done();
}

function* asciiHex(data: Uint8Array, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length / 2 + 1);
  let high = -1;
  let mark = STEP_BYTES;
  for (let i = 0; i < data.length; i += 1) {
    if (i >= mark) {
      work.checkpoint();
      yield;
      mark = i + STEP_BYTES;
    }
    const c = data[i];
    if (c === 0x3e) break;
    if (isWhite(c)) continue;
    const v = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1;
    if (v < 0) throw damaged('ASCIIHex data');
    if (high < 0) high = v;
    else {
      out.push(high * 16 + v);
      high = -1;
    }
  }
  if (high >= 0) out.push(high * 16);
  return out.done();
}

function* ascii85(data: Uint8Array, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length);
  let mark = STEP_BYTES;
  const group: number[] = [];
  const flush = (count: number): void => {
    let n = 0;
    for (let k = 0; k < 5; k += 1) n = n * 85 + (k < group.length ? group[k] : 84);
    for (let k = 0; k < count; k += 1) out.push((n >>> (24 - 8 * k)) & 0xff);
  };
  for (let i = 0; i < data.length; i += 1) {
    // A `z` writes four bytes: the output counts as well as the input.
    if (i + out.length >= mark) {
      work.checkpoint();
      yield;
      mark = i + out.length + STEP_BYTES;
    }
    const c = data[i];
    if (isWhite(c)) continue;
    if (c === 0x7e) break; // ~>
    if (c === 0x7a && group.length === 0) {
      for (let k = 0; k < 4; k += 1) out.push(0);
      continue;
    }
    if (c < 0x21 || c > 0x75) throw damaged('ASCII85 data');
    group.push(c - 0x21);
    if (group.length === 5) {
      flush(4);
      group.length = 0;
    }
  }
  if (group.length === 1) throw damaged('ASCII85 data');
  if (group.length > 1) flush(group.length - 1);
  return out.done();
}

function* runLength(data: Uint8Array, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length * 2);
  let mark = STEP_BYTES;
  for (let i = 0; i < data.length; ) {
    // A run writes up to 128 bytes from two: the output counts as well as the input.
    if (i + out.length >= mark) {
      work.checkpoint();
      yield;
      mark = i + out.length + STEP_BYTES;
    }
    const n = data[i];
    i += 1;
    if (n === 128) break;
    if (n < 128) {
      for (let k = 0; k <= n && i < data.length; k += 1, i += 1) out.push(data[i]);
    } else {
      if (i >= data.length) break;
      const b = data[i];
      i += 1;
      for (let k = 0; k < 257 - n; k += 1) out.push(b);
    }
  }
  return out.done();
}

const num = (v: PdfValue | undefined, fallback: number): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : fallback);

function* predict(data: Uint8Array, parms: PdfDict | undefined, work: Work): Generator<void, Uint8Array, void> {
  if (!parms) return data;
  const predictor = num(parms.get('Predictor'), 1);
  if (predictor <= 1) return data;
  const colors = num(parms.get('Colors'), 1);
  const bpc = num(parms.get('BitsPerComponent'), 8);
  const columns = num(parms.get('Columns'), 1);
  if (colors < 1 || colors > 32 || ![1, 2, 4, 8, 16].includes(bpc) || columns < 1 || columns > 1 << 24) throw damaged('predictor');
  const rowBytes = Math.ceil((columns * colors * bpc) / 8);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  if (predictor === 2) {
    if (bpc !== 8) throw damaged('predictor');
    const out = data.slice();
    let mark = STEP_BYTES;
    for (let r = 0; r + rowBytes <= out.length; r += rowBytes) {
      for (let i = colors; i < rowBytes; i += 1) {
        if (r + i >= mark) {
          work.checkpoint();
          yield;
          mark = r + i + STEP_BYTES;
        }
        out[r + i] = (out[r + i] + out[r + i - colors]) & 0xff;
      }
    }
    work.checkpoint();
    return out;
  }
  if (predictor < 10 || predictor > 15) throw damaged('predictor');
  const rows = Math.floor(data.length / (rowBytes + 1));
  const out = new Uint8Array(rows * rowBytes);
  let mark = STEP_BYTES;
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * (rowBytes + 1)];
    const src = r * (rowBytes + 1) + 1;
    const dst = r * rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      if (dst + i >= mark) {
        work.checkpoint();
        yield;
        mark = dst + i + STEP_BYTES;
      }
      const raw = data[src + i];
      const left = i >= bpp ? out[dst + i - bpp] : 0;
      const up = r > 0 ? out[dst - rowBytes + i] : 0;
      const upLeft = r > 0 && i >= bpp ? out[dst - rowBytes + i - bpp] : 0;
      let v: number;
      switch (type) {
        case 0: v = raw; break;
        case 1: v = raw + left; break;
        case 2: v = raw + up; break;
        case 3: v = raw + ((left + up) >> 1); break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          v = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default:
          throw damaged('predictor');
      }
      out[dst + i] = v & 0xff;
    }
  }
  work.checkpoint();
  return out;
}

/** The filter names and parameters of a stream, resolved. */
export function filtersOf(dict: PdfDict, resolve: (v: PdfValue | undefined) => PdfValue): { names: string[]; parms: (PdfDict | undefined)[] } {
  const f = resolve(dict.get('Filter'));
  const p = resolve(dict.get('DecodeParms') ?? dict.get('DP'));
  const list = f === null || f === undefined ? [] : Array.isArray(f) ? f.map((x) => resolve(x)) : [f];
  if (list.length > MAX_FILTERS) throw damaged('too many filters');
  const names = list.map((x) => {
    if (!(x instanceof PdfName)) throw damaged('filter');
    return x.name;
  });
  const plist = Array.isArray(p) ? p.map((x) => resolve(x)) : [p];
  const parms = names.map((_, i) => {
    const v = plist[i];
    return v instanceof PdfDict ? v : undefined;
  });
  return { names, parms };
}

/**
 * Decodes `data` through `names` (in order), within the budget. A step of the reading: it checks the time limit
 * and the abort and gives a turn every few thousand bytes of each decoder (but Flate's own inflation).
 */
export function* decode(data: Uint8Array, names: string[], parms: (PdfDict | undefined)[], work: Work): Generator<void, Uint8Array, void> {
  let out = data;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    const parm = parms[i];
    switch (name) {
      case 'FlateDecode':
      case 'Fl':
        out = yield* predict(inflate(out, work), parm, work);
        break;
      case 'LZWDecode':
      case 'LZW':
        out = yield* predict(yield* lzw(out, num(parm?.get('EarlyChange'), 1) === 0 ? 0 : 1, work), parm, work);
        break;
      case 'ASCIIHexDecode':
      case 'AHx':
        out = yield* asciiHex(out, work);
        break;
      case 'ASCII85Decode':
      case 'A85':
        out = yield* ascii85(out, work);
        break;
      case 'RunLengthDecode':
      case 'RL':
        out = yield* runLength(out, work);
        break;
      case 'Crypt': {
        // In a file that is not encrypted (or after decryption), only the identity crypt filter can apply.
        const crypt = parm?.get('Name');
        if (crypt instanceof PdfName && crypt.name !== 'Identity') throw damaged('filter');
        break;
      }
      default:
        throw damaged('filter');
    }
  }
  return out;
}
