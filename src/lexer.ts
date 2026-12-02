// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Values are read with pdf-lib's object parser (PDFObjectParser): its dispatch on the first byte of a value,
// `true`/`false`/`null`, whitespace and comments, the decoding of string escapes, and how it finds the extent
// of a stream (its /Length, checked against `endstream`). Some of its methods are replaced on each parser
// instance, to keep the parse bounded and free of global state:
//
// - parseObject counts every value against `maxValues` (and `maxObjectValues` for the object being read)
//   and checks the time limit;
// - parseArray and parseDict count nesting against `maxDepth` (pdf-lib recurses without a bound), and
//   parseDict keeps every entry, repeated keys too (pdf-lib keeps the last);
// - parseName decodes `#xx` escapes in either case (pdf-lib decodes upper-case hex digits only) and does not
//   use pdf-lib's global name pool, and parseNumberOrRef does not use its global reference pool: both
//   pools only grow, so parsing untrusted files with them would hold memory for the life of the process;
// - parseRawNumber bounds the length of a number and does not log;
// - parseString and parseHexString scan the bytes and decode only when the text is needed (pdf-lib builds
//   the string one character at a time, which for a long string takes much memory), check the time limit
//   while they scan, and remember where each parenthesis inside a string closes and where the last hex
//   string ended, so that strings starting inside a string read before cost nothing more (the header scan
//   reads objects at every header, also inside strings);
// - the search for `endstream` (when /Length is wrong) is a lookup in a precomputed list instead of a scan
//   that may run to the end of the file for every stream;
// - stream data is a view of the input, not a copy.
//
// The results are this library's own values (values.ts).

import { PDFBool, PDFContext, PDFDict, PDFHexString, PDFName, PDFNull, PDFNumber, PDFObjectParser, PDFRawStream, PDFString } from 'pdf-lib';
import { allOffsets, endsToken, firstAtLeast, isDelimiter, isDigit, isWhite, keywordAt, latin1, skipSpace } from './bytes.ts';
import { limitError } from './errors.ts';
import { PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

/** The members of pdf-lib's parser that are used or replaced here; they are private in its typings only. */
interface ParserInternals {
  bytes: {
    offset(): number;
    moveTo(offset: number): void;
    peek(): number | undefined;
    peekAhead(steps: number): number | undefined;
    next(): number;
    done(): boolean;
    assertNext(expected: number): number;
    slice(start: number, end: number): Uint8Array;
  };
  parseObject(): unknown;
  parseArray(): unknown;
  parseDict(): unknown;
  parseName(): unknown;
  parseNumberOrRef(): unknown;
  parseRawNumber(): number;
  parseString(): unknown;
  parseHexString(): unknown;
  findEndOfStreamFallback(startPos: unknown): number;
  skipWhitespaceAndComments(): void;
}

const originalParseObject = (PDFObjectParser.prototype as unknown as ParserInternals).parseObject;
const LENGTH = PDFName.of('Length');

/** The longest number token read; longer ones are a syntax error. */
const MAX_NUMBER_LENGTH = 4096;

/** How many bytes a string scan reads between two checks of the time limit. */
const SCAN_CHECK = 1 << 20;

/** A syntax error found while parsing. Its message never holds text from the file. */
export class ParseError extends Error {}

/** Decodes the `#xx` escapes of a name, in either case; a `#` not followed by two hex digits stays as it is. */
function decodeName(raw: Uint8Array): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i];
    if (c === 0x23 && i + 2 < raw.length && hex(raw[i + 1]) >= 0 && hex(raw[i + 2]) >= 0) {
      out += String.fromCharCode(hex(raw[i + 1]) * 16 + hex(raw[i + 2]));
      i += 2;
    } else {
      out += String.fromCharCode(c);
    }
  }
  return out;
}

