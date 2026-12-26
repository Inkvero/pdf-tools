// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The value parser: this library's own tokenizer and parser for PDF objects. It reads odd syntax the way
// pdf.js reads it (its Lexer and Parser, version 6.5.438), because that is the most widely deployed tolerant
// reader and an inspection must see what such a reader sees:
//
// - a dictionary key that is not a name is skipped, token by token, and parsing goes on;
// - a word that is not a keyword (`foo`, `{`, `}`) is a value of its own (a keyword), not an error;
// - numbers: a second minus is ignored (`--5` is -5), a minus in the middle is ignored (`1-2` is 12), a second
//   point ends the number (`4.5.6` is 4.5, then .6), a lone sign or point before SP, HT, CR, LF, `(`, `<` or
//   the end of data is 0 (before anything else pdf.js gives up: read as 0 and marked odd);
// - names: `#` followed by two hex digits is that byte, otherwise the `#` stays as it is;
// - hex strings ignore characters that are not hex digits; strings and hex strings may end at the end of data;
// - a stream's data starts after the end of the line that holds `stream`; its length is /Length when the next
//   token there is `endstream` (a referenced /Length is resolved through ReadOptions.lengths, one candidate per
//   reading), otherwise up to the next `end` + `stream`, or `end` + `steam`/`strea` before SP, HT, CR or LF,
//   whose whole word is then skipped; an end within the last 9 bytes is used, but marked odd (pdf.js does not
//   look there); a stream after a nested dictionary is marked so that the reader inspects every reading;
// - two integers followed by `R` are a reference.
//
// Where pdf.js gives up on an object (the end of data inside an array or dictionary, a stray `)` inside the
// value, a number that is not one, a stream without an end), this parser goes on as far as it can, so that a more
// tolerant reader's view is covered too, and marks the value `odd`: the reader counts such an object as
// unresolved. (pdf.js also gives up when one of the two tokens it reads ahead after the value is bad; this
// parser reads such an object without marking it: it sees more.) Every value counts against `maxValues` and `maxObjectValues`, nesting against `maxDepth`, and
// long scans check the time limit. Nothing is kept in global state.

import { commentEnd, firstAtLeast, isDigit, keywordAt, latin1, skipSpace, skipSpaceBounded, skipSpaceSteps, WINDOW } from './bytes.ts';
import { gapForm, MAX_COMMENT, MAX_COMMENTS, MAX_GENERATION_DIGITS, MAX_NUMBER, MAX_OBJECT_DIGITS, MAX_SPACE, plainDigits, plainNumber } from './canonical.ts';
import { limitError } from './errors.ts';
import { markReal, PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue, withReals } from './values.ts';
import type { Work } from './work.ts';

/** The longest number token read in an object header. */
/** The longest keyword pdf.js reads; a longer one is an error there. */
const MAX_KEYWORD = 128;
/** How many bytes a scan reads between two checks of the time limit. */
const SCAN_CHECK = 1 << 20;
/** Values of one object read between two steps, when the object is read in steps (see Lexer.paced). */
const READ_STEP = 1024;
/** Values read between two looks at the clock, and the time after which a step comes sooner than READ_STEP values. */
const READ_LOOK = 64;
const READ_STEP_MS = 2;
/**
 * The depth to which an object read in steps is read in steps (the default maxDepth); deeper, the rest of a value is
 * read at once: generators nested as deep as maxDepth allows when raised would run out of stack where the reading at
 * once does not.
 */
const STEP_DEPTH = 64;
/**
 * The longest name in the accepted form: its bytes after the `/` as written, before any `#xx` is decoded (the `/`
 * not counted). A longer one is read as a token that is odd and irregular, without its value (no real file comes
 * near it; the longest names seen are a few dozen bytes).
 */
const MAX_NAME = 4096;
/** A name written in at most this many bytes is built a character at a time (see Lexer.name). */
const SHORT_NAME = 128;
/** The longest number in the accepted form: the whole token as written (signs, digits, point); a longer one is read the same way, without its value. */
const MAX_NUMBER_WRITTEN = 4096;

/** Whether `name` is the value of a name written in more than MAX_NAME bytes (it holds MAX_NAME + 1 bytes; a name of the accepted form decodes to at most MAX_NAME). */
const isLongName = (name: string): boolean => name.length > MAX_NAME;

/** A syntax error found while parsing. Its message never holds text from the file. */
export class ParseError extends Error {}

// pdf.js's character classes: 1 whitespace, 2 delimiter.
const CLASS = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) CLASS[c] = 1;
for (const c of [0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) CLASS[c] = 2;
// qpdf takes VT (0x0b) as whitespace too.
const CLASS_QPDF = CLASS.slice();
CLASS_QPDF[0x0b] = 1;

function hexDigit(c: number | undefined): number {
  if (c === undefined) return -1;
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

/** The value of a number token as pdf.js reads it (Lexer.getNumber), or NaN when pdf.js would refuse it. */
export function pdfNumber(bytes: Uint8Array, at: number): { value: number; end: number } {
  let i = at;
  let ch = bytes[i];
  let sign = 1;
  let divideBy = 0;
  if (ch === 0x2d) {
    sign = -1;
    ch = bytes[++i];
    if (ch === 0x2d) ch = bytes[++i];
  } else if (ch === 0x2b) {
    ch = bytes[++i];
  }
  while (ch === 0x0a || ch === 0x0d) ch = bytes[++i];
  if (ch === 0x2e) {
    divideBy = 10;
    ch = bytes[++i];
  }
  if (ch === undefined || ch < 0x30 || ch > 0x39) {
    // pdf.js's isWhiteSpace here is SP, HT, CR and LF only (not NUL or FF).
    if (ch === undefined || ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a || ch === 0x28 || ch === 0x3c) return { value: 0, end: i };
    return { value: Number.NaN, end: i };
  }
  let value = ch - 0x30;
  for (i += 1; i < bytes.length; i += 1) {
    const c = bytes[i];
    if (c >= 0x30 && c <= 0x39) {
      if (divideBy !== 0) divideBy *= 10;
      value = value * 10 + (c - 0x30);
    } else if (c === 0x2e) {
      if (divideBy === 0) divideBy = 1;
      else break;
    } else if (c !== 0x2d) {
      break;
    }
  }
  if (divideBy !== 0) value /= divideBy;
  return { value: sign * value, end: i };
}

/**
 * pdfNumber for a token of the value parser: the same reading, except that it reads at most MAX_NUMBER_WRITTEN + 1
 * bytes. A token that ends further than MAX_NUMBER_WRITTEN bytes from `at` is longer than the cap (its value and end
 * are then not those of the whole token; see numberEnd). A copy rather than a parameter of pdfNumber, and the cap
 * as the loops' own bound rather than a test inside them: the token read is the hottest path of the parser, and
 * this keeps it as fast as before.
 */
function cappedNumber(bytes: Uint8Array, at: number): { value: number; end: number } {
  let i = at;
  const stop = Math.min(bytes.length, at + MAX_NUMBER_WRITTEN + 1);
  let ch = bytes[i];
  let sign = 1;
  let divideBy = 0;
  if (ch === 0x2d) {
    sign = -1;
    ch = bytes[++i];
    if (ch === 0x2d) ch = bytes[++i];
  } else if (ch === 0x2b) {
    ch = bytes[++i];
  }
  while ((ch === 0x0a || ch === 0x0d) && i < stop) ch = bytes[++i];
  if (ch === 0x2e) {
    divideBy = 10;
    ch = bytes[++i];
  }
  if (ch === undefined || ch < 0x30 || ch > 0x39) {
    // pdf.js's isWhiteSpace here is SP, HT, CR and LF only (not NUL or FF).
    if (ch === undefined || ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a || ch === 0x28 || ch === 0x3c) return { value: 0, end: i };
    return { value: Number.NaN, end: i };
  }
  let value = ch - 0x30;
  for (i += 1; i < stop; i += 1) {
    const c = bytes[i];
    if (c >= 0x30 && c <= 0x39) {
      if (divideBy !== 0) divideBy *= 10;
      value = value * 10 + (c - 0x30);
    } else if (c === 0x2e) {
      if (divideBy === 0) divideBy = 1;
      else break;
    } else if (c !== 0x2d) {
      break;
    }
  }
  if (divideBy !== 0) value /= divideBy;
  return { value: sign * value, end: i };
}

/**
 * Where the number token at `at` ends, as pdfNumber finds it, without its value; `step` is called every
 * SCAN_CHECK bytes (the time limit).
 */
function numberEnd(bytes: Uint8Array, at: number, step: () => void): number {
  let i = at;
  let ch = bytes[i];
  let point = false;
  let checked = at;
  if (ch === 0x2d) {
    ch = bytes[++i];
    if (ch === 0x2d) ch = bytes[++i];
  } else if (ch === 0x2b) {
    ch = bytes[++i];
  }
  while (ch === 0x0a || ch === 0x0d) {
    ch = bytes[++i];
    if (i - checked >= SCAN_CHECK) {
      step();
      checked = i;
    }
  }
  if (ch === 0x2e) {
    point = true;
    ch = bytes[++i];
  }
  if (ch === undefined || ch < 0x30 || ch > 0x39) return i;
  for (i += 1; i < bytes.length; i += 1) {
    const c = bytes[i];
    if (c === 0x2e) {
      if (point) break;
      point = true;
    } else if ((c < 0x30 || c > 0x39) && c !== 0x2d) {
      break;
    }
    if (i - checked >= SCAN_CHECK) {
      step();
      checked = i;
    }
  }
  return i;
}

/** Whether a byte can start a number token, as pdf.js's lexer reads it. */
export const isNumberStart = (c: number | undefined): boolean => c !== undefined && ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e);

/** Where a string's decoding stands between two parts: the next byte to read, the next to write, a hex digit waiting for its pair (-1: none). */
interface Decoding {
  i: number;
  n: number;
  first: number;
}

/** Bytes of a string read between two steps when it is decoded in steps (`bytesSteps`). */
const DECODE_STEP = 64 * 1024;

/**
 * The bytes of a literal string, decoded as pdf.js decodes them (Lexer.getString). Without a backslash this is
 * `raw` itself, a view of the file's bytes: callers only read string bytes. `step` is called every SCAN_CHECK bytes
 * (the time limit).
 */
function decodeString(raw: Uint8Array, step: () => void): Uint8Array {
  if (raw.indexOf(0x5c) < 0) return raw;
  // No escape decodes to more bytes than it is written in, so the result fits in as many bytes as `raw`.
  const out = new Uint8Array(raw.length);
  const d: Decoding = { i: 0, n: 0, first: -1 };
  for (;;) {
    literalPart(raw, out, d, d.i + SCAN_CHECK);
    if (d.i >= raw.length) return out.subarray(0, d.n);
    step();
  }
}

/** As `decodeString`, in steps: the same bytes, with `step` called and a step given after every DECODE_STEP bytes read. */
function* decodeStringSteps(raw: Uint8Array, step: () => void): Generator<void, Uint8Array, void> {
  for (let at = 0; ; at += DECODE_STEP) {
    if (at >= raw.length) return raw;
    if (raw.subarray(at, at + DECODE_STEP).indexOf(0x5c) >= 0) break;
    step();
    yield;
  }
  const out = new Uint8Array(raw.length);
  const d: Decoding = { i: 0, n: 0, first: -1 };
  for (;;) {
    literalPart(raw, out, d, d.i + DECODE_STEP);
    if (d.i >= raw.length) return out.subarray(0, d.n);
    step();
    yield;
  }
}

/**
 * Decodes the literal string `raw` from `d.i` on into `out` from `d.n` on, as `decodeString` describes, up to the
 * first byte at or after `to` that starts no escape (an escape is read whole), and notes in `d` where it stopped.
 */
function literalPart(raw: Uint8Array, out: Uint8Array, d: Decoding, to: number): void {
  const end = Math.min(to, raw.length);
  let n = d.n;
  let i = d.i;
  for (; i < end; i += 1) {
    const c = raw[i];
    if (c !== 0x5c) {
      out[n++] = c;
      continue;
    }
    const e = raw[++i];
    if (e === undefined) break;
    switch (e) {
      case 0x6e: out[n++] = 0x0a; break;
      case 0x72: out[n++] = 0x0d; break;
      case 0x74: out[n++] = 0x09; break;
      case 0x62: out[n++] = 0x08; break;
      case 0x66: out[n++] = 0x0c; break;
      case 0x0d:
        if (raw[i + 1] === 0x0a) i += 1;
        break;
      case 0x0a:
        break;
      default:
        if (e >= 0x30 && e <= 0x37) {
          let x = e & 0x0f;
          if (raw[i + 1] >= 0x30 && raw[i + 1] <= 0x37) {
            x = (x << 3) + (raw[++i] & 0x0f);
            if (raw[i + 1] >= 0x30 && raw[i + 1] <= 0x37) x = (x << 3) + (raw[++i] & 0x0f);
          }
          out[n++] = x & 0xff;
        } else {
          out[n++] = e;
        }
    }
  }
  // (A backslash at the very end stops the decoding: `i` is past the end then.)
  d.i = i;
  d.n = n;
}

/** Whether a hex string holds a character that is neither a hex digit nor white space (pdf.js skips it, qpdf does not). */
function hexIrregular(raw: Uint8Array): boolean {
  // The written form: hex digits only, an even number of them (no white space, no odd last digit that readers
  // complete differently).
  for (const c of raw) if (hexDigit(c) < 0) return true;
  return raw.length % 2 === 1;
}

/**
 * Whether a literal string is outside its written form: a raw CR or LF in it (MuPDF and qpdf read a CR or CR LF
 * as LF, pdf.js and pypdf keep it), a backslash before a line end (pypdf takes two line ends after it as one), or
 * an escape readers read differently.
 */
function literalIrregular(raw: Uint8Array): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c === 0x0d || c === 0x0a) return true;
    if (c === 0x5c) {
      if (escapeIrregular(raw, i) || raw[i + 1] === 0x0d || raw[i + 1] === 0x0a) return true;
      i += 1;
    }
  }
  return false;
}

