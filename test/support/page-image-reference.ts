// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An independent oracle for "is this page exactly one full-page DCT image, optionally with one stencil mask over
// it". It shares no code with the library: its own reader for classic files (one cross-reference table, no object
// or cross-reference streams, no incremental update), its own content tokeniser and its own form check.
//
// It is meant to be correct, not general. Whatever it cannot read with certainty is the answer ORACLE_UNSURE,
// never a guess. Only erasable TypeScript is used, so Node runs this file as is.

import { Buffer } from 'node:buffer';
import { inflateSync } from 'node:zlib';

export type Refusal =
  | 'ENCRYPTED'
  | 'NOT_SINGLE_READING'
  | 'NO_PAGE'
  | 'NO_IMAGE'
  | 'MORE_THAN_ONE_IMAGE'
  | 'OTHER_CONTENT'
  | 'NOT_WHOLE_PAGE'
  | 'UNSUPPORTED_FILTER'
  | 'UNSUPPORTED_IMAGE'
  | 'TOO_LARGE'
  /** Not a refusal: the call must reject with the error code `DAMAGED`. */
  | 'DAMAGED'
  | 'ORACLE_UNSURE';

/**
 * The order of checks and `detail`: a closed vocabulary beside the reason. `OTHER_CONTENT`,
 * `NOT_WHOLE_PAGE` and `UNSUPPORTED_FILTER` always carry one; `NOT_SINGLE_READING` only for more than one
 * revision ('revisions') and a linearized file ('linearized'); no other reason does.
 */
export type Detail =
  // NOT_SINGLE_READING (only these two)
  | 'revisions'
  | 'linearized'
  // OTHER_CONTENT
  | 'page-keys'
  | 'annotations'
  | 'content-filter'
  | 'content-limits'
  | 'text'
  | 'images'
  | 'paint'
  | 'operators'
  // NOT_WHOLE_PAGE
  | 'crop-box'
  | 'placement'
  | 'clip'
  // UNSUPPORTED_FILTER
  | 'JBIG2Decode'
  | 'JPXDecode'
  | 'CCITTFaxDecode'
  | 'FlateDecode'
  | 'LZWDecode'
  | 'RunLengthDecode'
  | 'other'
  | 'filter-chain';

export type MaskFilter =
  | 'ASCIIHexDecode'
  | 'ASCII85Decode'
  | 'LZWDecode'
  | 'FlateDecode'
  | 'RunLengthDecode'
  | 'CCITTFaxDecode'
  | 'JBIG2Decode'
  | 'DCTDecode'
  | 'JPXDecode'
  | null;

export interface OracleImage {
  width: number;
  height: number;
  components: 1 | 3;
  colorSpace: 'DeviceGray' | 'DeviceRGB' | 'ICCBased';
  /** Offset in the input of the first byte of the image stream's data. */
  start: number;
  /** Offset just past the last byte, `start + /Length`. */
  end: number;
}

export interface OracleMask {
  width: number;
  height: number;
  filter: MaskFilter;
}

export type OracleAnswer =
  | { ok: true; pageIndex: number; rotate: 0 | 90 | 180 | 270; image: OracleImage; mask: OracleMask | null }
  | { ok: false; pageIndex: number; reason: Refusal; detail?: Detail; why: string };

// ---------------------------------------------------------------------------------------------------------------
// Caps of the accepted form (as documented)

export const CAPS = {
  contentStreams: 16,
  encodedContentBytes: 262_144,
  decodedContentBytes: 65_536,
  operators: 64,
  qDepth: 8,
  maxSide: 20_000,
  maxPixels: 40_000_000,
  edgeTolerancePt: 1,
  // The page: every number of a box within -14,400 to 14,400; the sides of the media box and of the crop box 3 to
  // 14,400 (ISO 32000-1, annex C). poppler cannot make the bitmap of a much larger page, and drops an image of
  // almost no area, which a page under 3 pt could hold within the 1 pt of the edges.
  boxReach: 14_400,
  leastSide: 3,
  // The content: no number of a `cm` or a clip rectangle beyond 100,000 either way; after each `cm` both scales
  // from 1/100,000 to 100,000 in size and the move within 100,000. pdf.js and poppler round a written number
  // differently in its last places; this keeps what they make of the matrices together.
  matrixReach: 100_000,
  numberChars: 32,
  nameChars: 127,
} as const;

// Limits of the oracle's own reader (beyond them: ORACLE_UNSURE).
const READER = {
  maxBytes: 64 * 1024 * 1024,
  maxObjects: 100_000,
  maxNesting: 64,
  maxRefHops: 16,
  maxTreeDepth: 32,
  maxPages: 10_000,
};

class Stop extends Error {
  reason: Refusal;
  detail: Detail | undefined;
  why: string;
  constructor(reason: Refusal, why: string, detail?: Detail) {
    super(`${reason}${detail ? `/${detail}` : ''}: ${why}`);
    this.reason = reason;
    this.detail = detail;
    this.why = why;
  }
}

/** A reason without a detail. */
function stop(reason: Exclude<Refusal, 'OTHER_CONTENT' | 'NOT_WHOLE_PAGE' | 'UNSUPPORTED_FILTER'>, why: string): never {
  throw new Stop(reason, why);
}
type OtherDetail = 'page-keys' | 'annotations' | 'content-filter' | 'content-limits' | 'text' | 'images' | 'paint' |
  'operators';
function other(detail: OtherDetail, why: string): never {
  throw new Stop('OTHER_CONTENT', why, detail);
}
function notWhole(detail: 'crop-box' | 'placement' | 'clip', why: string): never {
  throw new Stop('NOT_WHOLE_PAGE', why, detail);
}
function unsure(why: string): never {
  throw new Stop('ORACLE_UNSURE', why);
}

// ---------------------------------------------------------------------------------------------------------------
// Values

type Value =
  | { t: 'num'; v: number; int: boolean }
  | { t: 'name'; v: string }
  | { t: 'str' }
  | { t: 'bool'; v: boolean }
  | { t: 'null' }
  | { t: 'ref'; num: number; gen: number }
  | { t: 'arr'; v: Value[] }
  | { t: 'dict'; v: Map<string, Value>; dupKey: boolean };

interface Stream {
  dataStart: number;
  /** `dataStart + /Length` */
  dataEnd: number;
}

interface ObjDef {
  num: number;
  gen: number;
  start: number; // the first digit of the header
  end: number; // just past `endobj`
  value: Value;
  stream: Stream | null;
  dupKey: boolean; // a repeated key in any dictionary of the object
  badExtent: boolean; // /Length is neither the data nor the data plus one end of line
  wrongLength: boolean; // a /Length written in the dictionary that does not lead to `endstream` at all
}

// Byte classes. The PDF white-space characters; VT (0x0B) is deliberately not one: readers differ on it, and any
// byte the oracle cannot classify makes it unsure.
const isWs = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelim = (c: number): boolean =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d ||
  c === 0x2f || c === 0x25;
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isEol = (c: number): boolean => c === 0x0a || c === 0x0d;

const latin1 = (b: Uint8Array, s: number, e: number): string =>
  Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1', Math.max(0, s), Math.min(b.length, e));

const STRICT_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

// ---------------------------------------------------------------------------------------------------------------
// The object parser: strict. Anything outside plain PDF syntax is ORACLE_UNSURE.

class Parser {
  b: Uint8Array;
  pos: number;
  dupKey = false;
  constructor(b: Uint8Array, pos: number) {
    this.b = b;
    this.pos = pos;
  }

  skipWsAndComments(): void {
    const b = this.b;
    for (;;) {
      if (this.pos >= b.length) return;
      const c = b[this.pos];
      if (c === 0x0b) unsure('vertical tab between tokens');
      if (isWs(c)) {
        this.pos++;
        continue;
      }
      if (c === 0x25) {
        while (this.pos < b.length && !isEol(b[this.pos])) this.pos++;
        continue;
      }
      return;
    }
  }

  /** A run of regular characters at the current position. */
  word(): string {
    const b = this.b;
    const s = this.pos;
    while (this.pos < b.length && !isWs(b[this.pos]) && !isDelim(b[this.pos]) && b[this.pos] !== 0x0b) this.pos++;
    return latin1(b, s, this.pos);
  }

