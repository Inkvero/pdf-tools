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
 * A stretch of this size takes well under a few milliseconds even on hostile input; a smaller one makes the
 * checks and turns cost more than the decoding on short rows.
 */
const STEP_BYTES = 32768;

/** Input bytes an LZW stretch reads before the check and the turn. */
const LZW_INPUT_STEP = 32768;

/**
 * Bytes an LZW stretch may write before the check and the turn: a code copies earlier output, so writing these
 * takes far less time than reading as many input bytes.
 */
const LZW_OUTPUT_STEP = 65536;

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
  /** Writes `count` times `byte` (RunLength). */
  repeat(byte: number, count: number): void {
    if (this.length + count > this.buf.length) this.grow(this.length + count);
    this.buf.fill(byte, this.length, this.length + count);
    this.length += count;
  }
  /** Writes `bytes` (RunLength). */
  append(bytes: Uint8Array): void {
    if (this.length + bytes.length > this.buf.length) this.grow(this.length + bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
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

/**
 * Runs `run` until it reports the end, checking the time limit and the abort and giving a turn between two runs.
 * Each decoder's loop is a plain function that runs over one stretch of about `STEP_BYTES` and keeps its state
 * between stretches: a loop kept in a plain function runs as fast as before, one inside a generator does not.
 */
function* stretches(work: Work, run: () => boolean): Generator<void, void, void> {
  while (!run()) {
    work.checkpoint();
    yield;
  }
}

/** An LZW decoding between two stretches: where the input is, the code table and the bits not yet used. */
class LzwState {
  // Each code is an earlier output range: where it starts and how long it is (codes 258 and up), so a
  // code is written by copying, without building strings.
  readonly start = new Int32Array(4096);
  readonly size = new Int32Array(4096);
  next = 258;
  width = 9;
  previous = -1;
  acc = 0;
  bits = 0;
  at = 0;
  readonly data: Uint8Array;
  readonly earlyChange: number;
  readonly out: Out;
  constructor(data: Uint8Array, earlyChange: number, out: Out) {
    this.data = data;
    this.earlyChange = earlyChange;
    this.out = out;
  }
}

/**
 * Decodes one stretch of LZW: `LZW_INPUT_STEP` bytes read, or fewer when the codes have written
 * `LZW_OUTPUT_STEP` bytes (a code may copy up to 4,096 bytes). Returns whether the data has ended.
 */
function lzwStretch(s: LzwState): boolean {
  const o = s.out;
  const d = s.data;
  const st = s.start;
  const sz = s.size;
  const early = s.earlyChange;
  const outMark = o.length + LZW_OUTPUT_STEP;
  let end = Math.min(d.length, s.at + LZW_INPUT_STEP);
  let nx = s.next;
  let w = s.width;
  let prev = s.previous;
  let a = s.acc;
  let b = s.bits;
  let at = s.at;
  for (; at < end; at += 1) {
    a = ((a << 8) | d[at]) >>> 0;
    b += 8;
    while (b >= w) {
      const code = (a >>> (b - w)) & ((1 << w) - 1);
      b -= w;
      a &= (1 << b) - 1;
      if (code === 256) {
        nx = 258;
        w = 9;
        prev = -1;
        continue;
      }
      if (code === 257) return true;
      const pos = o.length;
      if (code < 256) {
        o.push(code);
      } else if (code < nx) {
        o.copyWithin(st[code], sz[code]);
        // Only a copy writes much: the stretch ends after this input byte once enough is written.
        if (o.length >= outMark) end = at + 1;
      } else if (code === nx && prev >= 0) {
        // The code being defined: the previous string plus its own first byte.
        if (prev < 256) o.push(prev);
        else o.copyWithin(st[prev], sz[prev]);
        o.push(o.byteAt(pos));
        if (o.length >= outMark) end = at + 1;
      } else {
        throw damaged('LZW data');
      }
      if (prev >= 0 && nx < 4096) {
        // The new code is the previous string plus the first byte of this one: in the output, the range
        // from the previous string's start, one byte longer.
        const prevLen = prev < 256 ? 1 : sz[prev];
        st[nx] = pos - prevLen;
        sz[nx] = prevLen + 1;
        nx += 1;
      }
      if (nx + early >= 1 << w && w < 12) w += 1;
      prev = code;
    }
  }
  s.next = nx;
  s.width = w;
  s.previous = prev;
  s.acc = a;
  s.bits = b;
  s.at = at;
  return at >= d.length;
}

function* lzw(data: Uint8Array, earlyChange: number, work: Work): Generator<void, Uint8Array, void> {
  const state = new LzwState(data, earlyChange, new Out(work, data.length * 3));
  yield* stretches(work, () => lzwStretch(state));
  return state.out.done();
}

function* asciiHex(data: Uint8Array, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length / 2 + 1);
  let high = -1;
  let i = 0;
  const run = (): boolean => {
    const o = out;
    const d = data;
    const end = Math.min(d.length, i + STEP_BYTES);
    let h = high;
    for (let at = i; at < end; at += 1) {
      const c = d[at];
      if (c === 0x3e) {
        high = h;
        return true;
      }
      if (isWhite(c)) continue;
      const v = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1;
      if (v < 0) throw damaged('ASCIIHex data');
      if (h < 0) h = v;
      else {
        o.push(h * 16 + v);
        h = -1;
      }
    }
    high = h;
    i = end;
    return end >= d.length;
  };
  yield* stretches(work, run);
  if (high >= 0) out.push(high * 16);
  return out.done();
}

function* ascii85(data: Uint8Array, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length);
  const group: number[] = [];
  const flush = (count: number): void => {
    let n = 0;
    for (let k = 0; k < 5; k += 1) n = n * 85 + (k < group.length ? group[k] : 84);
    for (let k = 0; k < count; k += 1) out.push((n >>> (24 - 8 * k)) & 0xff);
  };
  let i = 0;
  // (A stretch is `STEP_BYTES` bytes read; a `z` writes four bytes, so it writes at most four times that.)
  const run = (): boolean => {
    const o = out;
    const d = data;
    const g = group;
    const end = Math.min(d.length, i + STEP_BYTES);
    for (let at = i; at < end; at += 1) {
      const c = d[at];
      if (isWhite(c)) continue;
      if (c === 0x7e) return true; // ~>
      if (c === 0x7a && g.length === 0) {
        for (let k = 0; k < 4; k += 1) o.push(0);
        continue;
      }
      if (c < 0x21 || c > 0x75) throw damaged('ASCII85 data');
      g.push(c - 0x21);
      if (g.length === 5) {
        flush(4);
        g.length = 0;
      }
    }
    i = end;
    return end >= d.length;
  };
  yield* stretches(work, run);
  if (group.length === 1) throw damaged('ASCII85 data');
  if (group.length > 1) flush(group.length - 1);
  return out.done();
}