/**
 * Whether the escape at `i` (a backslash) is one readers read differently: an escape that is not defined (`\\q`),
 * an octal code above 377, or a backslash at the end of the data.
 */
function escapeIrregular(b: Uint8Array, i: number): boolean {
  const e = b[i + 1];
  if (e === undefined) return true;
  if (e >= 0x30 && e <= 0x37) {
    let x = e - 0x30;
    for (let n = 2; n <= 3 && b[i + n] >= 0x30 && b[i + n] <= 0x37; n += 1) x = x * 8 + b[i + n] - 0x30;
    return x > 0xff;
  }
  // n r t b f ( ) \ and a line end
  return !(e === 0x6e || e === 0x72 || e === 0x74 || e === 0x62 || e === 0x66 || e === 0x28 || e === 0x29 || e === 0x5c || e === 0x0d || e === 0x0a);
}

/** The index of the first value in sorted `list` that is at least `x` (list.length when none). */
function lowerBound(list: number[], x: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Whether a number token is written as an optional sign, digits and at most one point (`1.2.3`, `--1` are not). */
function numberIrregular(b: Uint8Array, start: number, end: number): boolean {
  let points = 0;
  let digits = 0;
  for (let i = start; i < end; i += 1) {
    const c = b[i];
    if (c === 0x2e) points += 1;
    else if (c === 0x2b || c === 0x2d) {
      if (i !== start) return true;
    } else if (c >= 0x30 && c <= 0x39) digits += 1;
    else return true;
  }
  return points > 1 || digits === 0;
}

/** A control byte that is not white space (C0 other than NUL, HT, LF, FF, CR; and DEL): not part of PDF syntax. */
const isControl = (c: number): boolean => (c < 0x20 && c !== 0x00 && c !== 0x09 && c !== 0x0a && c !== 0x0c && c !== 0x0d) || c === 0x7f;

/** Whether the white space from `from` to `to` holds no NUL, form feed or vertical tab (read differently by some readers). */
export function plainGap(b: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i < to; i += 1) if (b[i] === 0x00 || b[i] === 0x0b || b[i] === 0x0c) return false;
  return true;
}

/** Space, tab, CR or LF: the white space every reader skips alike. */
const isPlainSpace = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** A dictionary being read: its entries so far, whether a key is written with bytes above ASCII, and the keys of numbers not written as whole numbers. */
interface OpenDict {
  /** The entries so far: the first `n` of `entries`, which is `list` while the dictionary is open and a list of exactly its entries from its close on (see closeEntries). */
  entries: [string, PdfValue][];
  n: number;
  /** The reused list of the dictionary's nesting level (see Lexer.entryLists). */
  list: [string, PdfValue][];
  wideKeys: boolean;
  reals: string[] | undefined;
}

/**
 * A dictionary's items as qpdf pairs them, in order: a key that is not a name takes its value along; a key without a
 * value before `>>` is null. (A name written in more than MAX_NAME bytes is never a key: the pair is left out.)
 */
function pairItems(items: PdfValue[], d: OpenDict): void {
  for (let i = 0; i < items.length; i += 2) {
    const k = items[i];
    if (k instanceof PdfName && !isLongName(k.name)) d.entries[d.n++] = [k.name, i + 1 < items.length ? items[i + 1] : null];
  }
}

/** Whether a key of `entries` is written twice. */
function repeatsKey(entries: [string, PdfValue][]): boolean {
  if (entries.length <= 12) {
    for (let i = 1; i < entries.length; i += 1) for (let j = 0; j < i; j += 1) if (entries[i][0] === entries[j][0]) return true;
    return false;
  }
  return new Set(entries.map((e) => e[0])).size !== entries.length;
}

/** Whether `b` from `start` to `end` is space, tab, CR and LF only. */
export function spaceOnly(b: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) if (!isPlainSpace(b[i])) return false;
  return true;
}

/** Whether `b` from `start` to `end` is a whole number in digits, with an optional sign before them. */
export function wholeNumber(b: Uint8Array, start: number, end: number): boolean {
  return digitsOnly(b, b[start] === 0x2b || b[start] === 0x2d ? start + 1 : start, end);
}

/** Whether `b` from `start` to `end` is digits only. */
export function digitsOnly(b: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) if (!isDigit(b[i])) return false;
  return end > start;
}

/**
 * The bytes of a hex string, decoded as pdf.js decodes them: other characters ignored, an odd digit padded. `step`
 * is called every SCAN_CHECK bytes (the time limit).
 */
function decodeHex(raw: Uint8Array, step: () => void): Uint8Array {
  // Two digits make a byte and a last odd one a byte of its own: at most half the written length, rounded up.
  const out = new Uint8Array((raw.length + 1) >> 1);
  const d: Decoding = { i: 0, n: 0, first: -1 };
  for (;;) {
    hexPart(raw, out, d, d.i + SCAN_CHECK);
    if (d.i >= raw.length) return hexEnd(out, d);
    step();
  }
}

/** As `decodeHex`, in steps: the same bytes, with `step` called and a step given after every DECODE_STEP bytes read. */
function* decodeHexSteps(raw: Uint8Array, step: () => void): Generator<void, Uint8Array, void> {
  const out = new Uint8Array((raw.length + 1) >> 1);
  const d: Decoding = { i: 0, n: 0, first: -1 };
  for (;;) {
    hexPart(raw, out, d, d.i + DECODE_STEP);
    if (d.i >= raw.length) return hexEnd(out, d);
    step();
    yield;
  }
}

/** Decodes the hex string `raw` from `d.i` up to `to` into `out` from `d.n` on, as `decodeHex` describes, and notes in `d` where it stopped. */
function hexPart(raw: Uint8Array, out: Uint8Array, d: Decoding, to: number): void {
  const end = Math.min(to, raw.length);
  let n = d.n;
  let first = d.first;
  for (let i = d.i; i < end; i += 1) {
    const x = hexDigit(raw[i]);
    if (x < 0) continue;
    if (first < 0) first = x;
    else {
      out[n++] = (first << 4) | x;
      first = -1;
    }
  }
  d.i = end;
  d.n = n;
  d.first = first;
}

/** The bytes of a hex string decoded to its end: a last odd digit is a byte of its own. */
function hexEnd(out: Uint8Array, d: Decoding): Uint8Array {
  if (d.first >= 0) out[d.n++] = d.first << 4;
  return out.subarray(0, d.n);
}

/** How many occurrences of the spellings of an end of stream data are looked at in one step of the search. */
export const ENDS_PER_STEP = 8192;

/**
 * The ends of stream data pdf.js accepts, added to `out` in order: every `endstream`, and `endsteam` or `endstrea`
 * before SP, HT, CR or LF. Each window of the file is searched for the three full spellings (a search for a
 * shorter common prefix is much slower on data full of it), and their occurrences are merged in file order.
 * `endstrea` before whitespace is never `endstream`, and the spellings differ in their seventh byte otherwise, so
 * no offset is added twice. Gives way after each search window, and within a window after every
 * `ENDS_PER_STEP` occurrences looked at, so that a window full of them is not one long step. `count`, when given,
 * is called for each end before it is added (it may throw to stop the search).
 */
export function* streamEnds(b: Uint8Array, out: number[], count?: () => void): Generator<void, void, void> {
  const buffer = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const whitespace = (c: number | undefined): boolean => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a;
  let seen = 0;
  for (let w = 0; w < buffer.length; w += WINDOW) {
    // Each view reaches past the window by its word's length less one, so a word across the border is found in
    // the window it starts in, and only there.
    const exact = buffer.subarray(w, Math.min(buffer.length, w + WINDOW + 8));
    const short = buffer.subarray(w, Math.min(buffer.length, w + WINDOW + 7));
    let x = exact.indexOf('endstream', 0, 'latin1');
    let y = short.indexOf('endsteam', 0, 'latin1');
    let z = short.indexOf('endstrea', 0, 'latin1');
    while (x >= 0 || y >= 0 || z >= 0) {
      const at = Math.min(x < 0 ? Infinity : x, y < 0 ? Infinity : y, z < 0 ? Infinity : z);
      // `endsteam` and `endstrea` are ends only before whitespace (so an `endstrea` that begins `endstream` is not).
      let end = true;
      if (at === x) x = exact.indexOf('endstream', x + 1, 'latin1');
      else {
        end = whitespace(b[w + at + 8]);
        if (at === y) y = short.indexOf('endsteam', y + 1, 'latin1');
        else z = short.indexOf('endstrea', z + 1, 'latin1');
      }
      if (end) {
        count?.();
        out.push(w + at);
      }
      seen += 1;
      if (seen % ENDS_PER_STEP === 0) yield;
    }
    yield;
  }
}

/** An object header: `valid` is false when its numbers are not a valid object number and generation. */
/** What Lexer.headerQuick gives when a run of whitespace and comments is too long for one step. */
export const LONG: unique symbol = Symbol('long');

export interface Header {
  num: number;
  gen: number;
  /** Where the first number starts. */
  start: number;
  /** The offset after `obj`. */
  after: number;
  valid: boolean;
}

/** How streams are read in one reading of a value. */
export interface ReadOptions {
  /** Candidate values of a /Length given by reference (the one in force first). */
  lengths?: (ref: PdfRef) => number[];
  /** Which candidate length this reading takes. */
  lengthChoice?: number;
  /**
   * `pdfjs` (default): as pdf.js; `first`: every stream ends at the first `endstream` (ignoring /Length);
   * `noNested`: a stream after a nested dictionary is not read as one (the dictionary ends, as qpdf reads it).
   */
  mode?: 'pdfjs' | 'first' | 'noNested';
}

