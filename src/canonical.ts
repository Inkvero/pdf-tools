// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The canonical form of the objects read on the way to the embedded files: the tokens as producers write them,
// well inside the fixed windows and limits of every reader's tokenizer (a reference read within a window of 20
// bytes, a number token within 64, a run of comments within 1 000, an object header part within 64).

/** The longest run of white space between two tokens (producers write at most 7). */
export const MAX_SPACE = 8;
/** The longest number token (producers write at most 16 characters). */
export const MAX_NUMBER = 20;
/** The most comments in one object or trailer, each of at most MAX_COMMENT bytes (ReportLab writes one in its trailer). */
export const MAX_COMMENTS = 2;
export const MAX_COMMENT = 128;
/** The most digits of an object number (8388607 is the highest MuPDF takes) and of a generation. */
export const MAX_OBJECT_DIGITS = 7;
export const MAX_GENERATION_DIGITS = 5;

const isSpace = (c: number | undefined): boolean => c === 0x20 || c === 0x0a || c === 0x0d;
const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 0x30 && c <= 0x39;
/** A delimiter that ends a regular token. */
const isDelimiter = (c: number | undefined): boolean =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
const isRegular = (c: number | undefined): boolean => c !== undefined && !isDelimiter(c) && !isSpace(c) && c !== 0x09 && c !== 0x0c && c !== 0x00;

/** Whether `b[from..to)` is an unsigned whole number in digits without leading zeros, of at most `max` digits. */
export function plainDigits(b: Uint8Array, from: number, to: number, max: number): boolean {
  if (to <= from || to - from > max) return false;
  for (let i = from; i < to; i += 1) if (!isDigit(b[i])) return false;
  return to - from === 1 || b[from] !== 0x30;
}

/**
 * Whether a number token is written as producers write it: an optional minus, digits without a leading zero (or one
 * zero), and optionally a point and digits (`0.5`, `.5`, `-3.25`); at most MAX_NUMBER characters, no plus sign.
 */
export function plainNumber(b: Uint8Array, from: number, to: number): boolean {
  if (to - from > MAX_NUMBER) return false;
  let i = from;
  if (b[i] === 0x2d) i += 1;
  const intStart = i;
  let c = b[i];
  while (i < to && c >= 0x30 && c <= 0x39) c = b[++i];
  const intEnd = i;
  if (intEnd - intStart > 1 && b[intStart] === 0x30) return false;
  if (i === to) return intEnd > intStart;
  if (c !== 0x2e) return false;
  const fracStart = ++i;
  c = b[i];
  while (i < to && c >= 0x30 && c <= 0x39) c = b[++i];
  return i === to && i > fracStart;
}

/**
 * Whether the header of numbers of an object stream, the data before `first`, is written as producers write it:
 * whole numbers in plain digits (at most 10), each followed by one space or one end of line, and nothing but up to
 * MAX_SPACE bytes of white space after the last; no comment (pypdf reads no offset after one).
 */
export function plainObjectStreamHeader(b: Uint8Array, first: number): boolean {
  let i = 0;
  while (i < first) {
    const start = i;
    while (i < first && isDigit(b[i])) i += 1;
    if (i === start) {
      // Only white space after the last number.
      if (first - i > MAX_SPACE) return false;
      for (; i < first; i += 1) if (!isSpace(b[i])) return false;
      return true;
    }
    if (!plainDigits(b, start, i, 10)) return false;
    // One separator: a space, LF, CR or CR LF.
    if (b[i] === 0x0d && b[i + 1] === 0x0a) i += 2;
    else if (isSpace(b[i])) i += 1;
    else return false;
  }
  return true;
}

/**
 * The white space and comments from `from` to `to` (between a header's `obj` and the value): -1 when they are not
 * in the canonical form, else how many comments they hold.
 */
export function gapForm(b: Uint8Array, from: number, to: number): number {
  let comments = 0;
  let run = 0;
  for (let i = from; i < to; ) {
    const c = b[i];
    if (isSpace(c)) {
      if (++run > MAX_SPACE) return -1;
      i += 1;
    } else if (c === 0x25) {
      const start = i;
      while (i < to && b[i] !== 0x0a && b[i] !== 0x0d) i += 1;
      if (i - start > MAX_COMMENT) return -1;
      comments += 1;
      run = 0;
    } else return -1;
  }
  return comments;
}