function* runLength(data: Uint8Array, work: Work): Generator<void, Uint8Array, void> {
  const out = new Out(work, data.length * 2);
  let i = 0;
  // A run writes up to 128 bytes from two: a stretch ends at `STEP_BYTES` bytes read and written together.
  const run = (): boolean => {
    const o = out;
    const d = data;
    const mark = i + o.length + STEP_BYTES;
    let at = i;
    while (at < d.length) {
      if (at + o.length >= mark) {
        i = at;
        return false;
      }
      const n = d[at];
      at += 1;
      if (n === 128) return true;
      if (n < 128) {
        const end = Math.min(d.length, at + n + 1);
        o.append(d.subarray(at, end));
        at = end;
      } else {
        if (at >= d.length) return true;
        o.repeat(d[at], 257 - n);
        at += 1;
      }
    }
    return true;
  };
  yield* stretches(work, run);
  return out.done();
}

const num = (v: PdfValue | undefined, fallback: number): number => (typeof v === 'number' && Number.isSafeInteger(v) ? v : fallback);

/** Calls `span(from, to)` over the output positions `0` to `total` in stretches of `STEP_BYTES` (see `stretches`). */
function* spans(work: Work, total: number, span: (from: number, to: number) => void): Generator<void, void, void> {
  let at = 0;
  yield* stretches(work, () => {
    const to = Math.min(total, at + STEP_BYTES);
    span(at, to);
    at = to;
    return at >= total;
  });
}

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
    const rows = Math.floor(out.length / rowBytes);
    if (rowBytes < STEP_BYTES) {
      // Whole rows per stretch, as many as fit in `STEP_BYTES`.
      const per = Math.floor(STEP_BYTES / rowBytes);
      let row = 0;
      yield* stretches(work, () => {
        const o = out;
        const rb = rowBytes;
        const c = colors;
        const last = Math.min(rows, row + per);
        for (let r = row * rb; r < last * rb; r += rb) {
          for (let i = c; i < rb; i += 1) o[r + i] = (o[r + i] + o[r + i - c]) & 0xff;
        }
        row = last;
        return row >= rows;
      });
    } else {
      // A row longer than a stretch: a stretch may start or end inside a row.
      yield* spans(work, rows * rowBytes, (from, to) => {
        const o = out;
        const rb = rowBytes;
        const c = colors;
        for (let p = from; p < to; ) {
          const r = Math.floor(p / rb) * rb;
          const end = Math.min(rb, p - r + (to - p));
          for (let i = Math.max(c, p - r); i < end; i += 1) o[r + i] = (o[r + i] + o[r + i - c]) & 0xff;
          p = r + end;
        }
      });
    }
    work.checkpoint();
    return out;
  }
  if (predictor < 10 || predictor > 15) throw damaged('predictor');
  const rows = Math.floor(data.length / (rowBytes + 1));
  const out = new Uint8Array(rows * rowBytes);
  yield* spans(work, out.length, (from, to) => {
    const o = out;
    const d = data;
    const rb = rowBytes;
    const bp = bpp;
    for (let p = from; p < to; ) {
      const r = Math.floor(p / rb);
      const type = d[r * (rb + 1)];
      const src = r * (rb + 1) + 1;
      const dst = r * rb;
      const end = Math.min(rb, p - dst + (to - p));
      for (let i = p - dst; i < end; i += 1) {
        const raw = d[src + i];
        const left = i >= bp ? o[dst + i - bp] : 0;
        const up = r > 0 ? o[dst - rb + i] : 0;
        const upLeft = r > 0 && i >= bp ? o[dst - rb + i - bp] : 0;
        let v: number;
        switch (type) {
          case 0: v = raw; break;
          case 1: v = raw + left; break;
          case 2: v = raw + up; break;
          case 3: v = raw + ((left + up) >> 1); break;
          case 4: {
            const pp = left + up - upLeft;
            const pa = Math.abs(pp - left);
            const pb = Math.abs(pp - up);
            const pc = Math.abs(pp - upLeft);
            v = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
            break;
          }
          default:
            throw damaged('predictor');
        }
        o[dst + i] = v & 0xff;
      }
      p = dst + end;
    }
  });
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