/** One reading of a value. */
export interface ValueReading {
  value: PdfValue;
  /**
   * The canonical form of the value and the white space and comments around it, up to the next token or to
   * `stream`: -1 when outside the form, else how many comments it holds.
   */
  form: number;
  /** Where the next token starts. */
  end: number;
  /** Where the value's last token ends. */
  valueEnd: number;
  odd: boolean;
  /** qpdf's reading, when pdf.js and qpdf read the syntax differently. */
  alternate?: PdfValue;
  /** A stream appeared after a dictionary that is not the top-level value. */
  nestedStream: boolean;
  /** A stream had its /Length as a reference. */
  indirectLength: boolean;
  /** How many candidate lengths a referenced /Length had (when more than one). */
  lengthCandidates: number;
  /** How many values it parsed. */
  values: number;
  /**
   * Syntax that readers read differently, though this reading is pdf.js's: a reference qpdf does not read as
   * one (R glued to the generation, a real number), a literal string with an escape that is not defined or an
   * octal code above 377, a hex string with a character that is neither a hex digit nor white space, a key
   * that is not a name, a word that is not a value (a stray `R`, `}`, an unknown keyword), a number written
   * with more than one sign or point, or a control byte outside strings.
   */
  irregular?: boolean;
}

/** One indirect object read at an offset. */
export interface ParsedObject {
  num: number;
  gen: number;
  value: PdfValue;
  /** The offset after the object (after `endobj` when it is there). */
  end: number;
  /** Whether `endobj` followed. */
  endobj: boolean;
  /** Whether pdf.js would give up on this object (see the top of this file). */
  odd: boolean;
  /** The value as qpdf reads it, when that may differ from pdf.js's reading. */
  alternate?: PdfValue;
  nestedStream: boolean;
  indirectLength: boolean;
  lengthCandidates: number;
  values: number;
  /** Where the header's `obj` keyword is. */
  objAt: number;
  /** Syntax that readers read differently (see ValueReading). */
  irregular?: boolean;
  /** Whether the object after its header is in the canonical form (see canonical.ts). */
  plain: boolean;
}

// Tokens.
const EOF = 0;
const NUM = 1;
const NAME = 2;
const STR = 3;
const HEX = 4;
const CMD = 5;
const LIT = 6;
type Token = (
  | { k: typeof EOF; start: number; end: number }
  | { k: typeof NUM; v: number; start: number; end: number }
  | { k: typeof NAME; v: string; start: number; end: number }
  | { k: typeof STR | typeof HEX; a: number; b: number; start: number; end: number }
  | { k: typeof CMD; v: string; start: number; end: number }
  | { k: typeof LIT; v: boolean | null; start: number; end: number }
) & {
  /** pdf.js would give up on the object at this token; marked when the token is used. */
  odd?: boolean;
  /** Written in a way readers read differently (see ValueReading); marked when the token is used. */
  irregular?: boolean;
  /** For a name: it holds a byte above ASCII. */
  wide?: boolean;
  /**
   * The canonical form (see canonical.ts) of the token and the white space and comments before it, when not 0:
   * FORM_GAP for white space or a comment outside the form, the comments before it (up to 3) times FORM_COMMENT,
   * and FORM_TOKEN for a token outside the form.
   */
  form?: number;
};

const FORM_GAP = 1;
const FORM_COMMENT = 2;
const FORM_COMMENTS = 6;
const FORM_TOKEN = 8;

const isCmd = (t: Token, v: string): boolean => t.k === CMD && t.v === v;

/**
 * With how each encoding writes U+FFFD (as Latin-1 characters): a decoded U+FFFD without it marks invalid bytes.
 * (`later` decodes a part of bytes after the first: a byte order mark at its start is kept, as one decode of the whole
 * keeps it there.)
 */
const DECODERS = ([['utf-8', '\xef\xbf\xbd'], ['gbk', '\x84\x31\xa4\x37']] as const).map(([label, replacement]) => ({
  label,
  lenient: new TextDecoder(label),
  later: new TextDecoder(label, { ignoreBOM: true }),
  strict: new TextDecoder(label, { fatal: true }),
  replacement,
}));

type Decoder = (typeof DECODERS)[number];

/** `bytes` decoded with `d`, or null when they are not valid in its encoding (an exception only in the rare case of a U+FFFD written in them). */
function decodeOrNull(d: Decoder, bytes: Uint8Array): string | null {
  const text = d.lenient.decode(bytes);
  if (!text.includes('\uFFFD')) return text;
  try {
    return d.strict.decode(bytes);
  } catch {
    return null;
  }
}

/** Whether two keys are one: written twice, or two that pypdf decodes to one text. */
function pypdfRepeats(entries: [string, PdfValue][]): boolean {
  const seen = new Set<string>();
  const wide: string[] = [];
  for (const [k] of entries) {
    if (seen.has(k)) return true;
    seen.add(k);
    if (WIDE.test(k)) wide.push(k);
  }
  // A key pypdf reads as its own bytes (in ASCII, or neither UTF-8 nor GBK) is its own text, different from every
  // other key's bytes: only the keys it decodes otherwise can meet another text.
  const decoded = new Map<string, string>();
  pypdfNames(wide).forEach((text, k) => {
    if (text !== wide[k]) decoded.set(wide[k], text);
  });
  const texts = new Set<string>();
  for (const text of decoded.values()) {
    if (texts.has(text) || (seen.has(text) && !decoded.has(text))) return true;
    texts.add(text);
  }
  return false;
}

const WIDE = /[\x80-\xff]/;

/**
 * Names (their bytes as Latin-1 characters) as pypdf decodes them: UTF-8, else GBK, else Latin-1. Names above ASCII
 * are decoded together, one call per encoding, joined by an ASCII byte none of them holds (an ASCII byte ends any
 * byte sequence in both encodings); only when every ASCII byte occurs in them is each name decoded on its own.
 */
export function pypdfNames(names: string[]): string[] {
  const out = [...names];
  let pending = names.map((_, i) => i);
  let free = 0x0a;
  while (free < 128 && pending.some((i) => names[i].includes(String.fromCharCode(free)))) free = free === 0x0a ? 0 : free + 1 === 0x0a ? 0x0b : free + 1;
  if (free >= 128) free = -1;
  if (free < 0) {
    for (const i of pending) out[i] = nameText(names[i]);
    return out;
  }
  const separator = String.fromCharCode(free);
  for (const d of DECODERS) {
    if (pending.length === 0) break;
    const texts = d.lenient.decode(Buffer.from(pending.map((i) => names[i]).join(separator), 'latin1')).split(separator);
    const left: number[] = [];
    pending.forEach((i, k) => {
      const t = joinedText(d, names[i], texts[k]);
      if (t === null) left.push(i);
      else out[i] = t;
    });
    pending = left;
  }
  return out;
}

/** A name decoded on its own as pypdf decodes it (see pypdfNames). */
function nameText(name: string): string {
  const one = (d: Decoder): string | null => {
    const t = d.lenient.decode(Buffer.from(name, 'latin1'));
    return !t.includes('\uFFFD') ? t : name.includes(d.replacement) ? decodeOrNull(d, Buffer.from(name, 'latin1')) : null;
  };
  return one(DECODERS[0]) ?? one(DECODERS[1]) ?? name;
}

/** Name `name` decoded with `d`, from `text`, its part of the joined decode; null when it is not valid in `d`'s encoding. */
const joinedText = (d: Decoder, name: string, text: string): string | null =>
  !text.includes('\uFFFD') ? text : name.includes(d.replacement) ? decodeOrNull(d, Buffer.from(name, 'latin1')) : null;

/**
 * Bytes of keys above ASCII looked at, written or decoded between two steps of the check for keys pypdf decodes to
 * one text, in a dictionary read in steps (see pypdfRepeatsSteps); each key counts KEY_COST bytes more, for the work
 * done once per key.
 */
const KEY_STEP = 1 << 20;
const KEY_COST = 64;

/** The work done since the last step of that check: how much is left before the next. */
interface Pace {
  left: number;
}

/** Counts `n` bytes of work in `pace`: true when a step is due (and the count starts again). */
function due(pace: Pace, n: number): boolean {
  pace.left -= n;
  if (pace.left > 0) return false;
  pace.left = KEY_STEP;
  return true;
}

/** As pypdfRepeats, in steps: `step` is called and a step given after every KEY_STEP bytes of keys (see KEY_STEP). */
export function* pypdfRepeatsSteps(entries: [string, PdfValue][], step: () => void): Generator<void, boolean, void> {
  const pace: Pace = { left: KEY_STEP };
  const seen = new Set<string>();
  const wide: string[] = [];
  for (const [k] of entries) {
    if (seen.has(k)) return true;
    seen.add(k);
    if (WIDE.test(k)) wide.push(k);
    if (due(pace, k.length + KEY_COST)) {
      step();
      yield;
    }
  }
  const decoded = new Map<string, string>();
  const named = yield* pypdfNamesSteps(wide, step, pace);
  for (let k = 0; k < wide.length; k += 1) {
    if (named[k] !== wide[k]) decoded.set(wide[k], named[k]);
    if (due(pace, wide[k].length + KEY_COST)) {
      step();
      yield;
    }
  }
  const texts = new Set<string>();
  for (const text of decoded.values()) {
    if (texts.has(text) || (seen.has(text) && !decoded.has(text))) return true;
    texts.add(text);
    if (due(pace, text.length + KEY_COST)) {
      step();
      yield;
    }
  }
  return false;
}

/**
 * As pypdfNames, in steps (see pypdfRepeatsSteps). The ASCII bytes the names hold are found in one pass; the joined
 * decode is made in parts (see joinedSteps).
 */
export function* pypdfNamesSteps(names: string[], step: () => void, pace: Pace = { left: KEY_STEP }): Generator<void, string[], void> {
  const out = [...names];
  let pending = names.map((_, i) => i);
  const held = new Uint8Array(128);
  for (const name of names) {
    for (let i = 0; i < name.length; i += 1) {
      const c = name.charCodeAt(i);
      if (c < 128) held[c] = 1;
    }
    if (due(pace, name.length + KEY_COST)) {
      step();
      yield;
    }
  }
  // The ASCII byte pypdfNames joins by: the first none of the names holds, in the order it tries them.
  let free = 0x0a;
  while (free < 128 && held[free] === 1) free = free === 0x0a ? 0 : free + 1 === 0x0a ? 0x0b : free + 1;
  if (free >= 128) {
    for (const i of pending) {
      out[i] = nameText(names[i]);
      if (due(pace, names[i].length + KEY_COST)) {
        step();
        yield;
      }
    }
    return out;
  }
  for (const d of DECODERS) {
    if (pending.length === 0) break;
    const texts = yield* joinedSteps(d, pending.map((i) => names[i]), free, step, pace);
    const left: number[] = [];
    for (let k = 0; k < pending.length; k += 1) {
      const i = pending[k];
      const t = joinedText(d, names[i], texts[k]);
      if (t === null) left.push(i);
      else out[i] = t;
      if (due(pace, names[i].length + texts[k].length + KEY_COST)) {
        step();
        yield;
      }
    }
    pending = left;
  }
  return out;
}

/**
 * `names` (their bytes as Latin-1 characters) joined by the ASCII byte `free`, decoded with `d` and split at `free`
 * again, as pypdfNames does it at once; in steps. The joined bytes are decoded in parts of about KEY_STEP bytes, each
 * ending where the decoder holds no byte of a sequence (UTF-8: after an ASCII byte; GBK: see gbkHeld), so that the
 * parts decode to the text the whole decodes to.
 */
