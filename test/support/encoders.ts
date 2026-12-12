// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Encoders for the general-purpose stream filters (ASCIIHex, ASCII85, RunLength, LZW) and for the TIFF and PNG
// predictors, written for the tests: they make the streams that the decoders are tested on. They share no code
// with the library, so a decoder is never tested against its own mirror image.

import { deflateSync } from 'node:zlib';

/** ASCIIHex: two hex digits a byte, `>` at the end. */
export const encodeHex = (data: Uint8Array): Uint8Array => new Uint8Array(Buffer.from(`${Buffer.from(data).toString('hex').toUpperCase()}>`, 'latin1'));

/** ASCII85: five characters for four bytes, `z` for four zero bytes, `~>` at the end. */
export function encodeAscii85(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  for (; i + 4 <= data.length; i += 4) {
    let n = ((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]) >>> 0;
    if (n === 0) {
      out.push(0x7a);
      continue;
    }
    const group = [0, 0, 0, 0, 0];
    for (let k = 4; k >= 0; k -= 1) {
      group[k] = (n % 85) + 0x21;
      n = Math.floor(n / 85);
    }
    out.push(...group);
  }
  const rest = data.length - i;
  if (rest > 0) {
    let n = 0;
    for (let k = 0; k < 4; k += 1) n = n * 256 + (k < rest ? data[i + k] : 0);
    const group = [0, 0, 0, 0, 0];
    for (let k = 4; k >= 0; k -= 1) {
      group[k] = (n % 85) + 0x21;
      n = Math.floor(n / 85);
    }
    out.push(...group.slice(0, rest + 1));
  }
  out.push(0x7e, 0x3e);
  return new Uint8Array(out);
}

/** RunLength: runs of three or more equal bytes as repeats, the rest as literal runs of up to 128 bytes; 128 at the end. */
export function encodeRunLength(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  const literal: number[] = [];
  const flush = (): void => {
    for (let at = 0; at < literal.length; at += 128) {
      const part = literal.slice(at, at + 128);
      out.push(part.length - 1, ...part);
    }
    literal.length = 0;
  };
  for (let i = 0; i < data.length; ) {
    let run = 1;
    while (i + run < data.length && data[i + run] === data[i] && run < 128) run += 1;
    if (run >= 3) {
      flush();
      out.push(257 - run, data[i]);
      i += run;
    } else {
      literal.push(data[i]);
      i += 1;
    }
  }
  flush();
  out.push(128);
  return new Uint8Array(out);
}

/** LZW with codes of 9 to 12 bits, a clear code at the start and when the table is full, end code 257 (EarlyChange 1). */
export function encodeLzw(data: Uint8Array, earlyChange = 1): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  let width = 9;
  const emit = (code: number): void => {
    acc = (acc << width) | code;
    bits += width;
    while (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  };
  let table = new Map<number, number>();
  let next = 258;
  // The decoder is one entry behind: the width grows when the next code to be defined, plus the early change, passes the range.
  const widen = (): void => {
    if (next + earlyChange > 1 << width && width < 12) width += 1;
  };
  emit(256);
  if (data.length > 0) {
    let current = data[0];
    for (let i = 1; i < data.length; i += 1) {
      const key = current * 256 + data[i];
      const known = table.get(key);
      if (known !== undefined) {
        current = known;
        continue;
      }
      emit(current);
      table.set(key, next);
      next += 1;
      widen();
      if (next >= 4094) {
        emit(256);
        table = new Map();
        next = 258;
        width = 9;
      }
      current = data[i];
    }
    emit(current);
    next += 1;
    widen();
  }
  emit(257);
  if (bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return new Uint8Array(out);
}

/** TIFF predictor 2 (8 bits, one colour): each byte is the difference to the one before it in its row. */
export function tiffForward(data: Uint8Array, columns: number): Uint8Array {
  const out = data.slice();
  for (let r = 0; r + columns <= data.length; r += columns) {
    for (let i = 1; i < columns; i += 1) out[r + i] = (data[r + i] - data[r + i - 1]) & 0xff;
  }
  return out;
}

/** PNG predictors (10 to 15), 8 bits, one colour: every row gets a type byte (0 to 4 in turn) and its filtered bytes. */
export function pngForward(data: Uint8Array, columns: number): Uint8Array {
  const rows = Math.floor(data.length / columns);
  const out = new Uint8Array(rows * (columns + 1));
  for (let r = 0; r < rows; r += 1) {
    const type = r % 5;
    out[r * (columns + 1)] = type;
    for (let i = 0; i < columns; i += 1) {
      const raw = data[r * columns + i];
      const left = i > 0 ? data[r * columns + i - 1] : 0;
      const up = r > 0 ? data[(r - 1) * columns + i] : 0;
      const upLeft = r > 0 && i > 0 ? data[(r - 1) * columns + i - 1] : 0;
      let predicted = 0;
      if (type === 1) predicted = left;
      else if (type === 2) predicted = up;
      else if (type === 3) predicted = (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[r * (columns + 1) + 1 + i] = (raw - predicted) & 0xff;
    }
  }
  return out;
}

/** One stage of a filter chain, as the stream dictionary names it. */
export interface Stage {
  name: 'ASCIIHexDecode' | 'ASCII85Decode' | 'RunLengthDecode' | 'LZWDecode' | 'FlateDecode';
  /** For LZWDecode and FlateDecode: a predictor (2 TIFF, 15 PNG) over rows of `columns` bytes. */
  predictor?: 2 | 15;
  columns?: number;
}

/** What the stage's decoder is given for `data` as its decoded form. */
export function encodeStage(stage: Stage, data: Uint8Array): Uint8Array {
  let plain = data;
  if (stage.predictor !== undefined) plain = stage.predictor === 2 ? tiffForward(data, stage.columns!) : pngForward(data, stage.columns!);
  switch (stage.name) {
    case 'ASCIIHexDecode':
      return encodeHex(plain);
    case 'ASCII85Decode':
      return encodeAscii85(plain);
    case 'RunLengthDecode':
      return encodeRunLength(plain);
    case 'LZWDecode':
      return encodeLzw(plain);
    case 'FlateDecode':
      return new Uint8Array(deflateSync(plain));
  }
}

/** `payload` encoded for a chain given in decoding order: the last stage's encoding is applied first. */
export function encodeChain(chain: Stage[], payload: Uint8Array): Uint8Array {
  let data = payload;
  for (let i = chain.length - 1; i >= 0; i -= 1) data = encodeStage(chain[i], data);
  return data;
}

/** `/Filter` and `/DecodeParms` entries of a stream dictionary for a chain. */
export function filterEntries(chain: Stage[]): string {
  if (chain.length === 0) return '';
  const names = chain.map((s) => `/${s.name}`).join(' ');
  const parms = chain.map((s) => (s.predictor === undefined ? 'null' : `<< /Predictor ${s.predictor} /Columns ${s.columns} >>`));
  return `/Filter [${names}]${chain.some((s) => s.predictor !== undefined) ? ` /DecodeParms [${parms.join(' ')}]` : ''}`;
}

/** Bytes that do not repeat and do not compress to nothing: letters in a fixed pseudo-random order. */
export function letters(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let s = seed;
  for (let i = 0; i < length; i += 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    out[i] = 0x61 + ((s >>> 16) % 26);
  }
  return out;
}