/**
 * Whether the object header at `at` is `num gen obj` with the numbers in digits without leading zeros (the header
 * being at the start of a line with single spaces is checked with the rest of the one form).
 */
export function canonicalHeader(b: Uint8Array, at: number): boolean {
  let i = at;
  while (isDigit(b[i])) i += 1;
  if (!plainDigits(b, at, i, MAX_OBJECT_DIGITS) || b[i] !== 0x20) return false;
  const g = i + 1;
  i = g;
  while (isDigit(b[i])) i += 1;
  return plainDigits(b, g, i, MAX_GENERATION_DIGITS);
}

/**
 * Whether the text from `from` to `to` (the header of numbers of an object stream, or a trailer after its keyword,
 * up to the end of its outermost dictionary) is in the canonical form: white space only
 * space, LF and CR, in runs of at most MAX_SPACE bytes; at most MAX_COMMENTS short comments; every number in its plain form; every reference
 * `num gen R` with one space between its parts and the numbers in plain digits.
 */
export function canonicalText(b: Uint8Array, from: number, to: number, trailer = false): boolean {
  let i = from;
  let depth = 0;
  let comments = 0;
  // The last two number tokens, for a reference: where each starts and ends, and the white space after each.
  let n1s = -1;
  let n1e = -1;
  let n2s = -1;
  let n2e = -1;
  while (i < to) {
    const c = b[i];
    if (isSpace(c)) {
      const start = i;
      while (i < to && isSpace(b[i])) i += 1;
      if (i - start > MAX_SPACE) return false;
      continue;
    }
    if (c === 0x25) {
      const start = i;
      while (i < to && b[i] !== 0x0a && b[i] !== 0x0d) i += 1;
      comments += 1;
      if (comments > MAX_COMMENTS || i - start > MAX_COMMENT) return false;
      continue;
    }
    if (c === 0x09 || c === 0x0c || c === 0x00) return false;
    if (c === 0x28) {
      // A literal string: balanced parentheses, escapes skipped.
      let level = 0;
      for (; i < to; i += 1) {
        if (b[i] === 0x5c) {
          i += 1;
          continue;
        }
        if (b[i] === 0x28) level += 1;
        else if (b[i] === 0x29 && --level === 0) break;
      }
      i += 1;
      n1s = n2s = -1;
      continue;
    }
    if (c === 0x3c && b[i + 1] !== 0x3c) {
      while (i < to && b[i] !== 0x3e) i += 1;
      i += 1;
      n1s = n2s = -1;
      continue;
    }
    if ((c === 0x3c && b[i + 1] === 0x3c) || (c === 0x3e && b[i + 1] === 0x3e)) {
      depth += c === 0x3c ? 1 : -1;
      i += 2;
      n1s = n2s = -1;
      if (trailer && depth === 0) return true;
      continue;
    }
    if (c === 0x5b || c === 0x5d) {
      i += 1;
      n1s = n2s = -1;
      continue;
    }
    if (c === 0x2f) {
      i += 1;
      while (i < to && isRegular(b[i])) i += 1;
      n1s = n2s = -1;
      continue;
    }
    if (!isRegular(c)) return false;
    const start = i;
    while (i < to && isRegular(b[i])) i += 1;
    const first = b[start];
    if (isDigit(first) || first === 0x2d || first === 0x2e || first === 0x2b) {
      if (!plainNumber(b, start, i)) return false;
      n1s = n2s;
      n1e = n2e;
      n2s = start;
      n2e = i;
      continue;
    }
    if (i - start === 1 && first === 0x52) {
      // `R`: the two numbers before it, one space apart and one space before R.
      if (n1s < 0 || n2s < 0 || n2s !== n1e + 1 || start !== n2e + 1 || b[n1e] !== 0x20 || b[n2e] !== 0x20) return false;
      if (!plainDigits(b, n1s, n1e, MAX_OBJECT_DIGITS) || !plainDigits(b, n2s, n2e, MAX_GENERATION_DIGITS)) return false;
      n1s = n2s = -1;
      continue;
    }
    // A keyword (true, false, null).
    n1s = n2s = -1;
  }
  return !trailer;
}