function* joinedSteps(d: Decoder, names: string[], free: number, step: () => void, pace: Pace): Generator<void, string[], void> {
  const separator = String.fromCharCode(free);
  let size = names.length - 1;
  for (const name of names) size += name.length;
  if (size <= KEY_STEP) return d.lenient.decode(Buffer.from(names.join(separator), 'latin1')).split(separator);
  const bytes = Buffer.allocUnsafe(size);
  for (let k = 0, at = 0; k < names.length; k += 1) {
    if (k > 0) bytes[at++] = free;
    at += bytes.write(names[k], at, 'latin1');
    if (due(pace, names[k].length + KEY_COST)) {
      step();
      yield;
    }
  }
  const texts: string[] = [];
  // The text after the last `free` decoded so far: the start of the next name's text.
  let open = '';
  for (let from = 0; from < size; ) {
    let to = Math.min(size, from + KEY_STEP);
    if (d.label === 'gbk') {
      for (let held = gbkHeld(bytes, from, to, 0); held !== 0 && to < size; to += 1) held = gbkHeld(bytes, to, to + 1, held);
    } else {
      while (to < size && bytes[to - 1] >= 0x80) to += 1;
    }
    const parts = (from === 0 ? d.lenient : d.later).decode(bytes.subarray(from, to)).split(separator);
    if (parts.length === 1) open += parts[0];
    else {
      texts.push(open + parts[0]);
      for (let k = 1; k < parts.length - 1; k += 1) texts.push(parts[k]);
      open = parts[parts.length - 1];
    }
    if (due(pace, to - from)) {
      step();
      yield;
    }
    from = to;
  }
  texts.push(open);
  return texts;
}

/**
 * How many bytes of a byte sequence the GBK decoder (the gb18030 decoder of the Encoding Standard, which TextDecoder
 * runs for GBK) holds after `b` from `from` to `to`, having held `held` before: 0, none (the bytes after then decode
 * on their own as they would after these); 1, a first byte; 2, and a digit; 3, and a further first byte. Whether a
 * sequence is valid does not matter: after an invalid one the decoder holds no byte either.
 */
function gbkHeld(b: Uint8Array, from: number, to: number, held: number): number {
  for (let i = from; i < to; i += 1) {
    const c = b[i];
    held = held === 1 ? (c >= 0x30 && c <= 0x39 ? 2 : 0) : held === 3 ? 0 : c >= 0x81 && c <= 0xfe ? held + 1 : 0;
  }
  return held;
}

/** `a` with the members at `reals` noted as numbers written as reals (see `markReal`): on the array the reader keeps, not on a reused list. */
function withArrayReals(a: PdfValue[], reals: number[] | undefined): PdfValue[] {
  if (reals) for (const i of reals) markReal(a, i);
  return a;
}

/** The most items a reused list of the lexer keeps room for between two values (see Lexer.lists). */
const KEPT_LIST = 4096;

/** A parser over one buffer: the file, or the decompressed data of an object stream. */
export class Lexer {
  /** Whether a reference with a generation other than 0 was read (the description compares generations only then). */
  generations = false;
  /**
   * The object numbers of every reference read (the stamp numbers its objects around them). Each reference is a value
   * counted against maxValues, so the set is bounded by that limit and filled within its time checks.
   */
  readonly references = new Set<number>();
  private bytes: Uint8Array;
  private readonly work: Work;
  private pos = 0;
  /** The canonical form of the value being read: whether it is still being followed, broken, and its comments. */
  private formOpen = false;
  private formBad = false;
  private formComments = 0;
  private buf1!: Token;
  private buf2!: Token;
  private depth = 0;
  /**
   * One reused list per nesting level for the items of an array read in steps, and one for the entries of an open
   * dictionary: a value is read into its level's list and copied at its close into a list of exactly its items, so
   * that no array the reader keeps has room to spare. A list is taken from its level while in use (another value at
   * that level, meanwhile, gets a new one). A list that grew past KEPT_LIST items is not kept, so that what the
   * lexer holds between values stays small. (An array read at once is grown on its own and copied the same way.)
   */
  private readonly lists: (PdfValue[] | undefined)[] = [];
  private readonly entryLists: ([string, PdfValue][] | undefined)[] = [];
  /** The token of the number getObj returned last (see numberIsReal). */
  private numberToken: Token | undefined;
  /** The list of the array read at once whose member getObj is reading, set just before each member (see array). */
  private atOnce: PdfValue[] | undefined;
  private objectValues = 0;
  private odd = false;
  /** Whether the value holds syntax pdf.js and qpdf read differently, so that it is read the qpdf way too. */
  private ambiguous = false;
  /** Read the way qpdf reads: VT is whitespace, dictionary items pair up in order. */
  private qpdf = false;
  /** How streams are read in this reading (see ReadOptions). */
  private options: ReadOptions = {};
  private nestedStream = false;
  private irregular = false;
  private indirectLength = false;
  private lengthCandidates = 0;
  /** Where the last token used ends. */
  private consumedEnd = 0;
  private cls: Uint8Array = CLASS;
  private endstreams: number[] | undefined;
  /** Where the string opened by the parenthesis at each offset closes, plus one (0: not known). */
  private closes: Int32Array | undefined;
  /** The last hex string scanned: no `>` lies between its start and its end; `bad`, its last character that is neither a hex digit nor white space (-1: none). */
  private lastHex = { start: -1, end: -1, bad: -1 };
  /**
   * Where the string scans found an escape readers read differently, in order: of the escapes between two
   * parentheses (escaped ones included), only the first. A string starts at a `(` (a read inside another string
   * may start at an escaped one) and ends at a `)`, so it holds all of them or none. At most one entry per
   * parenthesis, however many escapes the data holds.
   */
  private escapes: number[] = [];
  /** How far string scans have noted escapes: each escape is noted once, in order, so the list stays sorted. */
  private escapesTo = 0;
  /**
   * Where the last headerQuick that gave LONG stopped: the offset it was asked about, which skip stopped (0 before
   * the object number, 1 before the generation, 2 before `obj`), where, and the numbers read before it. headerSteps
   * at the same offset goes on from there, so that no run is skipped twice. One entry, a pure function of the
   * buffer and the offset: cleared when the buffer changes.
   */
  private stopped: { offset: number; skip: 0 | 1 | 2; at: number; start: number; num: number; gen: number } | undefined;
  /**
   * Whether the value is read in steps. The token read then stops in a keyword that runs past SCAN_CHECK bytes (see
   * stopWord), and the reading in steps reads the rest of it with a yield between two stretches (wordSteps).
   */
  private quick = false;
  /**
   * The keyword the token read stopped in, while its extent is still being found: its token (`end`, and this
   * lexer's `pos`, are where the read stopped), and whether the lookahead's second token is owed, read once the
   * keyword ends (see owe). Undefined otherwise: then every token read is whole.
   */
  private word: { t: Token; owed: boolean } | undefined;

  constructor(bytes: Uint8Array, work: Work) {
    this.bytes = bytes;
    this.work = work;
  }

  /** Points this lexer at another buffer (the data of the next object stream). */
  reset(bytes: Uint8Array): void {
    this.bytes = bytes;
    this.endstreams = undefined;
    this.closes = undefined;
    this.lastHex = { start: -1, end: -1, bad: -1 };
    this.escapes = [];
    this.escapesTo = 0;
    this.stopped = undefined;
    this.word = undefined;
  }

  // ---- tokens (pdf.js Lexer.getObj) ----

  private token(): Token {
    const odd = { flag: false, space: false, form: 0 };
    const t = this.readToken(odd);
    if (odd.flag) t.odd = true;
    if (odd.space) t.irregular = true;
    let form = odd.form;
    // A number glued to the next (`1.2.3` is 1.2 then .3 for pdf.js, one bad token for qpdf).
    // (Or to a word: `65535null` is one bad token for qpdf.)
    if (t.k === NUM) {
      // A number in its plain form is never irregular in itself.
      const plain = t.end - t.start <= MAX_NUMBER && plainNumber(this.bytes, t.start, t.end);
      if (!plain) form |= FORM_TOKEN;
      // (A number written in more than MAX_NUMBER_WRITTEN bytes is irregular already: not walked again.)
      if (t.irregular || (!plain && numberIrregular(this.bytes, t.start, t.end)) || isNumberStart(this.bytes[t.end]) || (t.end < this.bytes.length && this.cls[this.bytes[t.end]] === 0)) t.irregular = true;
    } else if (t.k === CMD) {
      if (this.hasControl(t.start, t.end)) t.irregular = true;
      // Delimiters that begin no value: outside the form.
      if (t.v === '{' || t.v === '}' || t.v === ')' || t.v === '>') form |= FORM_TOKEN;
    }
    if (form !== 0) t.form = form;
    return t;
  }

  private hasControl(start: number, end: number): boolean {
    for (let i = start; i < end; i += 1) if (isControl(this.bytes[i])) return true;
    return false;
  }

  private readToken(odd: { flag: boolean; space: boolean; form: number }): Token {
    const b = this.bytes;
    const CLASS = this.cls;
    let i = this.pos;
    // whitespace and comments (NUL and FF are white space by the format, but not for every reader); their
    // canonical form is noted on the way: space, LF and CR in runs of at most MAX_SPACE, short comments
    let form = 0;
    for (;;) {
      // (A run longer than MAX_SPACE, or any other white space byte in it, is outside the form.)
      const run = i;
      while (i < b.length && CLASS[b[i]] === 1) {
        const c = b[i];
        if (c !== 0x20 && c !== 0x0a && c !== 0x0d) {
          form |= FORM_GAP;
          if (c === 0x00 || c === 0x0c) odd.space = true;
        }
        i += 1;
      }
      if (i - run > MAX_SPACE) form |= FORM_GAP;
      if (b[i] !== 0x25) break;
      const end = commentEnd(b, i);
      if (end - i >= SCAN_CHECK) this.work.checkpoint();
      if (end - i > MAX_COMMENT) form |= FORM_GAP;
      if ((form & FORM_COMMENTS) !== FORM_COMMENTS) form += FORM_COMMENT;
      i = end;
    }
    odd.form = form;
    const start = i;
    if (i >= b.length) {
      this.pos = i;
      return { k: EOF, start, end: i };
    }
    const ch = b[i];
    if ((ch >= 0x30 && ch <= 0x39) || ch === 0x2b || ch === 0x2d || ch === 0x2e) {
      const n = cappedNumber(b, i);
      // (Read to one byte past the cap: further than the cap from its start, the token is too long.)
      if (n.end - i > MAX_NUMBER_WRITTEN) return this.longNumber(start, odd);
      this.pos = n.end;
      if (Number.isNaN(n.value)) {
        // pdf.js gives up here; read 0 and go on.
        odd.flag = true;
        return { k: NUM, v: 0, start, end: n.end };
      }
      return { k: NUM, v: n.value, start, end: n.end };
    }
    switch (ch) {
      case 0x28:
        return this.string(i);
      case 0x2f:
        return this.name(i);
      case 0x5b:
        this.pos = i + 1;
        return { k: CMD, v: '[', start, end: i + 1 };
      case 0x5d:
        this.pos = i + 1;
        return { k: CMD, v: ']', start, end: i + 1 };
      case 0x3c:
        if (b[i + 1] === 0x3c) {
          this.pos = i + 2;
          return { k: CMD, v: '<<', start, end: i + 2 };
        }
        return this.hex(i);
      case 0x3e:
        if (b[i + 1] === 0x3e) {
          this.pos = i + 2;
          return { k: CMD, v: '>>', start, end: i + 2 };
        }
        this.pos = i + 1;
        return { k: CMD, v: '>', start, end: i + 1 };
      case 0x7b:
        this.pos = i + 1;
        return { k: CMD, v: '{', start, end: i + 1 };
      case 0x7d:
        this.pos = i + 1;
        return { k: CMD, v: '}', start, end: i + 1 };
      case 0x29:
        // pdf.js: "Illegal character"; the object fails there. A keyword of its own here, marked odd.
        odd.flag = true;
        this.pos = i + 1;
        return { k: CMD, v: ')', start, end: i + 1 };
    }
    // A keyword. A control or high byte followed by a printable one is a keyword of its own.
    if ((ch < 0x20 || ch > 0x7f) && b[i + 1] >= 0x20 && b[i + 1] <= 0x7f) {
      if (ch === 0x0b) this.ambiguous = true;
      this.pos = i + 1;
      return { k: CMD, v: String.fromCharCode(ch), start, end: i + 1 };
    }
    // Its extent, with the time limit checked every SCAN_CHECK bytes, as for a long name or number. Read in steps, the
    // read stops after the first SCAN_CHECK bytes instead (see stopWord).
    let j = i + 1;
    for (;;) {
      const stop = Math.min(b.length, j + SCAN_CHECK);
      while (j < stop && CLASS[b[j]] === 0) j += 1;
      if (j < stop || j >= b.length) break;
      if (this.quick) return this.stopWord(i, j, odd);
      this.work.checkpoint();
    }
    if (!this.qpdf && b.subarray(i, j).includes(0x0b)) this.ambiguous = true;
    if (j - i > MAX_KEYWORD) odd.flag = true;
    this.pos = j;
    const word = latin1(b.subarray(i, Math.min(j, i + MAX_KEYWORD + 1)));
    if (word === 'true') return { k: LIT, v: true, start, end: j };
    if (word === 'false') return { k: LIT, v: false, start, end: j };
    if (word === 'null') return { k: LIT, v: null, start, end: j };
    return { k: CMD, v: word, start, end: j };
  }

