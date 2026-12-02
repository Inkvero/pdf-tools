// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Byte-level helpers for the scanner: PDF whitespace and delimiters, keywords, integers.

/** NUL, TAB, LF, FF, CR, SPACE, and VT, which some readers also take as whitespace. */
export const isWhite = (c: number | undefined): boolean =>
  c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00 || c === 0x0b;
/** ( ) < > [ ] { } / % */
export const isDelimiter = (c: number | undefined): boolean =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
export const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 0x30 && c <= 0x39;
/** The end of a token: end of data, whitespace or a delimiter. */
export const endsToken = (c: number | undefined): boolean => c === undefined || isWhite(c) || isDelimiter(c);

/** The offset after whitespace and comments from `at`. */
export function skipSpace(bytes: Uint8Array, at: number): number {
  let i = at;
  for (;;) {
    while (i < bytes.length && isWhite(bytes[i])) i += 1;
    if (bytes[i] !== 0x25) return i;
    // A comment runs to the end of the line: find LF with Buffer's native search, then a CR before it.
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let lf = view.indexOf(0x0a, i);
    if (lf < 0) lf = bytes.length;
    const cr = view.subarray(i, lf).indexOf(0x0d);
    i = cr >= 0 ? i + cr : lf;
  }
}

/** Whether `word` is at `at`, followed by the end of a token. */
export function keywordAt(bytes: Uint8Array, at: number, word: string): boolean {
  if (at + word.length > bytes.length) return false;
  for (let k = 0; k < word.length; k += 1) if (bytes[at + k] !== word.charCodeAt(k)) return false;
  return endsToken(bytes[at + word.length]);
}

/** A non-negative integer of at most `maxDigits` digits at `at`, or undefined. */
export function intAt(bytes: Uint8Array, at: number, maxDigits: number): { value: number; end: number } | undefined {
  let i = at;
  let value = 0;
  while (i < bytes.length && isDigit(bytes[i])) {
    if (i - at >= maxDigits) return undefined;
    value = value * 10 + (bytes[i] - 0x30);
    i += 1;
  }
  return i === at ? undefined : { value, end: i };
}

/** Every offset of `word` in `bytes`, in order. */
export function allOffsets(bytes: Uint8Array, word: string): number[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let i = buffer.indexOf(word, 0, 'latin1'); i >= 0; i = buffer.indexOf(word, i + 1, 'latin1')) out.push(i);
  return out;
}

/** How much of the file one search step covers before it gives way. */
const WINDOW = 1 << 20;

/** Every offset of `word` in `bytes`, in order, searched one window at a time with a yield between windows. */
export function* offsetsOf(bytes: Uint8Array, word: string, out: number[]): Generator<void, void, void> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let w = 0; w < buffer.length; w += WINDOW) {
    const end = Math.min(buffer.length, w + WINDOW + word.length - 1);
    const view = buffer.subarray(w, end);
    // Windows overlap by the word's length less one, so a match across a border is found once, in the next.
    for (let i = view.indexOf(word, 0, 'latin1'); i >= 0; i = view.indexOf(word, i + 1, 'latin1')) {
      if (out.length === 0 || out[out.length - 1] < w + i) out.push(w + i);
    }
    yield;
  }
}

/** The first value in a sorted list that is at least `at`, or undefined. */
export function firstAtLeast(sorted: number[], at: number): number | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length ? sorted[lo] : undefined;
}

/** The text of a byte range as Latin-1. */
export const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
