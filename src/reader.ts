// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The file structure: every object definition in the file, every cross-reference section and trailer,
// object streams, and which definition of each object is in force. This layer is this library's own;
// pdf-lib parses the values (lexer.ts).
//
// Object definitions are collected three ways, so that content cannot hide from the inspection:
//   1. the file read front to back, object after object, as pdf-lib does (with incremental updates, every
//      revision's objects, including those a later revision replaces);
//   2. every offset that a cross-reference table or stream gives, and every `N G obj` header anywhere in the
//      file, also inside other objects' stream data (where a reader that rebuilds a broken cross-reference
//      by scanning would find it): these are "hidden" definitions when step 1 did not find them;
//   3. the objects inside every object stream, also those of replaced and hidden object streams.

import { allOffsets, endsToken, firstAtLeast, intAt, isDelimiter, isDigit, isWhite, keywordAt, skipSpace } from './bytes.ts';
import { decryptStream, openSecurity, revisionOf, type SecurityHandler } from './crypt.ts';
import { damaged, limitError, PdfToolsError } from './errors.ts';
import { decode, filtersOf } from './filters.ts';
import { Lexer, type ParsedObject } from './lexer.ts';
import { isName, PdfDict, PdfRef, PdfString, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

export interface Definition {
  num: number;
  gen: number;
  value: PdfValue;
  /** Offset of the header in the file; for an object in an object stream, the offset of that stream. */
  offset: number;
  /** Position in file order, for "the later definition wins". */
  order: number;
  /** Found only at a cross-reference offset or by the header scan, not in the sequence of objects. */
  hidden: boolean;
  /** The object stream it was read from. */
  container?: Definition;
  index?: number;
}

type Entry = { type: 0 } | { type: 1; offset: number } | { type: 2; stream: number; index: number };

interface Section {
  kind: 'table' | 'stream';
  offset: number;
  entries: Map<number, Entry>;
  trailer: PdfDict | undefined;
  /** For a table: the cross-reference stream its /XRefStm names (a hybrid-reference file). */
  hybrid?: Section;
}

export interface Trailer {
  Root?: PdfValue;
  Info?: PdfValue;
  Encrypt?: PdfValue;
  ID?: PdfValue;
}

/** The value a resolution ends in, or that it could not end (a loop, or a chain longer than maxDepth). */
export interface Resolved {
  values: PdfValue[];
  unresolved: boolean;
}

/** Offsets of every `N G obj` header in the file (whitespace between the tokens; the scan runs backwards from `obj`). */
function headerOffsets(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (const at of allOffsets(bytes, 'obj')) {
    if (!endsToken(bytes[at + 3])) continue;
    let i = at - 1;
    if (!isWhite(bytes[i])) continue;
    while (i >= 0 && isWhite(bytes[i])) i -= 1;
    let digits = 0;
    while (i >= 0 && isDigit(bytes[i]) && digits <= 5) {
      i -= 1;
      digits += 1;
    }
    if (digits === 0 || digits > 5 || !isWhite(bytes[i])) continue;
    while (i >= 0 && isWhite(bytes[i])) i -= 1;
    digits = 0;
    while (i >= 0 && isDigit(bytes[i]) && digits <= 10) {
      i -= 1;
      digits += 1;
    }
    if (digits === 0 || digits > 10) continue;
    if (i >= 0 && !isWhite(bytes[i]) && !isDelimiter(bytes[i])) continue;
    out.push(i + 1);
  }
  return out;
}

/** Offsets of the keywords that start a cross-reference section or trailer (not inside a longer word). */
function keywordOffsets(bytes: Uint8Array): number[] {
  const starts = (at: number): boolean => at === 0 || isWhite(bytes[at - 1]) || isDelimiter(bytes[at - 1]);
  const out = [
    ...allOffsets(bytes, 'xref').filter((at) => starts(at) && endsToken(bytes[at + 4])),
    ...allOffsets(bytes, 'trailer').filter((at) => starts(at) && endsToken(bytes[at + 7])),
    ...allOffsets(bytes, 'startxref').filter((at) => starts(at) && endsToken(bytes[at + 9])),
  ];
  return out.sort((a, b) => a - b);
}

export class Reader {
  readonly bytes: Uint8Array;
  readonly work: Work;
  readonly headerOffset: number;
  readonly lexer: Lexer;
  readonly defs: Definition[] = [];
  private readonly defsAt = new Map<number, Definition>();
  private readonly byNum = new Map<number, Definition[]>();
  private readonly tried = new Set<number>();
  private readonly sections: Section[] = [];
  private readonly sectionAt = new Map<number, Section>();
  private readonly standaloneTrailers: { offset: number; dict: PdfDict }[] = [];
  private readonly startxrefs: number[] = [];
  private readonly readXrefStreamDefs = new Set<Definition>();
  private readonly readObjectStreamDefs = new Set<Definition>();
  private readonly headers: number[];
  private readonly keywords: number[];
  private entries = new Map<number, Entry>();
  private containers: Set<number> | undefined;
  private chainLength = 0;
  private chainBroken = false;
  private readonly inForceCache = new Map<number, Definition | null>();
  repaired = false;
  objectStreams = false;
  xrefStreams = false;
  trailer: Trailer = {};
  security: SecurityHandler | undefined;
  encryptNum: number | undefined;

  constructor(bytes: Uint8Array, work: Work, headerOffset: number) {
    this.bytes = bytes;
    this.work = work;
    this.headerOffset = headerOffset;
    this.lexer = new Lexer(bytes, work);
    this.headers = headerOffsets(bytes);
    this.keywords = keywordOffsets(bytes);
  }

  private addDefinition(d: Definition): void {
    this.defs.push(d);
    let list = this.byNum.get(d.num);
    if (!list) this.byNum.set(d.num, (list = []));
    list.push(d);
  }

  private addParsed(parsed: ParsedObject, offset: number, hidden: boolean): void {
    const d: Definition = { num: parsed.num, gen: parsed.gen, value: parsed.value, offset, order: offset, hidden };
    this.defsAt.set(offset, d);
    this.addDefinition(d);
    const s = parsed.value instanceof PdfDict ? parsed.value.stream : undefined;
    if (s && s.declaredLength !== undefined && s.declaredLength !== s.data.length) this.repaired = true;
  }

  // ---- 1. the sequence of objects ----

  /** Reads the file front to back. An object that does not parse is `DAMAGED`; junk between objects is skipped. */
  *walk(): Generator<void, void, void> {
    const { bytes } = this;
    let pos = this.headerOffset;
    while (pos < bytes.length) {
      yield;
      pos = skipSpace(bytes, pos);
      if (pos >= bytes.length) break;
      if (isDigit(bytes[pos]) && this.lexer.headerAt(pos)) {
        this.work.object();
        this.tried.add(pos);
        let parsed: ParsedObject;
        try {
          parsed = this.lexer.objectAt(pos)!;
        } catch (error) {
          if (error instanceof PdfToolsError) throw error;
          throw damaged('an object cannot be read', pos);
        }
        this.addParsed(parsed, pos, false);
        if (!parsed.endobj) this.repaired = true;
        pos = Math.max(parsed.end, pos + 1);
        continue;
      }
      if (keywordAt(bytes, pos, 'xref')) {
        pos = this.readTable(pos);
        continue;
      }
      if (keywordAt(bytes, pos, 'trailer')) {
        pos = this.readTrailer(pos);
        continue;
      }
      if (keywordAt(bytes, pos, 'startxref')) {
        const n = intAt(bytes, skipSpace(bytes, pos + 9), 12);
        if (n) this.startxrefs.push(n.value);
        pos = n ? n.end : pos + 9;
        continue;
      }
      // Junk: go on at the next object header or keyword. Junk at the very end is ignored.
      const next = Math.min(firstAtLeast(this.headers, pos + 1) ?? Infinity, firstAtLeast(this.keywords, pos + 1) ?? Infinity);
      if (next === Infinity) break;
      this.repaired = true;
      pos = next;
    }
  }

  /** A cross-reference table at `at` (the `xref` keyword); returns the offset after it. */
  private readTable(at: number): number {
    const { bytes } = this;
    const entries = new Map<number, Entry>();
    let i = skipSpace(bytes, at + 4);
    let count = 0;
    for (;;) {
      const first = intAt(bytes, i, 10);
      if (!first) break;
      const n = intAt(bytes, skipSpace(bytes, first.end), 10);
      if (!n) break;
      let j = skipSpace(bytes, n.end);
      let k = 0;
      for (; k < n.value; k += 1) {
        const offset = intAt(bytes, j, 10);
        if (!offset) break;
        const g = skipSpace(bytes, offset.end);
        const gen = intAt(bytes, g, 5);
        if (!gen) break;
        const t = skipSpace(bytes, gen.end);
        const type = bytes[t];
        if ((type !== 0x6e && type !== 0x66) || !endsToken(bytes[t + 1])) break;
        count += 1;
        if (count > this.work.limits.maxObjects) throw limitError('maxObjects', this.work.limits.maxObjects, 'too many cross-reference entries');
        const num = first.value + k;
        if (!entries.has(num)) entries.set(num, type === 0x6e ? { type: 1, offset: offset.value } : { type: 0 });
        j = skipSpace(bytes, t + 1);
      }
      if (k < n.value) {
        this.repaired = true;
        i = j;
        break;
      }
      i = j;
    }
    this.work.checkpoint();
    const section: Section = { kind: 'table', offset: at, entries, trailer: undefined };
    this.sections.push(section);
    this.sectionAt.set(at, section);
    return Math.max(i, at + 4);
  }

  /** A trailer dictionary at `at` (the `trailer` keyword); returns the offset after it. */
  private readTrailer(at: number): number {
    try {
      const { value, end } = this.lexer.valueAt(skipSpace(this.bytes, at + 7));
      if (value instanceof PdfDict) {
        const table = this.sections.at(-1);
        if (table && table.kind === 'table' && !table.trailer && table.offset < at) table.trailer = value;
        else this.standaloneTrailers.push({ offset: at, dict: value });
        return end;
      }
    } catch (error) {
      if (error instanceof PdfToolsError) throw error;
    }
    this.repaired = true;
    return at + 7;
  }

  // ---- 2. cross-reference offsets and the header scan ----

  /** Tries an object definition at each offset not read yet; what parses is a hidden definition. */
  *tryOffsets(offsets: Iterable<number>): Generator<void, number, void> {
    let found = 0;
    for (const raw of offsets) {
      for (const offset of this.headerOffset > 0 ? [raw, raw + this.headerOffset] : [raw]) {
        if (offset < 0 || offset >= this.bytes.length || this.tried.has(offset)) continue;
        this.tried.add(offset);
        if (!this.lexer.headerAt(offset)) continue;
        yield;
        this.work.object();
        try {
          const parsed = this.lexer.objectAt(offset);
          if (parsed) {
            this.addParsed(parsed, offset, true);
            found += 1;
          }
        } catch (error) {
          if (error instanceof PdfToolsError) throw error;
          // Not an object after all (a header-like text inside data): nothing to read.
        }
      }
    }
    return found;
  }

  /** Every object header in the file. */
  scannedHeaders(): number[] {
    return this.headers;
  }

  /** Every in-use offset the cross-reference tables and streams give. */
  xrefOffsets(): number[] {
    const out: number[] = [];
    for (const s of this.sections) for (const e of s.entries.values()) if (e.type === 1) out.push(e.offset);
    return out;
  }

  /** Reads every cross-reference stream among the definitions not read yet. */
  *readXrefStreams(): Generator<void, void, void> {
    for (const d of [...this.defs]) {
      if (this.readXrefStreamDefs.has(d)) continue;
      this.readXrefStreamDefs.add(d);
      const dict = d.value;
      if (!(dict instanceof PdfDict) || !dict.stream || !isName(dict.get('Type'), 'XRef')) continue;
      yield;
      this.xrefStreams = true;
      this.readXrefStream(d, dict);
    }
  }

  private readXrefStream(d: Definition, dict: PdfDict): void {
    const int = (v: PdfValue | undefined): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
    const w = dict.get('W');
    if (!Array.isArray(w) || w.length < 3) throw damaged('a cross-reference stream has no field widths', d.offset);
    const widths = w.slice(0, 3).map(int);
    if (widths.some((x) => x === undefined || x > 8)) throw damaged('a cross-reference stream has wrong field widths', d.offset);
    const [w0, w1, w2] = widths as [number, number, number];
    const rowWidth = w0 + w1 + w2;
    if (rowWidth === 0) throw damaged('a cross-reference stream has wrong field widths', d.offset);
    const index = dict.get('Index');
    const size = int(dict.get('Size')) ?? 0;
    const ranges: [number, number][] = [];
    if (Array.isArray(index)) {
      for (let i = 0; i + 1 < index.length; i += 2) {
        const a = int(index[i]);
        const b = int(index[i + 1]);
        if (a === undefined || b === undefined) throw damaged('a cross-reference stream has a wrong index', d.offset);
        ranges.push([a, b]);
      }
    } else ranges.push([0, size]);
    const total = ranges.reduce((n, [, c]) => n + c, 0);
    if (total > this.work.limits.maxObjects) throw limitError('maxObjects', this.work.limits.maxObjects, 'too many cross-reference entries');
    const { names, parms } = filtersOf(dict, (v) => this.resolve(v));
    const data = decode(dict.stream!.data, names, parms, this.work);
    const rows = Math.floor(data.length / rowWidth);
    if (rows < total) this.repaired = true;
    const field = (at: number, width: number): number => {
      let v = 0;
      for (let k = 0; k < width; k += 1) v = v * 256 + data[at + k];
      return v;
    };
    const entries = new Map<number, Entry>();
    let row = 0;
    for (const [first, count] of ranges) {
      for (let k = 0; k < count && row < rows; k += 1, row += 1) {
        const at = row * rowWidth;
        const type = w0 === 0 ? 1 : field(at, w0);
        const second = field(at + w0, w1);
        const third = field(at + w0 + w1, w2);
        const num = first + k;
        if (entries.has(num)) continue;
        if (type === 0) entries.set(num, { type: 0 });
        else if (type === 1) entries.set(num, { type: 1, offset: second });
        else if (type === 2) entries.set(num, { type: 2, stream: second, index: third });
      }
    }
    this.work.checkpoint();
    const section: Section = { kind: 'stream', offset: d.offset, entries, trailer: dict };
    this.sections.push(section);
    this.sectionAt.set(d.offset, section);
  }

  // ---- the cross-reference chain ----

  private findSection(offset: number): Section | undefined {
    return this.sectionAt.get(offset) ?? (this.headerOffset > 0 ? this.sectionAt.get(offset + this.headerOffset) : undefined);
  }

  /** Follows the last `startxref` and every /Prev, and settles the trailer and the entries in force. */
  buildChain(): void {
    const chain: Section[] = [];
    const visited = new Set<Section>();
    let at: number | undefined = this.startxrefs.at(-1);
    while (at !== undefined) {
      const s = this.findSection(at);
      if (!s || visited.has(s)) {
        this.chainBroken = true;
        break;
      }
      visited.add(s);
      chain.push(s);
      if (s.kind === 'table') {
        const x = s.trailer?.get('XRefStm');
        const hybrid = typeof x === 'number' ? this.findSection(x) : undefined;
        if (hybrid && hybrid.kind === 'stream' && !visited.has(hybrid)) {
          s.hybrid = hybrid;
          visited.add(hybrid);
        }
      }
      const prev = s.trailer?.get('Prev');
      at = typeof prev === 'number' && Number.isSafeInteger(prev) ? prev : undefined;
    }
    if (chain.length === 0) this.chainBroken = true;
    if (this.chainBroken) this.repaired = true;
    // Lookups made before the chain was known (while reading cross-reference streams) are dropped.
    this.inForceCache.clear();

    for (const s of chain) {
      for (const part of s.hybrid ? [s, s.hybrid] : [s]) {
        for (const [num, e] of part.entries) if (!this.entries.has(num)) this.entries.set(num, e);
      }
    }
    this.chainLength = chain.length;

    // The trailer: newest first, each key from the newest section that has it. Without a chain, every
    // trailer in the file, the last one first.
    const dicts: PdfDict[] = chain.length > 0 && !this.chainBroken
      ? chain.map((s) => s.trailer).filter((t): t is PdfDict => t !== undefined)
      : [
          ...this.sections.filter((s) => s.trailer).map((s) => ({ offset: s.offset, dict: s.trailer! })),
          ...this.standaloneTrailers,
        ].sort((a, b) => b.offset - a.offset).map((t) => t.dict);
    for (const key of ['Root', 'Info', 'Encrypt', 'ID'] as const) {
      for (const t of dicts) {
        const v = t.get(key);
        if (v !== undefined && v !== null) {
          this.trailer[key] = v;
          break;
        }
      }
    }
  }

  /** Revisions: the sections of the chain (a linearised file's first-page section is not one). */
  revisions(linearized: boolean): number {
    let n = this.chainLength;
    if (this.chainBroken || n === 0) {
      const hybrids = new Set(this.sections.map((s) => s.hybrid).filter(Boolean));
      n = this.sections.filter((s) => !hybrids.has(s)).length;
    }
    if (linearized && n >= 2) n -= 1;
    return Math.max(1, n);
  }

  // ---- encryption ----

  /**
   * Opens the security handler of an encrypted file. Without a password only the empty password is tried.
   * Returns null for a file that is not encrypted.
   */
  openEncryption(password: string | undefined): { revision: number; userPassword: boolean } | null {
    const encValue = this.trailer.Encrypt;
    if (encValue === undefined || encValue === null) return null;
    let enc: PdfValue | undefined = encValue;
    if (encValue instanceof PdfRef) {
      this.encryptNum = encValue.num;
      enc = this.inForce(encValue.num)?.value;
    }
    if (!(enc instanceof PdfDict)) throw damaged('the encryption dictionary is missing');
    const ids = this.resolve(this.trailer.ID);
    const first = Array.isArray(ids) ? this.resolve(ids[0]) : undefined;
    const id0 = first instanceof PdfString ? first.bytes() : new Uint8Array(0);
    const resolve = (v: PdfValue | undefined): PdfValue => this.resolve(v);
    const revision = revisionOf(enc, resolve);
    const empty = openSecurity(enc, id0, '', resolve);
    let handler = empty;
    if (password !== undefined && password !== '') {
      // A password that does not fit is refused, unless the file opens without one (owner password only).
      handler = openSecurity(enc, id0, password, resolve) ?? empty;
      if (!handler) throw new PdfToolsError('WRONG_PASSWORD', 'the password does not open the file', { revision });
    }
    if (!handler) throw new PdfToolsError('ENCRYPTED', 'the file needs a password', { revision });
    this.security = handler;
    return { revision: handler.revision, userPassword: !empty };
  }

  /** Whether the strings and streams of definition `d` are encrypted. */
  encrypted(d: Definition): boolean {
    if (!this.security || d.container) return false;
    if (d.num === this.encryptNum) return false;
    return !(d.value instanceof PdfDict && isName(d.value.get('Type'), 'XRef'));
  }

  /** The decoded data of stream `dict` of definition `d`, decrypted when the file is encrypted. */
  streamData(d: Definition | undefined, dict: PdfDict): Uint8Array {
    const resolve = (v: PdfValue | undefined): PdfValue => this.resolve(v);
    let { names, parms } = filtersOf(dict, resolve);
    let data = dict.stream!.data;
    if (d && this.security && this.encrypted(d)) {
      ({ data, names, parms } = decryptStream(this.security, d.num, d.gen, dict, data, names, parms, resolve));
    }
    return decode(data, names, parms, this.work);
  }

  // ---- 3. object streams ----

  /** Reads every object stream among the definitions, also those found inside object streams. */
  *readObjectStreams(): Generator<void, void, void> {
    for (let i = 0; i < this.defs.length; i += 1) {
      const d = this.defs[i];
      if (this.readObjectStreamDefs.has(d)) continue;
      this.readObjectStreamDefs.add(d);
      const dict = d.value;
      if (!(dict instanceof PdfDict) || !dict.stream || !this.isObjectStream(d, dict)) continue;
      yield;
      this.objectStreams = true;
      yield* this.readObjectStream(d, dict);
    }
    // Lookups made before the objects in object streams were known are dropped.
    this.inForceCache.clear();
  }

  /**
   * Whether a stream is read as an object stream: its /Type says so, a cross-reference entry (of any
   * section) points into it, or it has /N and /First. Some readers take the objects of a stream that a
   * cross-reference entry points into without looking at its /Type, so the type alone is not enough.
   */
  private isObjectStream(d: Definition, dict: PdfDict): boolean {
    if (isName(dict.get('Type'), 'ObjStm')) return true;
    if (isName(dict.get('Type'), 'XRef')) return false;
    if (!this.containers) {
      this.containers = new Set();
      for (const s of this.sections) for (const e of s.entries.values()) if (e.type === 2) this.containers.add(e.stream);
    }
    if (this.containers.has(d.num)) return true;
    return typeof dict.get('N') === 'number' && typeof dict.get('First') === 'number';
  }

  private *readObjectStream(d: Definition, dict: PdfDict): Generator<void, void, void> {
    const n = this.resolve(dict.get('N'));
    const first = this.resolve(dict.get('First'));
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || typeof first !== 'number' || !Number.isSafeInteger(first) || first < 0) {
      throw damaged('an object stream has a wrong header', d.offset);
    }
    this.work.announce(n);
    const data = this.streamData(d, dict);
    const pairs: [number, number][] = [];
    let at = 0;
    for (let i = 0; i < n; i += 1) {
      const num = intAt(data, skipSpace(data, at), 10);
      const off = num && intAt(data, skipSpace(data, num.end), 10);
      if (!num || !off) throw damaged('an object stream has a wrong header', d.offset);
      pairs.push([num.value, off.value]);
      at = off.end;
    }
    const lexer = new Lexer(data, this.work);
    for (let i = 0; i < pairs.length; i += 1) {
      yield;
      this.work.object();
      const [num, off] = pairs[i];
      const offset = first + off;
      if (offset >= data.length) throw damaged('an object stream has a wrong offset', d.offset);
      let value: PdfValue;
      try {
        value = lexer.valueAt(offset).value;
      } catch (error) {
        if (error instanceof PdfToolsError) throw error;
        throw damaged('an object in an object stream cannot be read', d.offset);
      }
      this.addDefinition({ num, gen: 0, value, offset: d.offset, order: d.order + (i + 1) / (pairs.length + 2), hidden: d.hidden, container: d, index: i });
    }
  }

  // ---- what is in force ----

  /** The definition of object `num` in force: the one the cross-reference chain gives, else the latest in file order. */
  inForce(num: number): Definition | undefined {
    const cached = this.inForceCache.get(num);
    if (cached !== undefined) return cached ?? undefined;
    const found = this.findInForce(num);
    this.inForceCache.set(num, found ?? null);
    return found;
  }

  private findInForce(num: number): Definition | undefined {
    const list = this.byNum.get(num) ?? [];
    const e = this.entries.get(num);
    if (e) {
      if (e.type === 0) return undefined;
      if (e.type === 1) {
        const d = this.defsAt.get(e.offset) ?? (this.headerOffset > 0 ? this.defsAt.get(e.offset + this.headerOffset) : undefined);
        if (d && d.num === num) return d;
      } else {
        const members = list.filter((d) => d.container && d.container.num === e.stream && d.index === e.index);
        if (members.length > 0) return members.reduce((a, b) => (b.container!.order > a.container!.order ? b : a));
      }
      if (list.length > 0) this.repaired = true;
    }
    const visible = list.filter((d) => !d.hidden);
    const pool = visible.length > 0 ? visible : list;
    return pool.length > 0 ? pool.reduce((a, b) => (b.order >= a.order ? b : a)) : undefined;
  }

  /** `v` with references followed to the definitions in force; null for a missing object, a loop or a chain longer than maxDepth. */
  resolve(v: PdfValue | undefined): PdfValue {
    return this.resolveWithDefinition(v).value;
  }

  resolveWithDefinition(v: PdfValue | undefined): { value: PdfValue; definition: Definition | undefined } {
    let definition: Definition | undefined;
    let value: PdfValue = v ?? null;
    for (let hops = 0; value instanceof PdfRef; hops += 1) {
      if (hops >= this.work.limits.maxDepth) return { value: null, definition: undefined };
      definition = this.inForce(value.num);
      value = definition ? definition.value : null;
    }
    return { value, definition };
  }

  /** Every value `v` can end in, following references through every definition of each object. */
  resolveAll(values: PdfValue[]): Resolved {
    const out: PdfValue[] = [];
    let unresolved = false;
    let budget = 1024;
    const seen = new Set<number>();
    let frontier: { v: PdfValue; hops: number }[] = values.map((v) => ({ v, hops: 0 }));
    while (frontier.length > 0) {
      const next: typeof frontier = [];
      for (const { v, hops } of frontier) {
        if (!(v instanceof PdfRef)) {
          out.push(v);
          continue;
        }
        if (hops >= this.work.limits.maxDepth || seen.has(v.num) || (budget -= 1) < 0) {
          unresolved = true;
          continue;
        }
        seen.add(v.num);
        const list = this.byNum.get(v.num);
        if (!list || list.length === 0) out.push(null);
        else for (const d of list) next.push({ v: d.value, hops: hops + 1 });
      }
      frontier = next;
    }
    return { values: out, unresolved };
  }

  /** Definitions that a later definition of the same object replaces (hidden ones are not counted). */
  shadowedCount(): number {
    let n = 0;
    for (const list of this.byNum.values()) {
      const visible = list.filter((d) => !d.hidden).length;
      if (visible > 1) n += visible - 1;
    }
    return n;
  }
}
