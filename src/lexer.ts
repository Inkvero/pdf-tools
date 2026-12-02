// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Values are read with pdf-lib's object parser (PDFObjectParser): its lexing of numbers, literal and hex
// strings, comments, `true`/`false`/`null`, and how it finds the extent of a stream (its /Length, checked
// against `endstream`). Some of its methods are replaced on each parser instance, to keep the parse bounded
// and free of global state:
//
// - parseObject counts every value against `maxValues` and checks the time limit;
// - parseArray and parseDict count nesting against `maxDepth` (pdf-lib recurses without a bound), and
//   parseDict keeps every entry, repeated keys too (pdf-lib keeps the last);
// - parseName decodes `#xx` escapes in either case (pdf-lib decodes upper-case hex digits only) and does not
//   use pdf-lib's global name pool, and parseNumberOrRef does not use its global reference pool: both
//   pools only grow, so parsing untrusted files with them would hold memory for the life of the process;
// - parseRawNumber bounds the length of a number and does not log;
// - the search for `endstream` (when /Length is wrong) is a lookup in a precomputed list instead of a scan
//   that may run to the end of the file for every stream;
// - stream data is a view of the input, not a copy.
//
// The results are this library's own values (values.ts).

import { PDFBool, PDFContext, PDFDict, PDFHexString, PDFName, PDFNull, PDFNumber, PDFObjectParser, PDFRawStream, PDFString } from 'pdf-lib';
import { allOffsets, endsToken, firstAtLeast, intAt, isDelimiter, isDigit, isWhite, keywordAt, skipSpace } from './bytes.ts';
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
  findEndOfStreamFallback(startPos: unknown): number;
  skipWhitespaceAndComments(): void;
}

const originalParseObject = (PDFObjectParser.prototype as unknown as ParserInternals).parseObject;
const LENGTH = PDFName.of('Length');

/** The longest number token read; longer ones are a syntax error. */
const MAX_NUMBER_LENGTH = 64;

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
  private readonly bytes: Uint8Array;
  private readonly work: Work;
  private readonly p: ParserInternals;
  private readonly context = PDFContext.create();
  private readonly dicts = new WeakMap<object, PdfDict>();
  private depth = 0;
  private endstreams: number[] | undefined;

  constructor(bytes: Uint8Array, work: Work) {
    this.bytes = bytes;
    this.work = work;
    const p = PDFObjectParser.forBytes(bytes, this.context) as unknown as ParserInternals;
    p.bytes.slice = (start, end) => bytes.subarray(start, Math.max(start, end));
    p.parseObject = () => {
      work.value();
      return originalParseObject.call(p);
    };
    p.parseArray = () => this.parseArray();
    p.parseDict = () => this.parseDict();
    p.parseName = () => this.parseName();
    p.parseNumberOrRef = () => this.parseNumberOrRef();
    p.parseRawNumber = () => this.parseRawNumber();
    p.findEndOfStreamFallback = () => this.endOfStream();
    this.p = p;
  }

  /** The value at `offset`. Throws `ParseError` (or another error from pdf-lib) on a syntax error. */
  valueAt(offset: number): { value: PdfValue; end: number } {
    this.depth = 0;
    this.p.bytes.moveTo(offset);
    const value = this.convert(this.p.parseObject());
    return { value, end: this.p.bytes.offset() };
  }

  /** The header `num gen obj` at `offset` (whitespace and comments allowed between the tokens), or undefined. */
  headerAt(offset: number): { num: number; gen: number; after: number } | undefined {
    const b = this.bytes;
    const num = intAt(b, offset, 10);
    if (!num || !(isWhite(b[num.end]) || b[num.end] === 0x25)) return undefined;
    const at = skipSpace(b, num.end);
    const gen = intAt(b, at, 5);
    if (!gen) return undefined;
    const o = skipSpace(b, gen.end);
    if (!keywordAt(b, o, 'obj')) return undefined;
    return { num: num.value, gen: gen.value, after: o + 3 };
  }

  /** The indirect object at `offset`, or undefined when there is no object header there. */
  objectAt(offset: number): ParsedObject | undefined {
    const header = this.headerAt(offset);
    if (!header) return undefined;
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
    if (o === null || typeof o === 'number' || o instanceof PdfName || o instanceof PdfRef || Array.isArray(o)) return o as PdfValue;
    if (o instanceof PDFRawStream) {
      const dict = this.dicts.get(o.dict)!;
      const length = dict.get('Length');
      dict.stream = { data: o.contents, declaredLength: typeof length === 'number' ? length : undefined };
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