  // ---- a long keyword, read in steps ----
  // Read in steps, the token read stops in a keyword once its first SCAN_CHECK bytes are read, and notes it in `word`:
  // its token holds what is known already (its first MAX_KEYWORD + 1 bytes, odd, and what the bytes read so far make
  // it: irregular, ambiguous), with `end` and `pos` where it stopped. Nothing reads past it until it ends: the readings
  // in steps test `word` after every part they read at once (each value among them), and wordSteps reads the rest in
  // stretches of SCAN_CHECK bytes, a checkpoint and a yield before each, as the read at once checks the time between
  // them. The token and the reading's flags are then what the read at once gives.

  /** Notes the keyword from `i` whose first stretch ended at `j`, unended, and gives its token so far. */
  private stopWord(i: number, j: number, odd: { flag: boolean }): Token {
    const b = this.bytes;
    if (!this.qpdf && b.subarray(i, j).includes(0x0b)) this.ambiguous = true;
    // Longer than MAX_KEYWORD.
    odd.flag = true;
    this.pos = j;
    const t: Token = { k: CMD, v: latin1(b.subarray(i, i + MAX_KEYWORD + 1)), start: i, end: j };
    this.word = { t, owed: false };
    return t;
  }

  /**
   * One more stretch of the keyword in `word`: the bytes read are checked as the read at once checks the whole
   * keyword (a vertical tab, a control byte). At its end, `word` is cleared and the owed token, if any, is read.
   */
  private wordStretch(w: { t: Token; owed: boolean }): void {
    const b = this.bytes;
    const CLASS = this.cls;
    const from = w.t.end;
    const stop = Math.min(b.length, from + SCAN_CHECK);
    let j = from;
    while (j < stop && CLASS[b[j]] === 0) j += 1;
    if (!this.qpdf && b.subarray(from, j).includes(0x0b)) this.ambiguous = true;
    if (this.hasControl(from, j)) w.t.irregular = true;
    w.t.end = j;
    this.pos = j;
    if (j < stop || j >= b.length) {
      this.word = undefined;
      // (The owed token may be a long keyword too: then it is noted in turn.)
      if (w.owed) this.buf2 = this.token();
    }
  }

  /** The rest of the keyword in `word` (and of any the owed token starts), in steps; `paced` counts again from its end. */
  private *wordSteps(): Generator<void, void, void> {
    for (let w = this.word; w !== undefined; w = this.word) {
      this.work.checkpoint();
      yield;
      this.wordStretch(w);
    }
    this.paceValues = this.objectValues;
    this.paceAt = performance.now();
    this.pacePos = this.pos;
  }

  /**
   * As shift, for the last token a reference uses up (its `R`), when the token now after it is a keyword the read
   * stopped in: the token after that one is owed, read once the keyword ends (wordStretch).
   */
  private owe(w: { t: Token; owed: boolean }): void {
    if (this.buf1.form !== undefined) this.addForm(this.buf1.form, false);
    if (this.buf1.odd) this.odd = true;
    if (this.buf1.irregular) this.irregular = true;
    this.consumedEnd = this.buf1.end;
    this.buf1 = this.buf2;
    w.owed = true;
  }

  /**
   * A number written in more than MAX_NUMBER_WRITTEN bytes, from `at`: outside the accepted form. Its extent is found
   * (the time limit checked every SCAN_CHECK bytes), its value is not computed (NaN: never part of a reference),
   * and it is odd and irregular, as a keyword longer than MAX_KEYWORD is. (A method of its own, so that the token
   * read stays small.)
   */
  private longNumber(at: number, odd: { flag: boolean }): Token {
    const end = numberEnd(this.bytes, at, () => this.work.checkpoint());
    this.pos = end;
    odd.flag = true;
    return { k: NUM, v: Number.NaN, start: at, end, irregular: true };
  }

  /**
   * A name, `#xx` escapes decoded as pdf.js decodes them (Lexer.getName). A short name, the usual kind, is built
   * a character at a time as it is read: at most SHORT_NAME bytes as written (and so at most SHORT_NAME + 2
   * characters), which is cheaper for a few bytes than a slice. A name that runs past SHORT_NAME bytes is read
   * again by longerName, with the same rules.
   */
  private name(at: number): Token {
    const b = this.bytes;
    const CLASS = this.cls;
    const special = (c: number | undefined): boolean => c === undefined || CLASS[c] !== 0;
    let i = at + 1;
    let out = '';
    // A `#` not followed by two hex digits, or one that decodes to NUL: readers read the name differently.
    let irregular = false;
    // A byte above ASCII, written directly or by #xx: pypdf decodes name bytes as UTF-8, else GBK, else Latin-1, so
    // that two keys other readers tell apart can be one for it (see dict).
    let wide = false;
    while (i < b.length && !special(b[i])) {
      if (i - at > SHORT_NAME) return this.longerName(at);
      const c = b[i];
      i += 1;
      if (c > 0x7e) wide = true;
      // A control byte in a name (other than white space, which ends it): readers read it differently.
      if (isControl(c)) irregular = true;
      if (c !== 0x23) {
        out += String.fromCharCode(c);
        continue;
      }
      const c1 = b[i];
      if (special(c1)) {
        out += '#';
        irregular = true;
        break;
      }
      const x = hexDigit(c1);
      if (x < 0) {
        out += '#' + String.fromCharCode(c1);
        irregular = true;
        i += 1;
        continue;
      }
      const c2 = b[i + 1];
      const x2 = hexDigit(c2);
      if (x2 < 0) {
        out += '#' + String.fromCharCode(c1);
        irregular = true;
        i += 1;
        if (special(c2)) break;
        out += String.fromCharCode(c2);
        i += 1;
        continue;
      }
      if (x === 0 && x2 === 0) irregular = true;
      const v = (x << 4) | x2;
      if (v > 0x7e) wide = true;
      out += String.fromCharCode(v);
      i += 2;
    }
    // A name of more than 127 bytes once decoded: pdf.js warns as it reads it.
    if (out.length > 127) irregular = true;
    if (!this.qpdf && out.includes('\x0b')) this.ambiguous = true;
    this.pos = i;
    return { k: NAME, v: out, start: at, end: i, ...(irregular ? { irregular } : {}), ...(wide ? { wide } : {}) };
  }

  /**
   * A name written in more than SHORT_NAME bytes, read again from `at` (its `/`). Its extent is found first: it ends
   * at white space, a delimiter or the end of data, whatever its escapes. A name written in at most MAX_NAME bytes
   * is decoded from that slice, with the same rules as `name`; a longer one is outside the accepted form (see
   * MAX_NAME).
   */
  private longerName(at: number): Token {
    const b = this.bytes;
    const CLASS = this.cls;
    const special = (c: number | undefined): boolean => c === undefined || CLASS[c] !== 0;
    // The written form, up to one byte past MAX_NAME: whether it holds an escape, a byte above ASCII (pypdf
    // decodes name bytes as UTF-8, else GBK, else Latin-1, so that two keys other readers tell apart can be one
    // for it: see dict), or a control byte other than white space (which ends it): readers read that differently.
    const from = at + 1;
    const cap = Math.min(b.length, from + MAX_NAME + 1);
    let end = from;
    let hash = false;
    let wide = false;
    let irregular = false;
    for (; end < cap && CLASS[b[end]] === 0; end += 1) {
      const c = b[end];
      if (c === 0x23) hash = true;
      if (c > 0x7e) wide = true;
      if (isControl(c)) irregular = true;
    }
    if (end - from > MAX_NAME) return this.longName(at, end);
    let out: string;
    if (!hash) {
      out = latin1(b.subarray(from, end));
    } else {
      // Decoded into bytes (never more than written), then made one string. A `#` not followed by two hex digits,
      // or one that decodes to NUL: readers read the name differently. A byte above ASCII counts as written
      // directly or by #xx (not the bytes after a `#` that begins no escape, as pdf.js reads them).
      const buf = new Uint8Array(end - from);
      let n = 0;
      let i = from;
      wide = false;
      while (i < end) {
        const c = b[i];
        i += 1;
        if (c > 0x7e) wide = true;
        if (c !== 0x23) {
          buf[n++] = c;
          continue;
        }
        const c1 = b[i];
        if (special(c1)) {
          buf[n++] = 0x23;
          irregular = true;
          break;
        }
        const x = hexDigit(c1);
        if (x < 0) {
          buf[n++] = 0x23;
          buf[n++] = c1;
          irregular = true;
          i += 1;
          continue;
        }
        const c2 = b[i + 1];
        const x2 = hexDigit(c2);
        if (x2 < 0) {
          buf[n++] = 0x23;
          buf[n++] = c1;
          irregular = true;
          i += 1;
          if (special(c2)) break;
          buf[n++] = c2;
          i += 1;
          continue;
        }
        if (x === 0 && x2 === 0) irregular = true;
        const v = (x << 4) | x2;
        if (v > 0x7e) wide = true;
        buf[n++] = v;
        i += 2;
      }
      out = latin1(buf.subarray(0, n));
    }
    // A name of more than 127 bytes once decoded: pdf.js warns as it reads it.
    if (out.length > 127) irregular = true;
    if (!this.qpdf && out.includes('\x0b')) this.ambiguous = true;
    this.pos = end;
    return { k: NAME, v: out, start: at, end, ...(irregular ? { irregular } : {}), ...(wide ? { wide } : {}) };
  }

  /**
   * A name written in more than MAX_NAME bytes, from `at` (its `/`); `from` is where the scan of its first
   * MAX_NAME + 1 bytes stopped. Its extent is found (the time limit checked every SCAN_CHECK bytes) and its value
   * is not built: the token holds its first MAX_NAME + 1 bytes as written, so it equals no name of the accepted
   * form, and it is odd and irregular, as a keyword longer than MAX_KEYWORD is: the object holding it counts as
   * unresolved. A dictionary leaves such a key out (see isLongName), so that two long names that begin alike are
   * never taken as one key.
   */
  private longName(at: number, from: number): Token {
    const b = this.bytes;
    const CLASS = this.cls;
    let end = from;
    let checked = end;
    while (end < b.length && CLASS[b[end]] === 0) {
      end += 1;
      if (end - checked >= SCAN_CHECK) {
        this.work.checkpoint();
        checked = end;
      }
    }
    // A vertical tab in it: qpdf ends the name there (as it reads it, the name may be one or more shorter ones).
    if (!this.qpdf && b.subarray(at + 1, end).includes(0x0b)) this.ambiguous = true;
    this.pos = end;
    return { k: NAME, v: latin1(b.subarray(at + 1, at + 2 + MAX_NAME)), start: at, end, odd: true, irregular: true };
  }

