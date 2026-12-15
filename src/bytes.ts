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
    i = commentEnd(bytes, i);
  }
}

/** How many comments one bounded skip passes before it stops. */
const SKIP_COMMENTS = 4096;

/**
 * As skipSpace, but it stops after SKIP_COMMENTS comments or once it has passed WINDOW bytes: then it returns
 * -(i + 1), where `i` is the offset it stopped at. It stops only between whole white-space bytes or at the end of
 * a comment, so skipSpace from `i` gives the same end as skipSpace from `at`.
 */
export function skipSpaceBounded(bytes: Uint8Array, at: number): number {
  const end = Math.min(bytes.length, at + WINDOW);
  let i = at;
  let comments = 0;
  for (;;) {
    while (i < end && isWhite(bytes[i])) i += 1;
    if (i < bytes.length && isWhite(bytes[i])) return -(i + 1);
    if (bytes[i] !== 0x25) return i;
    if (comments === SKIP_COMMENTS || i >= end) return -(i + 1);
    comments += 1;
    i = commentEnd(bytes, i);
  }
}

/** skipSpace in bounded steps, with a yield between two steps. */
export function* skipSpaceSteps(bytes: Uint8Array, at: number): Generator<void, number, void> {
  let p = skipSpaceBounded(bytes, at);
  while (p < 0) {
    yield;
    p = skipSpaceBounded(bytes, -p - 1);
  }
  return p;
}

/** How much of the data one step of a comment search covers. */
const COMMENT_WINDOW = 1 << 16;

/**
 * Where the comment at `at` ends: at the first CR or LF, or at the end of the data. The search runs window
 * by window, so it reads no further than the comment: the whole file is read once however many comments it
 * holds.
 */
export function commentEnd(bytes: Uint8Array, at: number): number {
  // Most comments are short: look at the first bytes directly, then search the rest natively.
  const near = Math.min(bytes.length, at + 256);
  for (let i = at; i < near; i += 1) if (bytes[i] === 0x0a || bytes[i] === 0x0d) return i;
  if (near === bytes.length) return near;
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let w = near; w < view.length; w += COMMENT_WINDOW) {
    const part = view.subarray(w, Math.min(view.length, w + COMMENT_WINDOW));
    const lf = part.indexOf(0x0a);
    const cr = part.indexOf(0x0d);
    if (lf >= 0 || cr >= 0) return w + (lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr));
  }
  return view.length;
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

/** How much of the file one search step covers before it gives way. */
export const WINDOW = 1 << 20;

/**
 * Calls `visit` with every offset of `word` in `bytes` as it is found, in increasing order, searched one window
 * at a time with a yield after each window. Nothing is collected: the caller keeps what it needs.
 */
export function* eachOffset(bytes: Uint8Array, word: string, visit: (at: number) => void): Generator<void, void, void> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let last = -1;
  for (let w = 0; w < buffer.length; w += WINDOW) {
    // Windows overlap by the word's length less one, so a match across a border is found in the window it
    // starts in, and only there; the search within a window runs forwards, so the offsets increase (`last`
    // only makes that explicit).
    const view = buffer.subarray(w, Math.min(buffer.length, w + WINDOW + word.length - 1));
    for (let i = view.indexOf(word, 0, 'latin1'); i >= 0; i = view.indexOf(word, i + 1, 'latin1')) {
      const at = w + i;
      if (at <= last) continue;
      last = at;
      visit(at);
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