  value(depth: number): Value {
    if (depth > READER.maxNesting) unsure('nesting');
    this.skipWsAndComments();
    const b = this.b;
    if (this.pos >= b.length) unsure('end of file inside a value');
    const c = b[this.pos];
    if (c === 0x2f) return this.name();
    if (c === 0x28) return this.literalString();
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) return this.dict(depth);
      return this.hexString();
    }
    if (c === 0x5b) {
      this.pos++;
      const items: Value[] = [];
      for (;;) {
        this.skipWsAndComments();
        if (this.pos >= b.length) unsure('unterminated array');
        if (b[this.pos] === 0x5d) {
          this.pos++;
          return { t: 'arr', v: items };
        }
        items.push(this.value(depth + 1));
      }
    }
    if (isDelim(c)) unsure('unexpected delimiter');
    const w = this.word();
    if (w === 'true') return { t: 'bool', v: true };
    if (w === 'false') return { t: 'bool', v: false };
    if (w === 'null') return { t: 'null' };
    if (!STRICT_NUMBER.test(w) || w.length > 64) unsure('a word that is not a number or keyword');
    const n = Number(w);
    if (!Number.isFinite(n)) unsure('number');
    const isInt = /^[+-]?\d+$/.test(w);
    // `n g R`: two unsigned integers then R.
    if (isInt && /^\d+$/.test(w)) {
      const save = this.pos;
      this.skipWsAndComments();
      const s2 = this.pos;
      const w2 = this.word();
      if (/^\d+$/.test(w2) && this.pos > s2) {
        this.skipWsAndComments();
        const s3 = this.pos;
        const w3 = this.word();
        if (w3 === 'R' && this.pos > s3) {
          const num = Number(w), gen = Number(w2);
          if (!Number.isSafeInteger(num) || !Number.isSafeInteger(gen)) unsure('reference number');
          return { t: 'ref', num, gen };
        }
      }
      this.pos = save;
    }
    return { t: 'num', v: n, int: isInt };
  }

  name(): Value {
    this.pos++; // '/'
    const s = this.pos;
    const w = this.word();
    if (w.includes('#')) unsure('escaped name');
    for (let i = s; i < this.pos; i++) if (this.b[i] < 0x21 || this.b[i] > 0x7e) unsure('name byte');
    return { t: 'name', v: w };
  }

  literalString(): Value {
    const b = this.b;
    this.pos++;
    let depth = 1;
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 0x5c) {
        this.pos++;
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) return { t: 'str' };
    }
    return unsure('unterminated string');
  }

  hexString(): Value {
    const b = this.b;
    this.pos++;
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 0x3e) return { t: 'str' };
      const hex = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
      if (!hex && !isWs(c)) unsure('hex string byte');
    }
    return unsure('unterminated hex string');
  }

  dict(depth: number): Value {
    const b = this.b;
    this.pos += 2;
    const m = new Map<string, Value>();
    let dup = false;
    for (;;) {
      this.skipWsAndComments();
      if (this.pos >= b.length) unsure('unterminated dictionary');
      if (b[this.pos] === 0x3e) {
        if (b[this.pos + 1] !== 0x3e) unsure('dictionary end');
        this.pos += 2;
        if (dup) this.dupKey = true;
        return { t: 'dict', v: m, dupKey: dup };
      }
      if (b[this.pos] !== 0x2f) unsure('dictionary key is not a name');
      const k = this.name();
      this.skipWsAndComments();
      if (b[this.pos] === 0x3e && b[this.pos + 1] === 0x3e) unsure('key without a value');
      const v = this.value(depth + 1);
      const key = (k as { v: string }).v;
      if (m.has(key)) dup = true;
      m.set(key, v);
    }
  }

  expectKeyword(k: string): void {
    this.skipWsAndComments();
    const s = this.pos;
    const w = this.word();
    if (w !== k || this.pos === s) unsure(`expected ${k}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The file

interface XrefEntry {
  offset: number;
  gen: number;
  inUse: boolean;
}

class Doc {
  b: Uint8Array;
  xref = new Map<number, XrefEntry>();
  objs = new Map<number, ObjDef>();
  trailer: Map<string, Value> = new Map();
  xrefOffset = 0;
  /** Just past `%%EOF` and its end of line. */
  afterEof = 0;
  /** Object numbers this call has read. */
  read = new Set<number>();
  /** Set when the file has more than one revision: every classic trailer dictionary found. */
  revisions: Map<string, Value>[] | null = null;

  constructor(b: Uint8Array) {
    this.b = b;
  }

  // Header, startxref, the one cross-reference table and the trailer.
  readStructure(): void {
    const b = this.b;
    if (b.length > READER.maxBytes) unsure('file larger than the oracle reads');
    if (latin1(b, 0, 5) !== '%PDF-' || !/^1\.[0-7]$/.test(latin1(b, 5, 8)) || !isEol(b[8])) unsure('header');
    const text = latin1(b, 0, b.length); // latin1 keeps one char per byte; offsets are byte offsets
    const count = (k: string): number => text.split(k).length - 1;
    const nStart = count('startxref');
    if (nStart > 1 || count('trailer') > 1 || count('xref') - nStart > 1 || count('%%EOF') > 1) {
      this.readRevisions(text);
      return;
    }
    if (nStart !== 1) unsure('no startxref');
    if (count('trailer') !== 1) unsure('not exactly one trailer keyword');
    if (count('xref') !== 2) unsure('stray xref keyword'); // the table's and the one inside startxref
    if (count('%%EOF') !== 1) unsure('not exactly one %%EOF');

    const sx = text.lastIndexOf('startxref');
    const tail = /^startxref(\r\n|\r|\n)(\d+)(\r\n|\r|\n)%%EOF(\r\n|\r|\n)?/.exec(text.slice(sx));
    if (!tail) unsure('the end of the file is not startxref, offset and %%EOF');
    this.xrefOffset = Number(tail![2]);
    this.afterEof = sx + tail![0].length;

    const p = this.xrefOffset;
    if (text.slice(p, p + 4) !== 'xref' || !isEol(b[p + 4])) unsure('startxref does not point at a table');
    let pos = p + 4;
    const eol = (): void => {
      if (b[pos] === 0x0d && b[pos + 1] === 0x0a) pos += 2;
      else if (isEol(b[pos])) pos++;
      else unsure('cross-reference table line end');
    };
    eol();
    for (;;) {
      const m = /^(\d+) (\d+) ?/.exec(text.slice(pos, pos + 40));
      if (!m) break;
      const first = Number(m[1]), n = Number(m[2]);
      pos += m[0].length;
      eol();
      if (n > READER.maxObjects || first + n > READER.maxObjects) unsure('too many entries');
      for (let i = 0; i < n; i++) {
        const e = /^(\d{10}) (\d{5}) ([nf])( \r| \n|\r\n)/.exec(text.slice(pos, pos + 20));
        if (!e) unsure('cross-reference entry');
        const num = first + i;
        if (this.xref.has(num)) unsure('object listed twice in the table');
        this.xref.set(num, { offset: Number(e![1]), gen: Number(e![2]), inUse: e![3] === 'n' });
        pos += 20;
      }
    }
    const tr = /^trailer(\r\n|\r|\n| )?/.exec(text.slice(pos, pos + 9));
    if (!tr) unsure('trailer keyword after the table');
    const tp = new Parser(b, pos + 7);
    const tv = tp.value(0);
    if (tv.t !== 'dict' || tv.dupKey) unsure('trailer dictionary');
    this.trailer = (tv as { v: Map<string, Value> }).v;
    tp.skipWsAndComments();
    if (tp.pos !== sx) unsure('bytes between the trailer and startxref');
  }

  /**
   * More than one revision (an incremental update, or a linearized file's two sections). The oracle does not
   * read such a file; it only finds every classic trailer, so that step 3 (/Encrypt in any of them) can come
   * before step 4's 'revisions'. Each `xref` table must pair with a `trailer`, or the oracle is unsure (a
   * cross-reference stream, or stray keywords).
   */
  readRevisions(text: string): void {
    const trailers: Map<string, Value>[] = [];
    for (const m of text.matchAll(/(?:^|[\r\n])trailer(?:\r\n|\r|\n| )*(?=<<)/g)) {
      const p = new Parser(this.b, m.index + m[0].length);
      const v = p.value(0);
      if (v.t !== 'dict') unsure('a trailer that is not a dictionary');
      trailers.push((v as { v: Map<string, Value> }).v);
    }
    const tables = [...text.matchAll(/(?:^|[\r\n])xref(?:\r\n|\r|\n)/g)].length;
    if (!trailers.length) unsure('several revisions without a classic trailer');
    if (tables !== trailers.length) unsure('cross-reference tables and trailers do not pair');
    if (trailers.length < 2 && !trailers[0].has('Prev')) unsure('stray startxref, trailer, xref or %%EOF keywords');
    this.revisions = trailers;
  }

  /** Step 3: /Encrypt in the trailer (any trailer, when there are several). */
  checkEncrypt(): void {
    for (const t of this.revisions ?? [this.trailer]) {
      if (t.has('Encrypt')) stop('ENCRYPTED', 'the trailer has /Encrypt');
    }
  }

  /** Step 4, first: more than one revision. */
  checkRevisions(): void {
    // A linearized file: its first object, within the first 1,024 bytes, is a dictionary holding /Linearized
    // (ISO 32000-1, Annex F). Refused by name, before the general revision rule (a linearized file also has two
    // cross-reference sections).
    const head = Buffer.from(this.b.subarray(0, 1024)).toString('latin1');
    if (/^%PDF-[^\r\n]*[\r\n]+(?:%[^\r\n]*[\r\n]+)*\s*\d+\s+\d+\s+obj\s*<<[\s\S]*?\/Linearized\b/.test(head)) {
      throw new Stop('NOT_SINGLE_READING', 'a linearized file', 'linearized');
    }
    if (this.revisions || this.trailer.has('Prev')) {
      throw new Stop('NOT_SINGLE_READING', 'more than one revision', 'revisions');
    }
  }

  // Every in-use entry points at its object; the objects and the table tile the file with nothing between them
  // but white space and comments, so there is no other definition anywhere (no shadowed, hidden or unlisted
  // object) and nothing a repairing reader could find.
  readObjects(): void {
    const t = this.trailer;
    if (t.has('XRefStm')) unsure('trailer /XRefStm');
    const size = t.get('Size');
    let maxNum = -1;
    for (const k of this.xref.keys()) maxNum = Math.max(maxNum, k);
    if (!size || size.t !== 'num' || !size.int || size.v !== maxNum + 1) unsure('/Size');
    const z = this.xref.get(0);
    if (!z || z.inUse) unsure('entry 0');
    for (let i = 0; i <= maxNum; i++) if (!this.xref.has(i)) unsure('a gap in the table');

    for (const [num, e] of this.xref) if (e.inUse) this.parseObject(num, e);
    // A stream length that is wrong anywhere in the file: the file had to be repaired to be read.
    for (const d of this.objs.values()) if (d.wrongLength) stop('NOT_SINGLE_READING', 'a stream whose /Length does not lead to endstream');

    // The tiling.
    const defs = [...this.objs.values()].sort((a, c) => a.start - c.start);
    let pos = this.headerEnd();
    for (const d of defs) {
      this.gap(pos, d.start);
      pos = d.end;
    }
    this.gap(pos, this.xrefOffset);
    // After %%EOF: white space only; an object there is a further definition, anything else unsure.
    this.gap(this.afterEof, this.b.length);
    if (defs.length && defs[defs.length - 1].start > this.xrefOffset) unsure('an object after the table');

    this.scanKeywords(defs);
  }

  headerEnd(): number {
    const b = this.b;
    let p = 8;
    if (b[p] === 0x0d && b[p + 1] === 0x0a) p += 2;
    else p++;
    return p;
  }

  /** Between definitions: only white space and comments. */
  gap(s: number, e: number): void {
    const b = this.b;
    if (e < s) unsure('objects overlap');
    let p = s;
    while (p < e) {
      const c = b[p];
      if (isWs(c)) {
        p++;
        continue;
      }
      if (c === 0x25) {
        while (p < e && !isEol(b[p])) p++;
        continue;
      }
      // Something else between the listed objects. A complete object header there is a second, unlisted
      // definition: the file has more than one reading. Anything else, the oracle cannot judge.
      if (/(^|[\s])\d+[\s]+\d+[\s]+obj/.test(latin1(b, p, Math.min(e, p + 4096)))) {
        stop('NOT_SINGLE_READING', 'an object definition the cross-reference table does not list');
      }
      unsure('unexpected bytes between objects');
    }
  }

  parseObject(num: number, e: XrefEntry): ObjDef {
    const have = this.objs.get(num);
    if (have) return have;
    if (this.objs.size > READER.maxObjects) unsure('too many objects');
    const b = this.b;
    const s = e.offset;
    if (s < 9 || s >= this.xrefOffset) unsure('an offset outside the body');
    const head = /^(\d+) (\d+) obj/.exec(latin1(b, s, Math.min(b.length, s + 40)));
    if (!head || Number(head[1]) !== num || Number(head[2]) !== e.gen) unsure('the header at the offset');
    if (s > 0 && !isEol(b[s - 1]) && !isWs(b[s - 1])) unsure('header not after white space');
    const p = new Parser(b, s + head![0].length);
    if (!isWs(b[p.pos]) && !isDelim(b[p.pos])) unsure('header end');
    const value = p.value(0);
    p.skipWsAndComments();
    let stream: Stream | null = null;
    let badExtent = false;
    let wrongLength = false;
    const after = latin1(b, p.pos, Math.min(b.length, p.pos + 9));
    if (after.startsWith('stream')) {
      if (value.t !== 'dict') unsure('stream without a dictionary');
      const d = (value as { v: Map<string, Value> }).v;
      let q = p.pos + 6;
      if (b[q] === 0x0d && b[q + 1] === 0x0a) q += 2;
      else if (b[q] === 0x0a) q++;
      else unsure('stream keyword end of line');
      if (d.has('F') || d.has('FFilter') || d.has('FDecodeParms')) unsure('external stream data');
      const lenV = d.get('Length');
      let len: number;
      if (lenV && lenV.t === 'num' && lenV.int) len = lenV.v;
      else if (lenV && lenV.t === 'ref') {
        const le = this.xref.get(lenV.num);
        if (!le || !le.inUse || le.gen !== lenV.gen) return unsure('/Length leads nowhere');
        const lo = this.parseObject(lenV.num, le);
        if (lo.stream || lo.value.t !== 'num' || !lo.value.int) return unsure('/Length object');
        len = lo.value.v;
      } else return unsure('/Length');
      if (len < 0 || q + len > b.length) unsure('/Length outside the file');
      const dataEnd = q + len;
      // After the data: at most one end of line, then endstream, then endobj.
      let r = dataEnd;
      if (b[r] === 0x0d && b[r + 1] === 0x0a) r += 2;
      else if (isEol(b[r])) r++;
      if (latin1(b, r, r + 9) !== 'endstream') {
        // The data is not what /Length says: the stream has more than one reading. Its real end is the first
        // endstream after the data starts (if any other spelling could also end it, the oracle is unsure).
        const idx = Buffer.from(b.buffer, b.byteOffset, b.byteLength).indexOf('endstream', q, 'latin1');
        if (idx < 0) unsure('a stream without endstream');
        if (/endst(eam|rea)/.test(latin1(b, q, idx))) unsure('an end-of-stream word inside stream data');
        badExtent = true;
        // A /Length written in the dictionary that does not lead to `endstream` even past white space: a reader
        // has to look for the end of the data, so the file as a whole had to be repaired (step 4), whether or
        // not the stream is read. (With more than one end of line before `endstream`, or a /Length by
        // reference, only the stream's own extent is in doubt: step 6, when it is read.)
        if (lenV.t === 'num') {
          let w = dataEnd;
          while (w < b.length && isWs(b[w])) w++;
          if (b[w] === 0x25) unsure('a comment after stream data');
          if (latin1(b, w, w + 9) !== 'endstream' || (w + 9 < b.length && !isWs(b[w + 9]) && !isDelim(b[w + 9]))) wrongLength = true;
        }
        p.pos = idx + 9;
        stream = { dataStart: q, dataEnd: idx };
      } else {
        // Any spelling of an end of stream inside the data could give a reader another extent.
        const inner = latin1(b, q, dataEnd);
        if (/endst(ream|eam|rea)/.test(inner)) unsure('an end-of-stream word inside stream data');
        p.pos = r + 9;
        stream = { dataStart: q, dataEnd };
      }
    }
    p.expectKeyword('endobj');
    const def: ObjDef = { num, gen: e.gen, start: s, end: p.pos, value, stream, dupKey: p.dupKey, badExtent, wrongLength };
    this.objs.set(num, def);
    return def;
  }

  // Every `obj` in the file that is not an accounted header or `endobj`, if a reader could take it for a header
  // (a number before it, or a comment in the way), means a hidden definition the oracle cannot rule out.
  scanKeywords(defs: ObjDef[]): void {
    const b = this.b;
    const known = new Set<number>();
    for (const d of defs) {
      const head = /^\d+ \d+ /.exec(latin1(b, d.start, d.start + 40))!;
      known.add(d.start + head[0].length);
      known.add(d.end - 3); // the obj of endobj
    }
    for (let i = 0; i + 3 <= b.length; i++) {
      if (b[i] !== 0x6f || b[i + 1] !== 0x62 || b[i + 2] !== 0x6a) continue;
      if (known.has(i)) continue;
      if (i >= 3 && latin1(b, i - 3, i) === 'end') continue;
      if (this.afterNumber(i, 0)) unsure('an obj keyword a reader could put after a number');
    }
  }

  /**
   * Whether some reading of the bytes before `at` puts a number right before it: skipping white space backwards,
   * and, where that crosses a line end, also skipping a comment that starts at any `%` of the line before.
   */
  afterNumber(at: number, depth: number): boolean {
    const b = this.b;
    let k = at - 1;
    let crossed = false;
    while (k >= 0 && (isWs(b[k]) || b[k] === 0x0b)) {
      if (isEol(b[k])) crossed = true;
      k--;
    }
    if (k < 0) return false;
    if (isDigit(b[k])) return true;
    if (!crossed || depth >= 4) return false;
    let ls = k;
    while (ls >= 0 && !isEol(b[ls])) ls--;
    for (let m = ls + 1; m <= k; m++) if (b[m] === 0x25 && this.afterNumber(m, depth + 1)) return true;
    return false;
  }

  // -- reading values on the call's path ------------------------------------------------------------------------

  /**
   * The object definition for a reference. `strict` (step 6): an object this call reads, checked at the moment
   * it is read: a repeated key or a wrong /Length is NOT_SINGLE_READING. Not strict: an object only walked over
   * (the page tree's other nodes while the page is looked for), whose anomalies are judged at the end (unsure).
   * A reference that leads nowhere is NOT_SINGLE_READING either way.
   */
  def(r: { num: number; gen: number }, strict = true): ObjDef {
    const e = this.xref.get(r.num);
    if (!e || !e.inUse || e.gen !== r.gen) stop('NOT_SINGLE_READING', 'a reference that leads nowhere');
    const d = this.objs.get(r.num)!;
    if (!strict) return d;
    if (d.dupKey) stop('NOT_SINGLE_READING', 'a dictionary that repeats a key');
    if (d.badExtent) stop('NOT_SINGLE_READING', '/Length is neither the data nor the data plus one end of line');
    this.read.add(r.num);
    if (d.stream && d.value.t === 'dict') {
      const len = d.value.v.get('Length');
      if (len && len.t === 'ref') this.read.add(len.num);
    }
    return d;
  }

  resolve(v: Value | undefined, strict = true): Value | undefined {
    let hops = 0;
    while (v && v.t === 'ref') {
      if (++hops > READER.maxRefHops) unsure('reference chain');
      const d = this.def(v, strict);
      if (d.stream) unsure('a stream where a direct value was expected');
      v = d.value;
    }
    return v;
  }

  dictOf(v: Value | undefined, strict = true): Map<string, Value> | undefined {
    const r = this.resolve(v, strict);
    return r && r.t === 'dict' ? r.v : undefined;
  }

  /** A reference to a stream object; the stream's dictionary and data. */
  streamOf(v: Value | undefined): { dict: Map<string, Value>; stream: Stream; num: number } | null {
    if (!v || v.t !== 'ref') return null;
    const d = this.def(v);
    if (!d.stream || d.value.t !== 'dict') return null;
    return { dict: d.value.v, stream: d.stream, num: d.num };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The page

const PAGE_KEYS = new Set([
  'Type', 'Parent', 'Resources', 'Contents', 'MediaBox', 'CropBox', 'Rotate', 'Thumb', 'BleedBox', 'TrimBox',
  'ArtBox', 'Group', 'StructParents', 'Tabs', 'Metadata', 'PieceInfo', 'LastModified', 'ID', 'PZ', 'B', 'Dur',
  'Trans', 'Annots', 'UserUnit',
]);
const IMAGE_KEYS = new Set([
  'Type', 'Subtype', 'Width', 'Height', 'BitsPerComponent', 'ColorSpace', 'Filter', 'DecodeParms', 'Length',
  'Interpolate', 'Intent', 'Name', 'Metadata',
]);
const MASK_KEYS = new Set([
  'Type', 'Subtype', 'Width', 'Height', 'BitsPerComponent', 'ImageMask', 'Filter', 'DecodeParms', 'Length',
  'Interpolate', 'Intent', 'Name', 'Metadata',
]);
const MASK_FILTERS = new Set([
  'ASCIIHexDecode', 'ASCII85Decode', 'LZWDecode', 'FlateDecode', 'RunLengthDecode', 'CCITTFaxDecode',
  'JBIG2Decode', 'DCTDecode', 'JPXDecode',
]);
const INTENTS = new Set(['AbsoluteColorimetric', 'RelativeColorimetric', 'Saturation', 'Perceptual']);

interface Inherited {
  mediaBox?: Value;
  cropBox?: Value;
  rotate?: Value;
  resources?: Value;
}


interface Leaf {
  page: Map<string, Value>;
  inh: Inherited;
  /** The page tree nodes from the root to this page, the page last. */
  path: { num: number; gen: number }[];
}

/**
 * Step 5. The tree is walked without the step-6 checks (an object only walked over is not one "this call
 * reads"); the catalog and the nodes on the page's path are checked afterwards, in step 6.
 */
function findPage(doc: Doc, pageIndex: number): { catalog: { num: number; gen: number }; leaf: Leaf | null; badParent: Set<number>; irregular: string[] } {
  const root = doc.trailer.get('Root');
  if (!root || root.t !== 'ref') return unsure('/Root');
  const cat = doc.dictOf(root, false);
  if (!cat) return unsure('catalog');
  const typ = cat.get('Type');
  if (!typ || typ.t !== 'name' || typ.v !== 'Catalog') unsure('catalog /Type');
  const pagesRef = cat.get('Pages');
  if (!pagesRef || pagesRef.t !== 'ref') return unsure('/Pages');

  const leaves: Leaf[] = [];
  const seen = new Set<number>();
  const open = new Set<number>();
  const badParent = new Set<number>();
  // What makes the tree one that readers number differently (see `decide`): each is a rule of its own.
  const irregular: string[] = [];
  const walk = (ref: { num: number; gen: number }, parent: { num: number; gen: number } | null, inh: Inherited, depth: number,
    path: { num: number; gen: number }[]): number => {
    if (depth > READER.maxTreeDepth) unsure('page tree depth');
    if (open.has(ref.num)) unsure('page tree loop');
    // A node reached a second time (a page listed twice, a node under two parents): pdf.js refuses the second
    // visit as a loop, other readers count the page again.
    if (seen.has(ref.num)) {
      irregular.push('a node reached twice');
      return 1;
    }
    seen.add(ref.num);
    // A kid that is a stream or no dictionary at all is no node: readers skip it, take it for a page, or give up.
    const def = doc.def(ref, false);
    if (def.stream || def.value.t !== 'dict') {
      irregular.push('a kid that is no dictionary');
      return 0;
    }
    const node = def.value.v;
    const par = node.get('Parent');
    // Readers inherit through /Parent; the walk comes through /Kids. A node whose /Parent is not a reference to
    // the node it was reached from (the root: any /Parent at all) is noted, and judged in step 6 if the page's
    // way goes through it.
    if (parent === null ? par !== undefined : !par || par.t !== 'ref' || par.num !== parent.num || par.gen !== parent.gen) {
      badParent.add(ref.num);
    }
    const here: Inherited = {
      mediaBox: node.get('MediaBox') ?? inh.mediaBox,
      cropBox: node.get('CropBox') ?? inh.cropBox,
      rotate: node.get('Rotate') ?? inh.rotate,
      resources: node.get('Resources') ?? inh.resources,
    };
    const herePath = [...path, ref];
    const t = node.get('Type');
    if (t && t.t === 'name' && t.v === 'Page') {
      // pdf.js and poppler take a node typed /Page for a page whatever else it holds; a reader that goes by
      // /Kids walks on into it.
      if (node.has('Kids')) irregular.push('a page with /Kids');
      if (leaves.length >= READER.maxPages) unsure('too many pages');
      leaves.push({ page: node, inh: here, path: herePath });
      return 1;
    }
    // Not typed /Page: pdf.js and poppler take it for a page when it has no /Kids, and for a node when it has;
    // readers that go by /Type do otherwise. Only /Type /Pages with a /Kids array is a node for all.
    const kids = node.has('Kids') ? doc.resolve(node.get('Kids'), false) : undefined;
    if (!t || t.t !== 'name' || t.v !== 'Pages' || !kids || kids.t !== 'arr') {
      irregular.push('a node that is neither a /Page nor a /Pages with /Kids');
      return node.has('Kids') ? 0 : 1;
    }
    open.add(ref.num);
    let n = 0;
    for (const k of kids.v) {
      // A kid written in the array: pdf.js reads a page written there, poppler wants a reference.
      if (k.t !== 'ref') {
        irregular.push('a kid that is not a reference');
        continue;
      }
      n += walk(k as { num: number; gen: number }, ref, here, depth + 1, herePath);
    }
    open.delete(ref.num);
    // pdf.js finds page N by the /Count of the nodes it passes (a subtree whose count ends before N is skipped
    // unread); poppler takes the number of pages from the root's /Count. A /Count that is not the number of pages
    // below the node, written in the node as a whole number, gives readers different pages.
    const cnt = node.get('Count');
    if (!cnt || cnt.t !== 'num' || !cnt.int || cnt.v !== n) irregular.push('/Count is not the number of pages below');
    return n;
  };
  walk(pagesRef as { num: number; gen: number }, null, {}, 0, []);
  return { catalog: root as { num: number; gen: number }, leaf: leaves[pageIndex] ?? null, badParent, irregular };
}

type Rect = [number, number, number, number]; // x0 y0 x1 y1, normalised

function box(doc: Doc, v: Value | undefined): Rect | null {
  const a = doc.resolve(v);
  if (!a || a.t !== 'arr' || a.v.length !== 4) return null;
  const n: number[] = [];
  for (const x of a.v) {
    const r = doc.resolve(x);
    if (!r || r.t !== 'num' || !(r.v >= -CAPS.boxReach && r.v <= CAPS.boxReach)) return null;
    n.push(r.v);
  }
  return [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
}

/** Whether both sides of `r` are from 3 to 14,400 pt long. */
function pageSized(r: Rect): boolean {
  const w = r[2] - r[0], h = r[3] - r[1];
  return w >= CAPS.leastSide && h >= CAPS.leastSide && w <= CAPS.boxReach && h <= CAPS.boxReach;
}

const near = (a: Rect, c: Rect, tol: number): boolean =>
  Math.abs(a[0] - c[0]) <= tol && Math.abs(a[1] - c[1]) <= tol && Math.abs(a[2] - c[2]) <= tol &&
  Math.abs(a[3] - c[3]) <= tol;

// Floating-point slack for "contains exactly": far below any 1/72 inch a file can mean.
const EPS = 1e-6;
const contains = (outer: Rect, inner: Rect): boolean =>
  outer[0] <= inner[0] + EPS && outer[1] <= inner[1] + EPS && outer[2] >= inner[2] - EPS &&
  outer[3] >= inner[3] - EPS;

// ---------------------------------------------------------------------------------------------------------------
// Content streams (step 9)

interface Part {
  start: number;
  end: number;
  dict: Map<string, Value>;
}

/**
 * Step 9: absent or empty is NO_IMAGE; then the number of parts (more than 16:
 * 'content-limits'); then each part in order: it is read (step 6), its filter rule ('content-filter'), then the
 * byte caps over the parts so far ('content-limits': encoded, then decoded). No stream at all is NO_IMAGE; an
 * array that mixes streams and other values is ORACLE_UNSURE.
 */
function readContents(doc: Doc, v: Value | undefined): Uint8Array[] {
  if (v === undefined || v.t === 'null') stop('NO_IMAGE', 'no /Contents');
  let refs: Value[];
  if (v.t === 'ref') {
    const d = doc.def(v);
    if (d.stream) refs = [v];
    else if (d.value.t === 'arr') refs = d.value.v;
    else return stop('NO_IMAGE', '/Contents is neither a stream nor an array');
  } else if (v.t === 'arr') refs = v.v;
  else return stop('NO_IMAGE', '/Contents is neither a stream nor an array');
  if (refs.length > CAPS.contentStreams) other('content-limits', 'more than 16 content streams');

  const out: Uint8Array[] = [];
  let nonStream = 0;
  let encoded = 0;
  let decoded = 0;
  for (const r of refs) {
    const s = doc.streamOf(r);
    if (!s) {
      if (out.length) unsure('a /Contents array mixing streams and other values');
      nonStream++;
      continue;
    }
    if (nonStream) unsure('a /Contents array mixing streams and other values');
    const p: Part = { start: s.stream.dataStart, end: s.stream.dataEnd, dict: s.dict };
    // The filter rule.
    if (p.dict.get('DecodeParms') !== undefined) other('content-filter', '/DecodeParms on a content stream');
    const f = doc.resolve(p.dict.get('Filter'));
    let filter: string | null;
    if (f === undefined || f.t === 'null') filter = null;
    else if (f.t === 'name') filter = f.v;
    else if (f.t === 'arr' && f.v.length === 1 && f.v[0].t === 'name') filter = f.v[0].v;
    else if (f.t === 'arr' && f.v.length === 0) filter = null;
    else return other('content-filter', 'a content filter that is not one /FlateDecode');
    if (filter !== null && filter !== 'FlateDecode') other('content-filter', 'a content filter that is not one /FlateDecode');
    // The byte caps.
    encoded += p.end - p.start;
    if (encoded > CAPS.encodedContentBytes) other('content-limits', 'encoded content over 262,144 bytes');
    const raw = doc.b.subarray(p.start, p.end);
    let d: Uint8Array;
    if (filter === null) d = raw;
    else {
      const room = CAPS.decodedContentBytes - decoded;
      // The compressed data must be exactly one whole zlib stream. Readers differ on anything else: zlib's own
      // tools stop at the end of the stream and ignore what follows, others read on or give up; a stream that is
      // cut off gives some of its data to one reader and none to another. Both are damage: the call rejects.
      let used: number;
      try {
        const got = inflateSync(raw, { maxOutputLength: Math.max(1, room), info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        d = got.buffer;
        used = got.engine.bytesWritten;
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
          return other('content-limits', 'decoded content over 65,536 bytes');
        }
        return stop('DAMAGED', 'content that is not one whole zlib stream');
      }
      if (d.length > room) return other('content-limits', 'decoded content over 65,536 bytes');
      // After the stream, at most the one end of line a /Length takes in when it counts the line end before
      // `endstream` (writers do that; every reader stops at the end of the zlib stream or skips white space).
      const tail = latin1(raw, used, raw.length);
      if (tail !== '' && tail !== '\n' && tail !== '\r' && tail !== '\r\n') stop('DAMAGED', 'bytes after the end of the content\'s zlib stream');
    }
    decoded += d.length;
    if (decoded > CAPS.decodedContentBytes) other('content-limits', 'decoded content over 65,536 bytes');
    out.push(d);
  }
  if (!out.length) stop('NO_IMAGE', '/Contents holds no stream');
  return out;
}

// The token table of step 10.
const OPS = new Set(['q', 'Q', 'cm', 'Do', 're', 'W', 'n', 'ri', 'g']);
const TEXT_OPS = new Set(['BT', 'ET', 'Tc', 'Tw', 'Tz', 'TL', 'Tf', 'Tr', 'Ts', 'Td', 'TD', 'Tm', 'T*', 'Tj', 'TJ', "'",
  '"', 'd0', 'd1']);
const INLINE_OPS = new Set(['BI', 'ID', 'EI']);
const PAINT_OPS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'm', 'l', 'c', 'v', 'y', 'h']);
const NAME_RE = /^[A-Za-z0-9._-]{1,127}$/;
const CNUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

type Tok =
  | { k: 'num'; v: number }
  | { k: 'name'; v: string }
  | { k: 'op'; v: string }
  /** A token outside the form, already classed by the table. */
  | { k: 'bad'; detail: 'text' | 'images' | 'paint' | 'operators'; why: string };

const regular = (c: number): boolean => !isWs(c) && !isDelim(c) && c !== 0x0b;

/**
 * The next token of a part from `i`, or null at the end of the part. Comments and white space are skipped; a
 * comment left open at the end of the last part ends there; in any other part it is a token outside the form.
 * Nothing past the returned token is looked at.
 */
function nextToken(d: Uint8Array, i: number, last: boolean): { tok: Tok; next: number } | null {
  for (;;) {
    if (i >= d.length) return null;
    const c = d[i];
    if (isWs(c)) {
      i++;
      continue;
    }
    if (c === 0x25) {
      while (i < d.length && !isEol(d[i])) i++;
      // A comment that runs to the end of a part that is not the last. Readers join the parts of /Contents
      // into one stream, some with a white-space byte between two parts and some with nothing: for the ones
      // that add nothing (and for any that add a space), the comment goes on into the next part and takes its
      // first tokens, up to that part's first end of line; for one that adds a line end, it does not. So it
      // is a token outside the form, whatever the next part begins with.
      if (i >= d.length && !last) {
        return { tok: { k: 'bad', detail: 'operators', why: 'a comment left open at the end of a part that is not the last' }, next: i };
      }
      continue;
    }
    break;
  }
  const c = d[i];
  if (c === 0x2f) {
    let j = i + 1;
    while (j < d.length && regular(d[j])) j++;
    const nm = latin1(d, i + 1, j);
    if (!NAME_RE.test(nm)) return { tok: { k: 'bad', detail: 'operators', why: 'a name outside the accepted form' }, next: j };
    return { tok: { k: 'name', v: nm }, next: j };
  }
  if (!regular(c)) {
    return { tok: { k: 'bad', detail: 'operators', why: 'a delimiter (string, array, dictionary) or a byte outside the accepted tokens' }, next: i + 1 };
  }
  let j = i;
  while (j < d.length && regular(d[j])) j++;
  const w = latin1(d, i, j);
  let tok: Tok;
  if (TEXT_OPS.has(w)) tok = { k: 'bad', detail: 'text', why: `the text operator ${w}` };
  else if (INLINE_OPS.has(w)) tok = { k: 'bad', detail: 'images', why: 'an inline image' };
  else if (PAINT_OPS.has(w)) tok = { k: 'bad', detail: 'paint', why: `the painting or path operator ${w}` };
  else if (OPS.has(w)) tok = { k: 'op', v: w };
  else if (CNUM_RE.test(w)) {
    tok = w.length > CAPS.numberChars
      ? { k: 'bad', detail: 'operators', why: 'a number longer than 32 characters' }
      : { k: 'num', v: Number(w) };
  } else tok = { k: 'bad', detail: 'operators', why: 'an operator or word outside the accepted form' };
  return { tok, next: j };
}

type M = [number, number, number, number, number, number];
const mul = (m: M, n: M): M => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

interface GState {
  ctm: M;
  /**
   * Every `cm` on the way to this CTM was a scale and a move with numbers inside the bounds, and left a CTM
   * inside them. False from the first `cm` that was not (a rotation or skew, also one taken back later; a number
   * too large; a scale too small) until the `Q` that restores an earlier state.
   */
  exact: boolean;
  clip: Rect | null; // null: no clip
  /** A clip in force was set under a CTM that is not exact, or from numbers beyond the bound. */
  clipSkewed: boolean;
}

const inReach = (v: number): boolean => v >= -CAPS.matrixReach && v <= CAPS.matrixReach;
const scaleInReach = (v: number): boolean => inReach(v) && Math.abs(v) * CAPS.matrixReach >= 1;

// ---------------------------------------------------------------------------------------------------------------
// The XObjects

const NAMED_FILTER_DETAILS = new Set(['JBIG2Decode', 'JPXDecode', 'CCITTFaxDecode', 'FlateDecode', 'LZWDecode',
  'RunLengthDecode']);

/** Step 12. */
function checkImageFilter(doc: Doc, dict: Map<string, Value>): void {
  const f = doc.resolve(dict.get('Filter'));
  let names: (string | null)[];
  if (f === undefined || f.t === 'null') names = [];
  else if (f.t === 'name') names = [f.v];
  else if (f.t === 'arr') {
    names = f.v.map((e) => {
      const r = doc.resolve(e);
      return r && r.t === 'name' ? r.v : null;
    });
  } else names = [null];
  if (names.length === 1 && names[0] === 'DCTDecode') return;
  let detail: Detail;
  if (names.length > 1) detail = names.includes('DCTDecode') ? 'filter-chain' : 'other';
  else if (names.length === 1 && names[0] !== null && NAMED_FILTER_DETAILS.has(names[0])) detail = names[0] as Detail;
  else detail = 'other';
  throw new Stop('UNSUPPORTED_FILTER', 'the image is not exactly one /DCTDecode', detail);
}

/**
 * The one frame header of JPEG data from `start` to `end`: its sample precision, height, width and number of
 * components. Null unless the data is SOI, then at most 64 segments before the scan header (SOS), which begins
 * within the first 65,536 bytes: tables, application data, comments, and exactly one frame header, SOF0 (baseline)
 * or SOF2 (progressive). pdf.js decodes the JPEG at its own size and scales the result to /Width and /Height;
 * poppler reads rows of /Width samples from data whose rows are as wide as the JPEG says. They show the same
 * picture only when the two sizes are equal. A second frame header is an error to libjpeg and replaces the first
 * in pdf.js.
 */
function jpegFrame(b: Uint8Array, start: number, end: number): { bits: number; height: number; width: number; components: number } | null {
  const limit = Math.min(end, start + 65_536);
  if (start + 2 > limit || b[start] !== 0xff || b[start + 1] !== 0xd8) return null;
  let at = start + 2;
  let frame: { bits: number; height: number; width: number; components: number } | null = null;
  for (let segments = 0; segments <= 64; segments++) {
    if (at + 4 > limit || b[at] !== 0xff) return null;
    const marker = b[at + 1];
    const length = b[at + 2] * 256 + b[at + 3];
    if (marker === 0xda) return frame;
    if (marker === 0xc0 || marker === 0xc2) {
      if (frame || at + 10 > limit) return null;
      const components = b[at + 9];
      if (length !== 8 + 3 * components) return null;
      frame = { bits: b[at + 4], height: b[at + 5] * 256 + b[at + 6], width: b[at + 7] * 256 + b[at + 8], components };
    } else {
      const table = marker === 0xdb || marker === 0xc4 || marker === 0xdd;
      if (!(table || (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) || length < 2) return null;
    }
    at += 2 + length;
  }
  return null;
}

/** Steps 12 to 14. */
function checkImage(doc: Doc, dict: Map<string, Value>, resources: Map<string, Value> | undefined): { width: number; height: number; components: 1 | 3;
  colorSpace: 'DeviceGray' | 'DeviceRGB' | 'ICCBased' } {
  checkImageFilter(doc, dict);
  for (const k of dict.keys()) if (!IMAGE_KEYS.has(k)) stop('UNSUPPORTED_IMAGE', 'an image key outside the list');
  if (dict.has('DecodeParms')) {
    const dp = doc.resolve(dict.get('DecodeParms'));
    if (!dp || dp.t !== 'dict' || dp.v.size !== 0) stop('UNSUPPORTED_IMAGE', '/DecodeParms on the image');
  }
  const bpc = doc.resolve(dict.get('BitsPerComponent'));
  if (!bpc || bpc.t !== 'num' || !bpc.int || bpc.v !== 8) stop('UNSUPPORTED_IMAGE', 'bits per component not 8');
  // The resources name no colour space at all: /DefaultGray, /DefaultRGB or /DefaultCMYK there replace a device
  // space for poppler (GfxState.cc, GfxColorSpace::parse) and for no part of pdf.js.
  if (resources?.has('ColorSpace')) stop('UNSUPPORTED_IMAGE', 'a /ColorSpace entry in the resources');
  const cs = doc.resolve(dict.get('ColorSpace'));
  let components: 1 | 3;
  let colorSpace: 'DeviceGray' | 'DeviceRGB' | 'ICCBased';
  if (cs && cs.t === 'name' && cs.v === 'DeviceGray') [components, colorSpace] = [1, 'DeviceGray'];
  else if (cs && cs.t === 'name' && cs.v === 'DeviceRGB') [components, colorSpace] = [3, 'DeviceRGB'];
  else if (cs && cs.t === 'arr' && cs.v.length === 2 && cs.v[0].t === 'name' && cs.v[0].v === 'ICCBased') {
    const icc = doc.streamOf(cs.v[1]);
    if (!icc) return stop('UNSUPPORTED_IMAGE', 'ICCBased without a stream');
    const n = icc.dict.get('N');
    if (!n || n.t !== 'num' || !n.int || (n.v !== 1 && n.v !== 3)) {
      return stop('UNSUPPORTED_IMAGE', 'ICCBased /N not a direct 1 or 3');
    }
    // The profile's own dictionary, closed: pdf.js without its ICC engine paints with a fitting /Alternate, poppler
    // with the profile when it reads it. Only the device space of as many components is an alternate that says nothing new.
    for (const k of icc.dict.keys()) {
      if (k !== 'N' && k !== 'Length' && k !== 'Filter' && k !== 'Alternate') stop('UNSUPPORTED_IMAGE', 'a key of the ICC profile outside the list');
    }
    const pf = icc.dict.get('Filter');
    if (pf !== undefined && !(pf.t === 'name' && pf.v === 'FlateDecode')) stop('UNSUPPORTED_IMAGE', 'a filter of the ICC profile other than /FlateDecode');
    const alt = icc.dict.get('Alternate');
    if (alt !== undefined && !(alt.t === 'name' && alt.v === (n.v === 1 ? 'DeviceGray' : 'DeviceRGB'))) {
      stop('UNSUPPORTED_IMAGE', 'an /Alternate of the ICC profile that is not its device space');
    }
    [components, colorSpace] = [n.v as 1 | 3, 'ICCBased'];
  } else return stop('UNSUPPORTED_IMAGE', 'a colour space outside the list');
  const w = dict.get('Width'), h = dict.get('Height');
  if (!w || w.t !== 'num' || !w.int || !h || h.t !== 'num' || !h.int) {
    return stop('UNSUPPORTED_IMAGE', '/Width or /Height not a direct integer');
  }
  if (w.v < 1 || h.v < 1 || w.v > CAPS.maxSide || h.v > CAPS.maxSide) stop('TOO_LARGE', 'a side outside 1 to 20,000');
  if (w.v * h.v > CAPS.maxPixels) stop('TOO_LARGE', 'more than 40,000,000 pixels');
  return { width: w.v, height: h.v, components, colorSpace };
}

/** Step 16 (the dictionary part). */
function checkMask(doc: Doc, dict: Map<string, Value>): OracleMask {
  for (const k of dict.keys()) if (!MASK_KEYS.has(k)) other('images', 'a mask key outside the list');
  const bpc = doc.resolve(dict.get('BitsPerComponent'));
  if (!bpc || bpc.t !== 'num' || !bpc.int || bpc.v !== 1) other('images', 'mask bits per component not 1');
  const f = doc.resolve(dict.get('Filter'));
  let filter: MaskFilter;
  if (f === undefined) filter = null;
  else {
    let nm: Value | undefined = f;
    if (f.t === 'arr') {
      if (f.v.length !== 1) return other('images', 'a mask filter chain');
      nm = doc.resolve(f.v[0]);
    }
    if (!nm || nm.t !== 'name' || !MASK_FILTERS.has(nm.v)) return other('images', 'a mask filter');
    filter = nm.v as MaskFilter;
  }
  // The filter's parameters: none or an empty dictionary; with /CCITTFaxDecode: /K (-1 and up), /Columns (1 and
  // up), /Rows (0 and up) as direct integers no larger than the side cap, and the four switches as booleans; with
  // /JBIG2Decode: /JBIG2Globals as a reference. poppler takes a default for a number that is not an integer of
  // its own size, pdf.js takes the number as written.
  const columns: number[] = [], rows: number[] = [];
  if (dict.has('DecodeParms')) {
    const dp = doc.resolve(dict.get('DecodeParms'));
    if (!dp || dp.t !== 'dict') return other('images', 'mask /DecodeParms not a dictionary');
    const least: Record<string, number> = { K: -1, Columns: 1, Rows: 0 };
    for (const [k, v] of dp.v) {
      if (filter === 'CCITTFaxDecode' && Object.hasOwn(least, k)) {
        if (v.t !== 'num' || !v.int || v.v < least[k] || v.v > CAPS.maxSide) other('images', `mask /DecodeParms /${k}`);
        if (k === 'Columns') columns.push(v.v);
        if (k === 'Rows') rows.push(v.v);
      } else if (filter === 'CCITTFaxDecode' && ['BlackIs1', 'EndOfLine', 'EncodedByteAlign', 'EndOfBlock'].includes(k)) {
        if (v.t !== 'bool') other('images', `mask /DecodeParms /${k} not a boolean`);
        // pdf.js does not hand /EndOfBlock to its decoder; /EndOfLine true over data without the codes is
        // decoded differently by pdf.js and poppler.
        if ((k === 'EndOfLine' && v.v) || (k === 'EndOfBlock' && !v.v)) other('images', `mask /DecodeParms /${k} not at its default`);
      } else if (!(filter === 'JBIG2Decode' && k === 'JBIG2Globals' && v.t === 'ref')) {
        other('images', 'a mask /DecodeParms key outside the list');
      }
    }
  }
  const w = dict.get('Width'), h = dict.get('Height');
  if (!w || w.t !== 'num' || !w.int || !h || h.t !== 'num' || !h.int || w.v < 1 || h.v < 1) {
    return other('images', 'mask /Width or /Height');
  }
  // CCITT data has no size of its own: poppler decodes rows of /Columns bits (1,728 by default) and cuts them into
  // rows of /Width; pdf.js hands /Columns, /Rows and the dictionary's size to its decoder. One number each.
  if (filter === 'CCITTFaxDecode') {
    if (columns.length === 0) columns.push(1728);
    if (columns.some((n) => n !== w.v) || rows.some((n) => n !== h.v)) other('images', 'mask /Columns or /Rows is not the size of the mask');
  }
  // The mask under the image's caps: poppler drops a stencil of 2^31 pixels or more, pdf.js paints it.
  if (w.v > CAPS.maxSide || h.v > CAPS.maxSide || w.v * h.v > CAPS.maxPixels) other('images', 'mask over the size caps');
  return { width: w.v, height: h.v, filter };
}

// ---------------------------------------------------------------------------------------------------------------
// The answer

export function oracle(bytes: Uint8Array, pageIndex = 0): OracleAnswer {
  // Step 1.
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) throw new RangeError('pageIndex');
  try {
    return { ...decide(bytes, pageIndex), pageIndex } as OracleAnswer;
  } catch (e) {
    if (e instanceof Stop) {
      return e.detail === undefined
        ? { ok: false, pageIndex, reason: e.reason, why: e.why }
        : { ok: false, pageIndex, reason: e.reason, detail: e.detail, why: e.why };
    }
    if (e instanceof RangeError && /call stack/i.test(e.message)) {
      return { ok: false, pageIndex, reason: 'ORACLE_UNSURE', why: 'nesting' };
    }
    throw e;
  }
}

function decide(bytes: Uint8Array, pageIndex: number): Omit<Extract<OracleAnswer, { ok: true }>, 'pageIndex'> {
  // Step 2: the oracle's own reader (unsure of anything but the one classic form).
  const doc = new Doc(bytes);
  doc.readStructure();
  // Step 3.
  doc.checkEncrypt();
  // Step 4: one revision, then one reading of the whole file (no unlisted, shadowed or hidden definition).
  doc.checkRevisions();
  doc.readObjects();

  // Step 5.
  const { catalog, leaf, badParent, irregular } = findPage(doc, pageIndex);
  // Which page has which index must be the same for every reader, before any page is looked at.
  if (irregular.length > 0) stop('NOT_SINGLE_READING', `the page tree: ${irregular[0]}`);
  if (!leaf) return stop('NO_PAGE', 'the file has no such page');
  const { page, inh } = leaf;

  // Step 6: the objects read so far (the catalog, the page and the nodes it inherits from), then /Resources and
  // its /XObject dictionary. The content streams, the XObjects and an ICC stream are checked as they are read.
  doc.def(catalog);
  for (const r of leaf.path) doc.def(r);
  // The way up must be the way down: every node on it names, by a reference, the node it was reached from.
  for (const r of leaf.path) if (badParent.has(r.num)) stop('NOT_SINGLE_READING', '/Parent does not name the node above');
  let resources: Map<string, Value> | undefined;
  const xobjects = (() => {
    const res = inh.resources === undefined ? undefined : doc.dictOf(inh.resources);
    resources = res;
    // Resources that are there but are no dictionary: pdf.js stops at them and takes them for empty, poppler
    // goes on to what the node above has. The same for /XObject.
    if (inh.resources !== undefined && !res) stop('NOT_SINGLE_READING', '/Resources not a dictionary');
    const xo = res?.get('XObject');
    if (xo === undefined) return new Map<string, Value>();
    const d = doc.dictOf(xo);
    if (!d) return stop('NOT_SINGLE_READING', '/XObject not a dictionary');
    return d;
  })();

  // Step 7.
  for (const k of page.keys()) if (!PAGE_KEYS.has(k)) other('page-keys', 'a page key outside the list');
  if (page.has('Annots')) {
    const a = doc.resolve(page.get('Annots'));
    if (!a || a.t !== 'arr' || a.v.length !== 0) other('annotations', '/Annots not an empty array');
  }
  let rotate: 0 | 90 | 180 | 270 = 0;
  if (inh.rotate !== undefined) {
    const r = doc.resolve(inh.rotate);
    if (!r || r.t !== 'num' || !r.int || r.v % 90 !== 0) other('page-keys', '/Rotate not a multiple of 90');
    // poppler reads /Rotate only when it fits 32 bits (else it keeps the inherited value); pdf.js takes any.
    if ((r as { v: number }).v < -360 || (r as { v: number }).v > 360) other('page-keys', '/Rotate beyond one whole turn');
    rotate = ((((r as { v: number }).v % 360) + 360) % 360) as 0 | 90 | 180 | 270;
  }
  if (page.has('UserUnit')) {
    const u = doc.resolve(page.get('UserUnit'));
    if (!u || u.t !== 'num' || u.v !== 1) other('page-keys', '/UserUnit not 1');
  }
  // A missing or non-numeric /MediaBox (after inheritance) is 'page-keys', the
  // last rule of step 7.
  const media = box(doc, inh.mediaBox);
  if (!media) return other('page-keys', 'no usable /MediaBox');
  // A box without width or height: pdf.js calls it empty or invalid and shows a default page instead.
  if (!(media[2] > media[0]) || !(media[3] > media[1])) return other('page-keys', 'a /MediaBox without width or height');
  if (!pageSized(media)) return other('page-keys', 'a /MediaBox side outside 3 to 14,400');

  // Step 8.
  // What a reader shows of the page: the crop box where the page has one, else the media box. The image is
  // measured against that view, so the 1 pt of the crop box and the 1 pt of the image do not add up.
  // A crop box that leaves the media box on any edge is refused: pdf.js shows what the two share, poppler shows
  // the whole media box on an axis where the crop box is the longer one. So is a crop box without width or height
  // (pdf.js shows the media box instead) and one with a side under 3 pt.
  let view: Rect = media;
  if (inh.cropBox !== undefined) {
    const crop = box(doc, inh.cropBox);
    if (!crop) return notWhole('crop-box', 'no usable /CropBox');
    if (crop[0] < media[0] || crop[1] < media[1] || crop[2] > media[2] || crop[3] > media[3]) {
      return notWhole('crop-box', '/CropBox leaves the /MediaBox');
    }
    if (!near(crop, media, CAPS.edgeTolerancePt)) return notWhole('crop-box', '/CropBox differs from /MediaBox');
    if (!pageSized(crop)) return notWhole('crop-box', 'a /CropBox side under 3 pt');
    view = crop;
  }

  // Step 9.
  const parts = readContents(doc, page.get('Contents'));

  // Steps 10 and 11: token by token; the first token outside the form is the answer and nothing after it is read.
  let ops = 0;
  const stack: GState[] = [];
  let gs: GState = { ctm: [1, 0, 0, 1, 0, 0], exact: true, clip: null, clipSkewed: false };
  let pending: 'none' | 're' | 'W' = 'none';
  let pendingRect: Rect | null = null;
  let pendingSkewed = false;
  let image: (OracleImage & { num: number }) | null = null;
  let mask: OracleMask | null = null;

  for (let pi = 0; pi < parts.length; pi++) {
    const part = parts[pi];
    const operands: Tok[] = [];
    let i = 0;
    for (;;) {
      const r = nextToken(part, i, pi === parts.length - 1);
      if (!r) break;
      i = r.next;
      const t = r.tok;
      // An `re` is classed by the token after it: `W` keeps it a clip, anything else is paint. The same for the
      // token after `re W`: `n` ends the clip, anything else paints (or leaves) the path.
      if (pending === 're' && !(t.k === 'op' && t.v === 'W')) other('paint', 're not followed by W n');
      if (pending === 'W' && !(t.k === 'op' && t.v === 'n')) other('paint', 're W not followed by n');
      if (t.k === 'bad') other(t.detail, t.why);
      if (t.k !== 'op') {
        operands.push(t);
        continue;
      }
      const op = t.v;
      if (op === 'n' && pending !== 'W') other('paint', 'n other than right after W');
      if (++ops > CAPS.operators) other('content-limits', 'more than 64 operators');
      const nums = (n: number): number[] => {
        if (operands.length !== n || operands.some((o) => o.k !== 'num')) other('operators', `operands of ${op}`);
        return operands.map((o) => (o as { v: number }).v);
      };
      switch (op) {
        case 'q':
          nums(0);
          stack.push(gs);
          if (stack.length > CAPS.qDepth) other('content-limits', 'q nesting over 8');
          break;
        case 'Q':
          nums(0);
          if (!stack.length) other('operators', 'Q without q');
          gs = stack.pop()!;
          break;
        case 'cm': {
          const m = nums(6) as M;
          const ctm = mul(m, gs.ctm);
          const plain = m[1] === 0 && m[2] === 0 && m.every(inReach);
          const kept = scaleInReach(ctm[0]) && scaleInReach(ctm[3]) && inReach(ctm[4]) && inReach(ctm[5]);
          gs = { ...gs, ctm, exact: gs.exact && plain && kept };
          break;
        }
        case 'ri':
          if (operands.length !== 1 || operands[0].k !== 'name' || !INTENTS.has(operands[0].v)) {
            other('operators', 'operand of ri');
          }
          break;
        case 'g': {
          const [v] = nums(1);
          if (!(v >= 0 && v <= 1)) other('operators', 'g outside 0 to 1');
          break;
        }
        case 're': {
          const [x, y, w, h] = nums(4);
          const c = gs.ctm;
          pendingSkewed = !gs.exact || ![x, y, w, h].every(inReach);
          const xs = [x * c[0] + c[4], (x + w) * c[0] + c[4]];
          const ys = [y * c[3] + c[5], (y + h) * c[3] + c[5]];
          pendingRect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
          pending = 're';
          break;
        }
        case 'W':
          nums(0);
          if (pending !== 're') other('operators', 'W without re');
          pending = 'W';
          break;
        case 'n': {
          nums(0);
          const r2 = pendingRect!;
          const c = gs.clip;
          gs = {
            ctm: gs.ctm,
            exact: gs.exact,
            clip: c ? [Math.max(c[0], r2[0]), Math.max(c[1], r2[1]), Math.min(c[2], r2[2]), Math.min(c[3], r2[3])] : r2,
            clipSkewed: gs.clipSkewed || pendingSkewed,
          };
          pending = 'none';
          pendingRect = null;
          pendingSkewed = false;
          break;
        }
        case 'Do': {
          if (operands.length !== 1 || operands[0].k !== 'name') other('operators', 'operand of Do');
          const name = (operands[0] as { v: string }).v;
          const ref = xobjects.get(name);
          if (ref === undefined) stop('NOT_SINGLE_READING', 'a name in the content that /Resources does not define');
          if (ref!.t !== 'ref') unsure('an XObject that is not a reference');
          const xo = doc.streamOf(ref);
          if (!xo) return other('operators', 'Do of something that is not a stream');
          const st = doc.resolve(xo.dict.get('Subtype'));
          if (!st || st.t !== 'name' || st.v !== 'Image') other('operators', 'Do of an XObject that is not an image');
          const ty = xo.dict.get('Type');
          if (ty !== undefined && (ty.t !== 'name' || ty.v !== 'XObject')) other('operators', 'XObject /Type');
          const im = doc.resolve(xo.dict.get('ImageMask'));
          const isMask = im !== undefined && im.t === 'bool' && im.v;
          const c = gs.ctm;
          if (!isMask) {
            // Step 11, then 12 to 15. Any /ImageMask that is not `true` is a key outside the image list (13).
            if (image) stop('MORE_THAN_ONE_IMAGE', 'a second image painted');
            const info = checkImage(doc, xo.dict, resources);
            // After the size caps: the JPEG's own frame must say what the dictionary says.
            const frame = jpegFrame(doc.b, xo.stream.dataStart, xo.stream.dataEnd);
            if (!frame || frame.bits !== 8 || frame.width !== info.width || frame.height !== info.height || frame.components !== info.components) {
              stop('UNSUPPORTED_IMAGE', 'the frame header of the JPEG is not what the dictionary says');
            }
            if (c[1] !== 0 || c[2] !== 0 || !(c[0] > 0) || !(c[3] > 0)) {
              notWhole('placement', 'the image is rotated, skewed or flipped');
            }
            const rect: Rect = [c[4], c[5], c[4] + c[0], c[5] + c[3]];
            if (!near(rect, view, CAPS.edgeTolerancePt)) notWhole('placement', 'an edge more than 1 pt off what a reader shows');
            if (gs.clipSkewed) notWhole('clip', 'a clip in force set under a rotated or skewed CTM');
            if (gs.clip && !contains(gs.clip, rect)) notWhole('clip', 'the clip cuts the image');
            // Checked last, so that a page already refused for its clip keeps that answer.
            if (!gs.exact) notWhole('placement', 'the CTM came through a rotation, a skew or a number beyond the bounds');
            image = { ...info, start: xo.stream.dataStart, end: xo.stream.dataEnd, num: xo.num };
          } else {
            // Step 11, then 16.
            if (!image) other('images', 'a mask before the image');
            if (mask) stop('MORE_THAN_ONE_IMAGE', 'a second mask painted');
            const m = checkMask(doc, xo.dict);
            // A JBIG2 mask: poppler gives the bytes of the page its first segment sizes, pdf.js decodes to the
            // dictionary's size. The first segment is the page information (type 48, no referred segments,
            // page 1, 19 bytes), of the dictionary's size.
            if (m.filter === 'JBIG2Decode') {
              const s0 = xo.stream.dataStart, b = doc.b;
              const u32 = (at: number): number => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
              if (xo.stream.dataEnd - s0 < 30 || b[s0 + 4] !== 48 || b[s0 + 5] !== 0 || b[s0 + 6] !== 1 || u32(s0 + 7) !== 19 || u32(s0 + 11) !== m.width || u32(s0 + 15) !== m.height) {
                other('images', 'the page information of a JBIG2 mask is not what its dictionary says');
              }
            }
            if (m.filter === 'DCTDecode') {
              const frame = jpegFrame(doc.b, xo.stream.dataStart, xo.stream.dataEnd);
              if (!frame || frame.bits !== 8 || frame.width !== m.width || frame.height !== m.height || frame.components !== 1) {
                other('images', 'the frame header of a JPEG mask is not what its dictionary says');
              }
            }
            if (c[1] !== 0 || c[2] !== 0 || c[0] === 0 || c[3] === 0) other('images', 'the mask is not axis-aligned');
            if (!gs.exact) other('images', 'the mask under a CTM that is not exact');
            const xs = [c[4], c[4] + c[0]], ys = [c[5], c[5] + c[3]];
            const rect: Rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
            if (!contains(view, rect)) other('images', 'the mask is not inside what a reader shows (the crop box, else the media box)');
            mask = m;
          }
          break;
        }
      }
      operands.length = 0;
    }
    // Operands must be in their operator's part (`re W n` may span parts).
    if (operands.length) other('operators', 'operands without an operator at the end of a part');
  }
  // The end of the content is the "token" after a dangling `re` or `re W`.
  if (pending !== 'none') other('paint', 're without W n at the end');
  // Step 17.
  if (!image) return stop('NO_IMAGE', 'no image painted');
  // An anomaly in an object this call did not read: what the library's file-level analysis makes of it is not
  // something the oracle can say with certainty.
  if (badParent.size > 0) unsure('a /Parent that does not point back, on another page\'s way');
  for (const d of doc.objs.values()) {
    if (!doc.read.has(d.num) && (d.dupKey || d.badExtent)) unsure('a repeated key or a wrong /Length elsewhere');
  }
  const { num: _num, ...img } = image as OracleImage & { num: number };
  return { ok: true, rotate, image: img, mask };
}