  /**
   * A literal string: balanced parentheses, backslash escapes; it may end at the end of data. While it
   * scans, it notes where every inner parenthesis closes, so that a string that starts at one of them later
   * (an object header inside this string, read by the header scan) ends without a second scan.
   */
  private string(at: number): Token {
    const b = this.bytes;
    // closes[at]: the closing parenthesis plus one, or the length of the data plus one when it never closes.
    let end = this.closes && this.closes[at] > 0 ? this.closes[at] - 1 : -1;
    if (end < 0) {
      // The parentheses still open: at most one entry per `(` of the data (the nested-parentheses case in
      // SECURITY.md).
      const open: number[] = [];
      // The last parenthesis seen, escaped or not: an escape is noted only when none was noted since (see escapes).
      let paren = at;
      let checked = at;
      for (let i = at; i < b.length; i += 1) {
        const c = b[i];
        if (c === 0x5c) {
          if (i >= this.escapesTo && !(this.escapes.length > 0 && this.escapes[this.escapes.length - 1] > paren) && escapeIrregular(b, i)) this.escapes.push(i);
          if (b[i + 1] === 0x28 || b[i + 1] === 0x29) paren = i + 1;
          i += 1;
        } else if (c === 0x28) {
          open.push(i);
          paren = i;
        } else if (c === 0x29) {
          paren = i;
          const o = open.pop()!;
          if (open.length === 0) {
            end = i;
            break;
          }
          this.closes ??= new Int32Array(b.length + 1);
          this.closes[o] = i + 1;
        }
        if (i - checked >= SCAN_CHECK) {
          this.work.checkpoint();
          checked = i;
        }
      }
      if (end < 0) {
        // Never closed: neither does any string that starts at a parenthesis still open here.
        this.closes ??= new Int32Array(b.length + 1);
        for (const o of open) this.closes[o] = b.length + 1;
        end = b.length;
      } else {
        // The string itself, for the next read that starts here (a lookahead, then the read of the value).
        this.closes ??= new Int32Array(b.length + 1);
        this.closes[at] = end + 1;
      }
      this.escapesTo = Math.max(this.escapesTo, end);
    }
    // An escape readers read differently, inside: every scan that covered these bytes noted it. (A string that
    // starts at an inner parenthesis was scanned as part of the outer one, with the same escapes.)
    const k = lowerBound(this.escapes, at);
    const irregular = k < this.escapes.length && this.escapes[k] < Math.min(end, b.length);
    if (end >= b.length) {
      // Unterminated: pdf.js keeps what there is, to the end of data.
      this.pos = b.length;
      return { k: STR, a: at + 1, b: b.length, start: at, end: b.length, ...(irregular ? { irregular } : {}) };
    }
    this.pos = end + 1;
    return { k: STR, a: at + 1, b: end, start: at, end: end + 1, ...(irregular ? { irregular } : {}) };
  }

  /** A hex string, up to `>` or the end of data. */
  private hex(at: number): Token {
    const b = this.bytes;
    // No `>` lies inside the last hex string, so one that starts within it ends where it ended.
    const inner = at > this.lastHex.start && at < this.lastHex.end;
    let end = inner ? this.lastHex.end : b.indexOf(0x3e, at + 1);
    if (end < 0) end = b.length;
    if (end - at >= SCAN_CHECK) this.work.checkpoint();
    if (!inner) {
      let bad = -1;
      for (let i = end - 1; i > at; i -= 1) {
        if (hexDigit(b[i]) < 0 && !isPlainSpace(b[i])) {
          bad = i;
          break;
        }
      }
      this.lastHex = { start: at, end, bad };
    }
    this.pos = Math.min(b.length, end + 1);
    // A character that is neither a hex digit nor space, tab, CR or LF: pdf.js skips it, qpdf and pypdf refuse it.
    const irregular = this.lastHex.bad > at;
    return { k: HEX, a: at + 1, b: end, start: at, end: this.pos, ...(irregular ? { irregular } : {}) };
  }

  // ---- values (pdf.js Parser.getObj) ----

  /** Adds a token's form (or, with `gapOnly`, that of the white space and comments before it) to the value's. */
  private addForm(form: number | undefined, gapOnly: boolean): void {
    if (form === undefined || !this.formOpen) return;
    if (form & FORM_GAP || (!gapOnly && form & FORM_TOKEN)) this.formBad = true;
    this.formComments += (form & FORM_COMMENTS) >> 1;
  }

  /** Uses up `buf1`. */
  private shift(): void {
    if (this.buf1.form !== undefined) this.addForm(this.buf1.form, false);
    if (this.buf1.odd) this.odd = true;
    if (this.buf1.irregular) this.irregular = true;
    this.consumedEnd = this.buf1.end;
    this.buf1 = this.buf2;
    this.buf2 = this.token();
  }

  private refill(at: number): void {
    this.pos = at;
    this.buf1 = this.token();
    // (Read in steps, the first may be a keyword the read stopped in: the second is owed, see owe.)
    if (this.word !== undefined) this.word.owed = true;
    else this.buf2 = this.token();
  }

  private enter(): void {
    this.depth += 1;
    if (this.depth > this.work.limits.maxDepth) throw limitError('maxDepth', this.work.limits.maxDepth, 'arrays or dictionaries nest too deeply');
  }

  private countValue(): void {
    this.work.value();
    this.objectValues += 1;
    if (this.objectValues > this.work.limits.maxObjectValues) {
      throw limitError('maxObjectValues', this.work.limits.maxObjectValues, 'an object has too many values');
    }
  }

  private getObj(): PdfValue {
    this.countValue();
    const t = this.buf1;
    this.shift();
    switch (t.k) {
      case EOF:
        this.odd = true;
        return null;
      case NUM:
        // An integer beyond what every reader holds exactly: qpdf fails to convert it, pdf.js rounds it.
        if (Number.isInteger(t.v) && !Number.isSafeInteger(t.v)) this.irregular = true;
        if (Number.isInteger(t.v) && this.buf1.k === NUM && Number.isInteger(this.buf1.v) && isCmd(this.buf2, 'R')) {
          const gen = this.buf1.v;
          // The canonical form: `num gen R`, one space apart, in plain digits.
          if (this.formOpen) {
            const b = this.bytes;
            const g = this.buf1;
            if (g.start !== t.end + 1 || b[t.end] !== 0x20 || this.buf2.start !== g.end + 1 || b[g.end] !== 0x20 || !plainDigits(b, t.start, t.end, MAX_OBJECT_DIGITS) || !plainDigits(b, g.start, g.end, MAX_GENERATION_DIGITS)) this.formBad = true;
          }
          // Digits only, and plain white space (no comment) between the three tokens: what qpdf and pypdf read as a
          // reference.
          if (!digitsOnly(this.bytes, t.start, t.end) || !digitsOnly(this.bytes, this.buf1.start, this.buf1.end) || this.buf1.start === t.end || this.buf2.start === this.buf1.end || !spaceOnly(this.bytes, t.end, this.buf1.start) || !spaceOnly(this.bytes, this.buf1.end, this.buf2.start)) {
            this.irregular = true;
          }
          this.shift();
          // (Read in steps, the token after the `R` may be a keyword the read stopped in: see owe.)
          if (this.word === undefined) this.shift();
          else this.owe(this.word);
          // A reference to object 0, or with a generation a free entry or nothing has: qpdf reads null.
          if (t.v === 0 || gen >= 65535) this.irregular = true;
          // An object number above 8388607: MuPDF warns as it parses it (it parses a whole object stream at once).
          if (t.v > 8388607) this.irregular = true;
          if (t.v < 0 || gen < 0 || !Number.isSafeInteger(t.v) || !Number.isSafeInteger(gen)) {
            this.odd = true;
            return null;
          }
          if (gen !== 0) this.generations = true;
          return this.reference(t.v, gen);
        }
        // (Every number a value gets is returned here; see numberRead.)
        this.numberRead(t);
        return t.v;
      case NAME:
        return new PdfName(t.v);
      case STR: {
        const raw = this.bytes.subarray(t.a, t.b);
        return new PdfString((steps) => (steps ? decodeStringSteps(raw, () => this.work.checkpoint()) : decodeString(raw, () => this.work.checkpoint())), () => literalIrregular(raw), raw.length);
      }
      case HEX: {
        const raw = this.bytes.subarray(t.a, t.b);
        return new PdfString((steps) => (steps ? decodeHexSteps(raw, () => this.work.checkpoint()) : decodeHex(raw, () => this.work.checkpoint())), () => hexIrregular(raw), raw.length);
      }
      case LIT:
        return t.v;
      case CMD:
        if (t.v === '[') return this.array();
        if (t.v === '<<') {
          // A dictionary's values are not members of the array that may be being read at once around it.
          this.atOnce = undefined;
          return this.dict();
        }
        // A word where a value should be: readers skip it, take it as null, or give up on the object.
        this.irregular = true;
        // An R without its two numbers: outside the canonical form.
        if (t.v === 'R') this.formBad = true;
        return new PdfKeyword(t.v);
    }
  }

  private array(): PdfValue[] {
    this.enter();
    try {
      // (Read at once, also past depth 64: a list grown here and copied at the close, so that the frame of this
      // recursion stays as small as it was and as deep a value is read.)
      // (Nothing more in this frame, which every level of nesting stacks: the list is handed to getObj through
      // `atOnce` before each member, numberRead notes on it a number written as a real, and closeAtOnce gives the
      // copy with the notes.)
      const out: PdfValue[] = [];
      while (!isCmd(this.buf1, ']') && this.buf1.k !== EOF) {
        this.atOnce = out;
        out.push(this.getObj());
      }
      return this.arrayEnd(this.closeAtOnce(out));
    } finally {
      this.depth -= 1;
    }
  }

  /** The reused list of the current nesting level for the items of an array read in steps (see lists). */
  private takeList(): PdfValue[] {
    const list = this.lists[this.depth] ?? [];
    this.lists[this.depth] = undefined;
    return list;
  }

  /** A reference getObj read, its object number noted in `references`. (A call of its own: see numberRead.) */
  private reference(num: number, gen: number): PdfRef {
    this.references.add(num);
    return new PdfRef(num, gen);
  }

  /**
   * Notes the token of a number getObj returns, from which an array notes its member as a real (see numberIsReal). An
   * array read at once has handed its list over in `atOnce` just before this member, and nothing has read since: the
   * note goes on it here. (A call of its own, so that getObj's frame, which every level of nesting read at once
   * stacks, stays as it was.)
   */
  private numberRead(t: Token): void {
    this.numberToken = t;
    if (this.atOnce !== undefined && this.numberIsReal()) markReal(this.atOnce, this.atOnce.length);
  }

  /** The copy of an array read at once, with its notes of reals; `atOnce` let go. */
  private closeAtOnce(out: PdfValue[]): PdfValue[] {
    this.atOnce = undefined;
    return withReals(out, out.slice());
  }

  /** Whether the number getObj gave last was not written as a whole number (see `markReal`). */
  private numberIsReal(): boolean {
    const t = this.numberToken;
    return t !== undefined && (t.end - t.start > MAX_NUMBER || !wholeNumber(this.bytes, t.start, t.end));
  }

  /** An array whose elements are read: its `]` used up. */
  private arrayEnd(out: PdfValue[]): PdfValue[] {
    if (this.buf1.k === EOF) {
      // pdf.js gives up on the object; keep what was read.
      this.odd = true;
      return out;
    }
    this.shift();
    return out;
  }

  private dict(): PdfDict {
    this.enter();
    const d = this.openDict();
    try {
      if (this.qpdf) {
        const items: PdfValue[] = [];
        while (!isCmd(this.buf1, '>>') && this.buf1.k !== EOF) items.push(this.getObj());
        pairItems(items, d);
      }
      while (!this.qpdf && !isCmd(this.buf1, '>>') && this.buf1.k !== EOF) {
        const key = this.dictKey(d);
        if (key === null) continue;
        const written = this.buf1;
        this.dictEntry(d, key, written, this.getObj());
      }
      this.closeEntries(d);
      return this.dictEnd(d);
    } finally {
      this.releaseEntries(d);
      this.depth -= 1;
    }
  }