/** Elements of `/Filter` and `/DecodeParms` that `filtersOfSteps` resolves between two steps. */
const FILTERS_STEP = 4096;

/**
 * `filtersOf` in steps: the same values resolved in the same order, and the same faults found at the same points,
 * with a checkpoint and a step after every FILTERS_STEP elements of `/Filter` and `/DecodeParms` resolved (either
 * array can hold as many references as one object has values, each of them the start of a chain).
 */
export function* filtersOfSteps(
  dict: PdfDict,
  resolve: (v: PdfValue | undefined) => PdfValue,
  work: Work,
): Generator<void, { names: string[]; parms: (PdfDict | undefined)[] }, void> {
  const f = resolve(dict.get('Filter'));
  const p = resolve(dict.get('DecodeParms') ?? dict.get('DP'));
  let resolved = 0;
  const list: PdfValue[] = [];
  if (Array.isArray(f)) {
    for (let i = 0; i < f.length; i += 1) {
      list.push(resolve(f[i]));
      if (++resolved % FILTERS_STEP === 0) {
        work.checkpoint();
        yield;
      }
    }
  } else if (f !== null && f !== undefined) {
    list.push(f);
  }
  if (list.length > MAX_FILTERS) throw damaged('too many filters');
  const names = list.map((x) => {
    if (!(x instanceof PdfName)) throw damaged('filter');
    return x.name;
  });
  const plist: PdfValue[] = [];
  if (Array.isArray(p)) {
    for (let i = 0; i < p.length; i += 1) {
      plist.push(resolve(p[i]));
      if (++resolved % FILTERS_STEP === 0) {
        work.checkpoint();
        yield;
      }
    }
  } else {
    plist.push(p);
  }
  const parms = names.map((_, i) => {
    const v = plist[i];
    return v instanceof PdfDict ? v : undefined;
  });
  return { names, parms };
}

/**
 * Decodes `data` through `names` (in order), within the budget. A step of the reading: it checks the time limit
 * and the abort and gives a turn every few tens of thousands of bytes of each decoder (but Flate's own inflation), and
 * after each inflation that another filter follows.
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
        // A step after each inflation that another filter follows (inflate has checked the budget).
        if (i + 1 < names.length) yield;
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