function hex(c: number | undefined): number {
  if (c === undefined) return -1;
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

/** An object header: `valid` is false when its numbers are not a valid object number and generation. */
export interface Header {
  num: number;
  gen: number;
  /** Where the first number starts. */
  start: number;
  /** The offset after `obj`. */
  after: number;
  valid: boolean;
}

/** A number token at `at`: digits, signs and points, with at least one digit, ending a token. */
export function numberToken(bytes: Uint8Array, at: number): { text: string; end: number } | undefined {
  let i = at;
  let digits = 0;
  while (i < bytes.length) {
    const c = bytes[i];
    if (isDigit(c)) digits += 1;
    else if (c !== 0x2b && c !== 0x2d && c !== 0x2e) break;
    i += 1;
  }
  if (digits === 0 || i - at > MAX_NUMBER_LENGTH || !endsToken(bytes[i])) return undefined;
  return { text: latin1(bytes.subarray(at, i)), end: i };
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
}

/** A parser over one buffer: the file, or the decompressed data of an object stream. */
export class Lexer {
  private bytes: Uint8Array;
  private readonly work: Work;
  private readonly p: ParserInternals;
  private readonly context = PDFContext.create();
  private readonly dicts = new WeakMap<object, PdfDict>();
  private depth = 0;
  private objectValues = 0;
  private endstreams: number[] | undefined;
  /** Where the string opened by the parenthesis at each offset closes, plus one (0: not known). */
  private closes: Int32Array | undefined;
  /** The last hex string scanned: no `>` lies between its start and its end. */
  private lastHex = { start: -1, end: -1 };

  constructor(bytes: Uint8Array, work: Work) {
    this.bytes = bytes;
    this.work = work;
    const p = PDFObjectParser.forBytes(bytes, this.context) as unknown as ParserInternals;
    p.bytes.slice = (start, end) => this.bytes.subarray(start, Math.max(start, end));
    p.parseObject = () => {
      work.value();
      this.objectValues += 1;
      if (this.objectValues > work.limits.maxObjectValues) {
        throw limitError('maxObjectValues', work.limits.maxObjectValues, 'an object has too many values');
      }
      return originalParseObject.call(p);
    };
    p.parseString = () => this.parseString();
    p.parseHexString = () => this.parseHexString();
    p.parseArray = () => this.parseArray();
    p.parseDict = () => this.parseDict();
    p.parseName = () => this.parseName();
    p.parseNumberOrRef = () => this.parseNumberOrRef();
    p.parseRawNumber = () => this.parseRawNumber();
    p.findEndOfStreamFallback = () => this.endOfStream();
    this.p = p;
  }

  /** Points this lexer at another buffer (the data of the next object stream), so one parser serves them all. */
  reset(bytes: Uint8Array): void {
    this.bytes = bytes;
    const b = this.p.bytes as unknown as { bytes: Uint8Array; length: number; idx: number; line: number; column: number };
    b.bytes = bytes;
    b.length = bytes.length;
    b.idx = 0;
    b.line = 0;
    b.column = 0;
    this.endstreams = undefined;
    this.closes = undefined;
    this.lastHex = { start: -1, end: -1 };
  }

  /** The value at `offset`. Throws `ParseError` (or another error from pdf-lib) on a syntax error. */
  valueAt(offset: number): { value: PdfValue; end: number } {
    this.depth = 0;
    this.objectValues = 0;
    this.p.bytes.moveTo(offset);
    const value = this.convert(this.p.parseObject());
    return { value, end: this.p.bytes.offset() };
  }

  /**
   * The header `num gen obj` at `offset`, after any whitespace and comments: undefined when there is none.
   * Each number is read as a number token, as PDF readers do (`+4`, `4.0`, `00004`, `-0`); a header whose
   * tokens are numbers but not a valid object number and generation has `valid` false.
   */
  headerAt(offset: number): Header | undefined {
    const b = this.bytes;
    const start = skipSpace(b, offset);
    const num = numberToken(b, start);
    if (!num || !(isWhite(b[num.end]) || b[num.end] === 0x25)) return undefined;
    const at = skipSpace(b, num.end);
    const gen = numberToken(b, at);
    if (!gen) return undefined;
    const o = skipSpace(b, gen.end);
    if (!keywordAt(b, o, 'obj')) return undefined;
    const n = Number(num.text) + 0;
    const g = Number(gen.text) + 0;
    const valid = Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(g) && g >= 0;
    return { num: n, gen: g, start, after: o + 3, valid };
  }

  /** The indirect object at `offset`, or undefined when there is no object header there. */
  objectAt(offset: number): ParsedObject | undefined {
    const header = this.headerAt(offset);
    if (!header) return undefined;
    if (!header.valid) throw new ParseError('object number');
    const b = this.bytes;
    const start = skipSpace(b, header.after);
    // An empty object (`1 0 obj endobj`) is null.
    if (keywordAt(b, start, 'endobj')) return { num: header.num, gen: header.gen, value: null, end: start + 6, endobj: true };
    const { value, end } = this.valueAt(start);
    const after = skipSpace(b, end);
    const endobj = keywordAt(b, after, 'endobj');
    return { num: header.num, gen: header.gen, value, end: endobj ? after + 6 : end, endobj };
  }

  // ---- the replaced parser methods ----

  private enter(): void {
    this.depth += 1;
    if (this.depth > this.work.limits.maxDepth) throw limitError('maxDepth', this.work.limits.maxDepth, 'arrays or dictionaries nest too deeply');
  }

  private parseArray(): PdfValue[] {
    this.enter();
    try {
      const { p } = this;
      p.bytes.assertNext(0x5b);
      p.skipWhitespaceAndComments();
      const out: PdfValue[] = [];
      while (p.bytes.peek() !== 0x5d) {
        if (p.bytes.done()) throw new ParseError('unterminated array');
        out.push(this.convert(p.parseObject()));
        p.skipWhitespaceAndComments();
      }
      p.bytes.assertNext(0x5d);
      return out;
    } finally {
      this.depth -= 1;
    }
  }

  private parseDict(): PDFDict {
    this.enter();
    try {
      const { p } = this;
      p.bytes.assertNext(0x3c);
      p.bytes.assertNext(0x3c);
      p.skipWhitespaceAndComments();
      const entries: [string, PdfValue][] = [];
      while (!(p.bytes.peek() === 0x3e && p.bytes.peekAhead(1) === 0x3e)) {
        if (p.bytes.done()) throw new ParseError('unterminated dictionary');
        if (p.bytes.peek() !== 0x2f) throw new ParseError('dictionary key');
        this.work.value();
        const key = this.parseName().name;
        const value = this.convert(p.parseObject());
        entries.push([key, value]);
        p.skipWhitespaceAndComments();
      }
      p.bytes.assertNext(0x3e);
      p.bytes.assertNext(0x3e);
      const dict = new PdfDict(entries);
      // The shell pdf-lib's stream parsing reads /Length from. A /Length that cannot be right is left out,
      // so that pdf-lib looks for `endstream` instead of moving outside the data.
      const shell = PDFDict.withContext(this.context);
      const length = dict.get('Length');
      if (typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 && p.bytes.offset() + length <= this.bytes.length) {
        shell.set(LENGTH, PDFNumber.of(length));
      }
      this.dicts.set(shell, dict);
      return shell;
    } finally {
      this.depth -= 1;
    }
  }

  private parseName(): PdfName {
    const b = this.p.bytes;
    b.assertNext(0x2f);
    const start = b.offset();
    let i = start;
    while (i < this.bytes.length && !isWhite(this.bytes[i]) && !isDelimiter(this.bytes[i])) i += 1;
    b.moveTo(i);
    return new PdfName(decodeName(this.bytes.subarray(start, i)));
  }

  private parseNumberOrRef(): number | PdfRef {
    const { p } = this;
    const first = this.parseRawNumber();
    p.skipWhitespaceAndComments();
    const lookahead = p.bytes.offset();
    if (isDigit(p.bytes.peek())) {
      const second = this.parseRawNumber();
      p.skipWhitespaceAndComments();
      if (p.bytes.peek() === 0x52 && endsToken(p.bytes.peekAhead(1))) {
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second) || first < 0 || second < 0) throw new ParseError('reference');
        p.bytes.next();
        return new PdfRef(first, second);
      }
    }
    p.bytes.moveTo(lookahead);
    return first;
  }

  private parseRawNumber(): number {
    const b = this.p.bytes;
    let text = '';
    while (!b.done()) {
      const c = b.peek()!;
      if (!(isDigit(c) || c === 0x2b || c === 0x2d || c === 0x2e)) break;
      text += String.fromCharCode(b.next());
      if (text.length > MAX_NUMBER_LENGTH) throw new ParseError('number too long');
      if (c === 0x2e) break;
    }
    while (!b.done() && isDigit(b.peek())) {
      text += String.fromCharCode(b.next());
      if (text.length > MAX_NUMBER_LENGTH) throw new ParseError('number too long');
    }
    const value = Number(text);
    if (!text || !Number.isFinite(value)) throw new ParseError('number');
    return value;
  }

  /**
   * A literal string: balanced parentheses, backslash escapes. Decoded by pdf-lib when it is read. While it
   * scans, it notes where every inner parenthesis closes: a string that starts at one of them later (an
   * object header inside this string, read by the header scan) then ends without a second scan.
   */
  private parseString(): PdfString {
    const b = this.bytes;
    const p = this.p.bytes;
    const start = p.offset();
    if (b[start] !== 0x28) throw new ParseError('string');
    let end = this.closes && this.closes[start] > 0 ? this.closes[start] - 1 : -1;
    if (end < 0) {
      const open: number[] = [];
      let checked = start;
      for (let i = start; i < b.length; i += 1) {
        const c = b[i];
        if (c === 0x5c) {
          i += 1;
        } else if (c === 0x28) {
          open.push(i);
        } else if (c === 0x29) {
          const at = open.pop()!;
          if (open.length === 0) {
            end = i;
            break;
          }
          this.closes ??= new Int32Array(b.length);
          this.closes[at] = i + 1;
        }
        if (i - checked >= SCAN_CHECK) {
          this.work.checkpoint();
          checked = i;
        }
      }
      if (end < 0) throw new ParseError('unterminated string');
    }
    p.moveTo(end + 1);
    const inner = b.subarray(start + 1, end);
    return new PdfString(() => PDFString.of(latin1(inner)).asBytes());
  }

  /** A hex string, up to `>`. Decoded by pdf-lib when it is read. */
  private parseHexString(): PdfString {
    const b = this.bytes;
    const p = this.p.bytes;
    const start = p.offset();
    if (b[start] !== 0x3c) throw new ParseError('hex string');
    // No `>` lies inside the last hex string, so one that starts within it ends where it ended.
    const end = start > this.lastHex.start && start < this.lastHex.end ? this.lastHex.end : b.indexOf(0x3e, start + 1);
    if (end < 0) throw new ParseError('unterminated hex string');
    if (end - start >= SCAN_CHECK) this.work.checkpoint();
    this.lastHex = { start, end };
    p.moveTo(end + 1);
    const inner = b.subarray(start + 1, end);
    return new PdfString(() => PDFHexString.of(latin1(inner)).asBytes());
  }

  /** Where stream data ends when /Length does not say: before the next `endstream` (and its end of line). */
  private endOfStream(): number {
    const b = this.p.bytes;
    const from = b.offset();
    this.endstreams ??= allOffsets(this.bytes, 'endstream');
    const at = firstAtLeast(this.endstreams, from);
    if (at === undefined) throw new ParseError('no endstream');
    let end = at;
    if (this.bytes[end - 1] === 0x0a && end - 1 >= from) end -= 1;
    if (this.bytes[end - 1] === 0x0d && end - 1 >= from) end -= 1;
    b.moveTo(at + 9);
    return end;
  }

  /** One of pdf-lib's values, or one made by the replaced methods, as this library's value. */
  private convert(o: unknown): PdfValue {
    if (o === null || typeof o === 'number' || o instanceof PdfName || o instanceof PdfRef || o instanceof PdfString || Array.isArray(o)) return o as PdfValue;
    if (o instanceof PDFRawStream) {
      const dict = this.dicts.get(o.dict)!;
      const length = dict.get('Length');
      const data = o.contents;
      dict.stream = { data, declaredLength: typeof length === 'number' ? length : undefined, source: this.bytes, start: data.byteOffset - this.bytes.byteOffset };
      return dict;
    }
    if (o instanceof PDFDict) {
      const dict = this.dicts.get(o);
      if (dict) return dict;
    }
    if (o instanceof PDFString || o instanceof PDFHexString) return new PdfString(() => o.asBytes());
    if (o === PDFBool.True) return true;
    if (o === PDFBool.False) return false;
    if (o === PDFNull) return null;
    if (o instanceof PDFNumber) return o.asNumber();
    throw new ParseError('unknown value');
  }
}