  /**
   * Before a value of a dictionary, as pdf.js reads it: its key, used up; or null when there is no value to read for
   * it, after a token that is not a name (skipped) or a key that the end of the data follows.
   */
  private dictKey(d: OpenDict): string | null {
    if (this.buf1.k !== NAME) {
      // pdf.js: "key must be a name object"; the token is skipped.
      this.ambiguous = true;
      this.irregular = true;
      this.countValue();
      this.shift();
      return null;
    }
    const key = this.work.keyName(this.buf1.v);
    if (this.buf1.wide) d.wideKeys = true;
    this.shift();
    if ((this.buf1 as Token).k === EOF) return null;
    // A key without a value: pdf.js takes `>>` as its value and reads on; qpdf ends the dictionary.
    if (isCmd(this.buf1, '>>')) this.ambiguous = true;
    return key;
  }

  /** A dictionary's entry, its value read from the token `written` on. */
  private dictEntry(d: OpenDict, key: string, written: Token, value: PdfValue): void {
    // A name written in more than MAX_NAME bytes is never a key (its object is odd): the entry is left out.
    if (!isLongName(key)) d.entries[d.n++] = [key, value];
    // A number not written as a whole number is noted with its key (see PdfDict.reals). (One longer than
    // MAX_NUMBER bytes is not walked: no whole number a reader holds exactly is that long.)
    if (typeof value === 'number' && written.k === NUM && (written.end - written.start > MAX_NUMBER || !wholeNumber(this.bytes, written.start, written.end))) (d.reals ??= []).push(key);
  }

  /** A dictionary being opened at the current nesting level, read into that level's reused list (see lists). */
  private openDict(): OpenDict {
    const list = this.entryLists[this.depth] ?? [];
    this.entryLists[this.depth] = undefined;
    return { entries: list, n: 0, list, wideKeys: false, reals: undefined };
  }

  /** At the close of a dictionary: its entries as a list of exactly their number. */
  private closeEntries(d: OpenDict): void {
    d.entries = d.list.slice(0, d.n);
  }

  /** The reused list given back to its level, once the dictionary is read or its reading stopped. */
  private releaseEntries(d: OpenDict): void {
    if (d.list.length <= KEPT_LIST) this.entryLists[this.depth] = d.list;
  }

  /** A dictionary whose entries are read, at its `>>` (or the end of the data): the dictionary, with its stream data if a stream follows. */
  private dictEnd(o: OpenDict): PdfDict {
    const d = this.dictMade(o);
    if (this.streamFollows()) this.stream(d);
    return d;
  }

  /** The dictionary whose entries are read (see dictEnd); `repeats`: whether a key is written twice, when known. */
  private dictMade(o: OpenDict, repeats = o.entries.length > 1 && (o.wideKeys ? pypdfRepeats(o.entries) : repeatsKey(o.entries))): PdfDict {
    const { entries } = o;
    // A key written twice: readers keep the first or the last. (Or two keys pypdf decodes to one text.)
    if (repeats) this.irregular = true;
    const d = new PdfDict(entries);
    if (o.reals) d.reals = o.reals;
    return d;
  }

  /** After a dictionary, at its `>>` (or the end of the data): true when its stream data is read next (see stream); otherwise its `>>` is used up. */
  private streamFollows(): boolean {
    if (this.buf1.k === EOF) {
      this.odd = true;
      return false;
    }
    if (isCmd(this.buf2, 'stream')) {
      // The canonical form ends at `stream`: the data is not part of it.
      this.addForm(this.buf1.form, false);
      this.addForm(this.buf2.form, true);
      this.formOpen = false;
      // A stream after a dictionary that is not the object's top-level value: no producer writes it and
      // readers disagree (pdf.js reads a stream, qpdf ends the dictionary and reads on in the data).
      const nested = this.depth > 1;
      if (nested) this.nestedStream = true;
      if (!(nested && this.options.mode === 'noNested')) return true;
    }
    this.shift();
    return false;
  }

  // ---- values in steps ----
  // The same reading as getObj, array and dict, for the objects the reader reads where it gives way: an array or a
  // dictionary is read by a generator that gives a step, after a checkpoint, every READ_STEP values of the object, or
  // sooner when READ_STEP_MS have passed (the clock looked at every READ_LOOK values) or SCAN_CHECK bytes were read
  // since the last step. Every other value is read by getObj, at once, as before.

  /** The count of values, the time and the offset at the last step of the object read in steps, and when to look again. */
  private paceValues = 0;
  private paceAt = 0;
  private pacePos = 0;
  private paceNext = 0;

  private paceStart(): void {
    this.paceValues = 0;
    this.paceAt = performance.now();
    this.pacePos = this.pos;
    this.paceNext = READ_LOOK;
  }

  /** After a value of an object read in steps: whether a step is due (see above). */
  private paced(): boolean {
    if (this.objectValues < this.paceNext && this.pos - this.pacePos < SCAN_CHECK) return false;
    this.paceNext = this.objectValues + READ_LOOK;
    const now = performance.now();
    if (this.objectValues - this.paceValues < READ_STEP && now - this.paceAt < READ_STEP_MS && this.pos - this.pacePos < SCAN_CHECK) return false;
    this.paceValues = this.objectValues;
    this.paceAt = now;
    this.pacePos = this.pos;
    return true;
  }

  /** Whether the next value is an array or a dictionary. */
  private opens(): boolean {
    return this.buf1.k === CMD && (this.buf1.v === '[' || this.buf1.v === '<<');
  }

  /** As getObj, in steps, for a value that `opens`. */
  private *getObjSteps(): Generator<void, PdfValue, void> {
    if (this.depth >= STEP_DEPTH) {
      // At maxDepth the value cannot be entered: getObj reads one more token and the limit error follows.
      if (this.depth >= this.work.limits.maxDepth) return this.getObj();
      // Deeper, the rest of the value is read at once (only with maxDepth raised), its keywords too, with their
      // checkpoints.
      this.quick = false;
      try {
        return this.getObj();
      } finally {
        this.quick = true;
      }
    }
    this.countValue();
    const t = this.buf1;
    this.shift();
    if (this.word !== undefined) yield* this.wordSteps();
    return isCmd(t, '[') ? yield* this.arraySteps() : yield* this.dictSteps();
  }

  private *arraySteps(): Generator<void, PdfValue[], void> {
    this.enter();
    const list = this.takeList();
    try {
      let n = 0;
      let reals: number[] | undefined;
      while (!isCmd(this.buf1, ']') && this.buf1.k !== EOF) {
        const value = this.opens() ? yield* this.getObjSteps() : this.getObj();
        if (typeof value === 'number' && this.numberIsReal()) (reals ??= []).push(n);
        list[n++] = value;
        // The value's last token read may have stopped in a keyword: it ends first (see wordSteps).
        if (this.word !== undefined) yield* this.wordSteps();
        else if (this.paced()) {
          this.work.checkpoint();
          yield;
        }
      }
      return this.arrayEnd(withArrayReals(list.slice(0, n), reals));
    } finally {
      if (list.length <= KEPT_LIST) this.lists[this.depth] = list;
      this.depth -= 1;
    }
  }

  private *dictSteps(): Generator<void, PdfDict, void> {
    this.enter();
    const d = this.openDict();
    try {
      if (this.qpdf) {
        const items: PdfValue[] = [];
        while (!isCmd(this.buf1, '>>') && this.buf1.k !== EOF) {
          items.push(this.opens() ? yield* this.getObjSteps() : this.getObj());
          if (this.word !== undefined) yield* this.wordSteps();
          else if (this.paced()) {
            this.work.checkpoint();
            yield;
          }
        }
        pairItems(items, d);
      }
      while (!this.qpdf && !isCmd(this.buf1, '>>') && this.buf1.k !== EOF) {
        const key = this.dictKey(d);
        if (key !== null) {
          // (The key's shift may have stopped in a keyword after the value's first token: it ends first.)
          if (this.word !== undefined) yield* this.wordSteps();
          const written = this.buf1;
          this.dictEntry(d, key, written, this.opens() ? yield* this.getObjSteps() : this.getObj());
        }
        if (this.word !== undefined) yield* this.wordSteps();
        else if (this.paced()) {
          this.work.checkpoint();
          yield;
        }
      }
      this.closeEntries(d);
      // (Keys above ASCII are compared in steps: see pypdfRepeatsSteps.)
      const repeats = d.entries.length > 1 && (d.wideKeys ? yield* pypdfRepeatsSteps(d.entries, () => this.work.checkpoint()) : repeatsKey(d.entries));
      const made = this.dictMade(d, repeats);
      if (this.streamFollows()) yield* this.streamSteps(made);
      return made;
    } finally {
      this.releaseEntries(d);
      this.depth -= 1;
    }
  }

  /** The data of a stream whose dictionary just ended (see streamSteps), at once: its steps are run to the end. */
  private stream(d: PdfDict): void {
    for (const steps = this.streamSteps(d); !steps.next().done; );
  }

  /**
   * The data of a stream whose dictionary just ended: pdf.js Parser.makeStream. Read in steps, a keyword the read
   * stops in ends before the next part of the stream is read (one in the token after the stream ends where the
   * reading tests after each value), and the search for the ends of stream data gives way (endsSteps); read at once,
   * no keyword stops.
   */
  private *streamSteps(d: PdfDict): Generator<void, void, void> {
    const b = this.bytes;
    // The one form: `>>`, white space without comments, `stream`, then LF or CR LF (a CR alone, a comment or
    // anything else on the line is read differently: some readers start the data there, others after).
    const kw = this.buf2.end;
    if (!(b[kw] === 0x0a || (b[kw] === 0x0d && b[kw + 1] === 0x0a)) || b.subarray(this.buf1.end, this.buf2.start).includes(0x25)) this.irregular = true;
    // The data starts after the end of the line that holds `stream` (pdf.js Lexer.skipToNextLine).
    let start = commentEnd(b, this.buf2.end);
    if (b[start] === 0x0d) start += b[start + 1] === 0x0a ? 2 : 1;
    else if (b[start] === 0x0a) start += 1;
    const declared = d.get('Length');
    // The length pdf.js uses: a direct number, or a reference resolved (here: the candidate this reading takes).
    let wanted: number | undefined;
    if (typeof declared === 'number') wanted = declared;
    else if (declared instanceof PdfRef) {
      this.indirectLength = true;
      const candidates = this.options.lengths?.(declared) ?? [];
      if (candidates.length > 1) this.lengthCandidates = Math.max(this.lengthCandidates, candidates.length);
      wanted = candidates[this.options.lengthChoice ?? 0];
    }
    if (this.options.mode === 'first') wanted = undefined;
    let length = -1;
    if (wanted !== undefined && Number.isSafeInteger(wanted) && wanted >= 0 && start + wanted <= b.length) {
      this.pos = start + wanted;
      const next = this.token();
      if (this.word !== undefined) yield* this.wordSteps();
      if (isCmd(next, 'endstream')) {
        length = wanted;
        this.pos = next.end;
        // `endstream` right after the data, or after one end of line: with more white space between, MuPDF
        // reads the data on to `endstream`.
        const gap = next.start - (start + wanted);
        const at = start + wanted;
        if (!(gap === 0 || (gap === 1 && (b[at] === 0x0a || b[at] === 0x0d)) || (gap === 2 && b[at] === 0x0d && b[at + 1] === 0x0a))) this.irregular = true;
      }
    }
    if (length < 0) {
      // (A lexer the reader has given no ends to finds them here, as the one for object stream data does.)
      if (this.endstreams === undefined) yield* this.endsSteps();
      const at = this.endstreamAt(start);
      if (at === undefined) {
        // pdf.js: "Missing endstream command". Keep the dictionary; the data is unknown.
        this.odd = true;
        d.stream = { data: b.subarray(start, start), declaredLength: typeof declared === 'number' ? declared : undefined, source: b, start };
        this.consumedEnd = start;
        this.refill(start);
        return;
      }
      // pdf.js never looks at the last 9 bytes for `endstream`: one there is found here, but pdf.js gives up.
      if (at.offset >= b.length - 9) this.odd = true;
      // Data whose extent the /Length does not give (one missing, or wrong): readers find its end differently.
      // (A /Length by reference not known in this reading is read again with each candidate: see rereadStreams.)
      if (this.options.mode !== 'first' && !(declared instanceof PdfRef && wanted === undefined)) this.irregular = true;
      length = at.offset - start;
      // pdf.js then reads the whole word that starts with `end` as one token.
      this.pos = at.offset;
      this.pos = this.token().end;
      if (this.word !== undefined) yield* this.wordSteps();
    }
    d.stream = { data: b.subarray(start, start + length), declaredLength: typeof declared === 'number' ? declared : undefined, source: b, start };
    this.consumedEnd = this.pos;
    this.refill(this.pos);
  }

  /**
   * The next end of stream data from `from`, as pdf.js finds it (#findStreamLength): `end` followed by
   * `stream`, or by `steam` or `strea` and then SP, HT, CR or LF. (The ends are known: see endsSteps.)
   */
  private endstreamAt(from: number): { offset: number } | undefined {
    const at = firstAtLeast(this.endstreams ?? [], from);
    return at === undefined ? undefined : { offset: at };
  }

  /**
   * The ends of stream data in this buffer, when the reader has given none: found by streamEnds, with a checkpoint
   * and a step after each part of its search (one window of the data, or ENDS_PER_STEP spellings of an end looked
   * at). Read at once, the steps are run to the end, with the same checkpoints.
   */
  private *endsSteps(): Generator<void, void, void> {
    const ends: number[] = [];
    for (const steps = streamEnds(this.bytes, ends); !steps.next().done; ) {
      this.work.checkpoint();
      yield;
    }
    this.endstreams = ends;
  }

  /** The ends of stream data in this buffer, found by the caller (the reader finds them while it gives way). */
  presetEnds(ends: number[]): void {
    this.endstreams = ends;
  }

  // ---- what the reader asks for ----

  /**
   * The value at `offset`, how far it reaches, whether pdf.js would give up on it, and, when pdf.js and qpdf
   * read its syntax differently, the value as qpdf reads it (`alternate`).
   */
  valueAt(offset: number, options: ReadOptions = {}): ValueReading {
    const first = this.readValue(offset, false, options);
    if (!first.ambiguous) return first;
    const second = this.readValue(offset, true, options);
    return { ...first, alternate: second.value };
  }

  /** As valueAt, in steps (see `paced`). */
  *valueAtSteps(offset: number, options: ReadOptions = {}): Generator<void, ValueReading, void> {
    const first = yield* this.readValueSteps(offset, false, options);
    if (!first.ambiguous) return first;
    const second = yield* this.readValueSteps(offset, true, options);
    return { ...first, alternate: second.value };
  }

  private readValue(offset: number, qpdf: boolean, options: ReadOptions): ValueReading & { ambiguous: boolean } {
    this.startValue(qpdf, options, false);
    try {
      this.refill(offset);
      return this.valueRead(this.getObj());
    } finally {
      this.endValue();
    }
  }

  private *readValueSteps(offset: number, qpdf: boolean, options: ReadOptions): Generator<void, ValueReading & { ambiguous: boolean }, void> {
    this.startValue(qpdf, options, true);
    try {
      this.refill(offset);
      if (this.word !== undefined) yield* this.wordSteps();
      this.paceStart();
      const value = this.opens() ? yield* this.getObjSteps() : this.getObj();
      // (A keyword the read stopped in after the value, in the lookahead: it ends before the reading does, as the read
      // at once reads it whole.)
      if (this.word !== undefined) yield* this.wordSteps();
      return this.valueRead(value);
    } finally {
      this.endValue();
    }
  }

  /** Before a value is read: what the reading notes, cleared; `quick` for a reading in steps (see stopWord). */
  private startValue(qpdf: boolean, options: ReadOptions, quick: boolean): void {
    this.quick = quick;
    this.word = undefined;
    this.depth = 0;
    // (An array read at once that a limit ended leaves its list here: not one of this value's.)
    this.atOnce = undefined;
    this.objectValues = 0;
    this.odd = false;
    this.ambiguous = false;
    this.nestedStream = false;
    this.irregular = false;
    this.indirectLength = false;
    this.lengthCandidates = 0;
    this.qpdf = qpdf;
    this.cls = qpdf ? CLASS_QPDF : CLASS;
    this.options = options;
    this.formOpen = true;
    this.formBad = false;
    this.formComments = 0;
  }

  /** The reading of `value`, once it is read. */
  private valueRead(value: PdfValue): ValueReading & { ambiguous: boolean } {
    // The white space and comments after the value, up to the next token (`endobj`, or the next object).
    this.addForm(this.buf1.form, true);
    this.formOpen = false;
    return {
      form: this.formBad ? -1 : this.formComments,
      value,
      end: this.buf1.start,
      valueEnd: this.consumedEnd,
      odd: this.odd,
      ambiguous: this.ambiguous,
      nestedStream: this.nestedStream,
      indirectLength: this.indirectLength,
      lengthCandidates: this.lengthCandidates,
      values: this.objectValues,
      ...(this.irregular ? { irregular: true } : {}),
    };
  }

  /** After a value is read, or its reading failed. */
  private endValue(): void {
    // (A reading that failed may leave a keyword unended: the token is not used.)
    this.quick = false;
    this.word = undefined;
    this.qpdf = false;
    this.cls = CLASS;
    this.options = {};
  }

  /**
   * The header `num gen obj` at `offset`, after any whitespace and comments: undefined when there is none.
   * Each number is read as a number token, as PDF readers do (`+4`, `4.0`, `00004`, `-0`); a header whose
   * tokens are numbers but not a valid object number and generation has `valid` false.
   */
  headerAt(offset: number): Header | undefined {
    return this.headerWith(offset, false) as Header | undefined;
  }

  /**
   * As headerAt, but LONG when a run of whitespace and comments in it is longer than one bounded skip: the caller
   * then reads the header with headerSteps, which gives way within the run.
   */
  headerQuick(offset: number): Header | undefined | typeof LONG {
    return this.headerWith(offset, true);
  }

  /**
   * headerAt, read with a yield within every long run of whitespace and comments. After headerQuick gave LONG at
   * the same offset, it gives a turn and goes on from where that skip stopped.
   */
  *headerSteps(offset: number): Generator<void, Header | undefined, void> {
    const b = this.bytes;
    const s = this.stopped !== undefined && this.stopped.offset === offset ? this.stopped : undefined;
    this.stopped = undefined;
    // The quick read's skip was a step of its own: a turn before the next one.
    if (s) yield;
    let skip = s?.skip ?? 0;
    let at = s?.at ?? offset;
    let start = s?.start ?? offset;
    let num = s?.num ?? 0;
    let gen = s?.gen ?? 0;
    if (skip === 0) {
      start = yield* skipSpaceSteps(b, at);
      if (!isNumberStart(b[start])) return undefined;
      const n = pdfNumber(b, start);
      if (Number.isNaN(n.value)) return undefined;
      num = n.value;
      at = n.end;
      skip = 1;
    }
    if (skip === 1) {
      const g0 = yield* skipSpaceSteps(b, at);
      if (!isNumberStart(b[g0])) return undefined;
      const g = pdfNumber(b, g0);
      if (Number.isNaN(g.value)) return undefined;
      gen = g.value;
      at = g.end;
    }
    const o = yield* skipSpaceSteps(b, at);
    return this.headerEnd(num, gen, start, o);
  }

  /** The header at `offset`; with `bounded`, LONG when a skip stops before the end of its run. */
  private headerWith(offset: number, bounded: boolean): Header | undefined | typeof LONG {
    const b = this.bytes;
    const start = bounded ? skipSpaceBounded(b, offset) : skipSpace(b, offset);
    if (start < 0) return this.stop(offset, 0, -start - 1, offset, 0, 0);
    if (!isNumberStart(b[start])) return undefined;
    // Two number tokens as pdf.js's lexer reads them (a token ends at any byte that cannot continue it, so
    // `0obj` is 0 then obj, and `+4+0` is 4 then 0), whitespace and comments allowed between, then `obj`.
    const n = pdfNumber(b, start);
    if (Number.isNaN(n.value)) return undefined;
    const at = bounded ? skipSpaceBounded(b, n.end) : skipSpace(b, n.end);
    if (at < 0) return this.stop(offset, 1, -at - 1, start, n.value, 0);
    if (!isNumberStart(b[at])) return undefined;
    const g = pdfNumber(b, at);
    if (Number.isNaN(g.value)) return undefined;
    const o = bounded ? skipSpaceBounded(b, g.end) : skipSpace(b, g.end);
    if (o < 0) return this.stop(offset, 2, -o - 1, start, n.value, g.value);
    return this.headerEnd(n.value, g.value, start, o);
  }

  /** Notes where headerQuick at `offset` stopped, for headerSteps, and gives LONG. */
  private stop(offset: number, skip: 0 | 1 | 2, at: number, start: number, num: number, gen: number): typeof LONG {
    this.stopped = { offset, skip, at, start, num, gen };
    return LONG;
  }

  /** The end of a header whose numbers are `num` and `gen`: `obj` at `o`, then the end of that token. */
  private headerEnd(num: number, gen: number, start: number, o: number): Header | undefined {
    const b = this.bytes;
    if (!(b[o] === 0x6f && b[o + 1] === 0x62 && b[o + 2] === 0x6a)) return undefined;
    const next = b[o + 3];
    if (!(next === undefined || CLASS[next] !== 0 || next === 0x0b || isDigit(next))) return undefined;
    const valid = Number.isSafeInteger(num) && num >= 0 && Number.isSafeInteger(gen) && gen >= 0;
    return { num: num + 0, gen: gen + 0, start, after: o + 3, valid };
  }

  /** The indirect object at `offset`, or undefined when there is no object header there. */
  *objectAtSteps(offset: number, options: ReadOptions = {}): Generator<void, ParsedObject | undefined, void> {
    const header = this.headerAt(offset);
    if (!header) return undefined;
    return yield* this.objectWithSteps(header, options);
  }

  /** The indirect object whose header is `header` (read or given): the value after its `obj`, read in steps (see `paced`). */
  *objectWithSteps(header: Header, options: ReadOptions = {}): Generator<void, ParsedObject, void> {
    if (!header.valid) throw new ParseError('object number');
    const b = this.bytes;
    const start = skipSpace(b, header.after);
    // An empty object (`1 0 obj endobj`) is null; a header with nothing after it holds nothing to read.
    const none = { nestedStream: false, indirectLength: false, lengthCandidates: 0, values: 0 };
    const objAt = header.after - 3;
    // An empty object: qpdf warns and reads null.
    // The white space and comments between `obj` and the value, in the canonical form.
    const gap = gapForm(b, header.after, start);
    if (keywordAt(b, start, 'endobj')) return { num: header.num, gen: header.gen, value: null, end: start + 6, endobj: true, odd: false, objAt, ...none, irregular: true, plain: gap >= 0 && gap <= MAX_COMMENTS };
    if (start >= b.length) return { num: header.num, gen: header.gen, value: null, end: start, endobj: false, odd: false, objAt, ...none, plain: gap >= 0 && gap <= MAX_COMMENTS };
    const r = yield* this.valueAtSteps(start, options);
    const after = skipSpace(b, r.end);
    const endobj = keywordAt(b, after, 'endobj');
    // Between `obj` and the value, and between the value and `endobj`: no NUL, form feed or vertical tab.
    const gaps = !plainGap(b, header.after, start) || !plainGap(b, r.valueEnd, after);
    return {
      num: header.num,
      gen: header.gen,
      value: r.value,
      end: endobj ? after + 6 : Math.max(r.end, start + 1),
      endobj,
      odd: r.odd,
      nestedStream: r.nestedStream,
      indirectLength: r.indirectLength,
      lengthCandidates: r.lengthCandidates,
      values: r.values,
      objAt,
      plain: gap >= 0 && r.form >= 0 && gap + r.form <= MAX_COMMENTS,
      ...(r.alternate !== undefined ? { alternate: r.alternate } : {}),
      // An object whose whole value is a reference: qpdf expects `endobj` after the number, pypdf fails on it.
      ...(r.irregular || gaps || r.value instanceof PdfRef ? { irregular: true } : {}),
    };
  }
}
