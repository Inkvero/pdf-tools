// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The file structure: every object definition in the file, every cross-reference section and trailer,
// object streams, and which definition of each object is in force. The values are parsed by lexer.ts.
//
// Object definitions are collected three ways, so that content cannot hide from the inspection:
//   1. the file read front to back, object after object (with incremental updates, every
//      revision's objects, including those a later revision replaces);
//   2. every offset that a cross-reference table or stream gives, and every `N G obj` header anywhere in the
//      file, also inside other objects' stream data (where a reader that rebuilds a broken cross-reference
//      by scanning would find it): these are "hidden" definitions when step 1 did not find them;
//   3. the objects inside every object stream, also those of replaced and hidden object streams.

import { endsToken, offsetsOf, firstAtLeast, intAt, isDelimiter, isDigit, isWhite, keywordAt, skipSpace } from './bytes.ts';
import { decryptStream, openSecurity, revisionOf, type SecurityHandler } from './crypt.ts';
import { damaged, PdfToolsError } from './errors.ts';
import { decode, filtersOf } from './filters.ts';
import { Lexer, mergeEnds, type Header, type ParsedObject, type ReadOptions } from './lexer.ts';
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
  /** A definition that pdf.js would give up on: its value is what could be read (or null). */
  undecodable?: boolean;
  /** For qpdf's reading of an object whose syntax pdf.js reads otherwise: the definition as pdf.js reads it. */
  alternateOf?: Definition;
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

/** Whether `c` can be part of a number token. */
const isNumberChar = (c: number | undefined): boolean => isDigit(c) || c === 0x2b || c === 0x2d || c === 0x2e;

/**
 * For each `obj` that stands as a keyword (followed by a delimiter, whitespace, a digit or the end of data;
 * preceded by whitespace, a number character or a delimiter): the starts of the two runs of number characters
 * before it, found backwards over whitespace and number characters only. These are candidates: the lexer reads
 * each forwards, exactly as pdf.js tokenises, and keeps those whose `obj` is this one. `words` receives every
 * such `obj`. The backward runs of two occurrences never overlap, so the scan is linear.
 */
function* headerCandidates(bytes: Uint8Array, take: (start: number, obj: number) => void, words: number[]): Generator<void, void, void> {
  const found: number[] = [];
  yield* offsetsOf(bytes, 'obj', found);
  let seen = 0;
  for (const at of found) {
    if ((seen += 1) % 4096 === 0) yield;
    const next = bytes[at + 3];
    if (!(next === undefined || endsToken(next) || isDigit(next))) continue;
    const before = bytes[at - 1];
    if (!(at === 0 || isWhite(before) || isNumberChar(before) || isDelimiter(before))) continue;
    words.push(at);
    let j = at - 1;
    for (let runs = 0; runs < 2 && j >= 0; runs += 1) {
      while (j >= 0 && isWhite(bytes[j])) j -= 1;
      const end = j;
      while (j >= 0 && isNumberChar(bytes[j])) j -= 1;
      if (j === end) break;
      take(j + 1, at);
    }
  }
}

/** Where the backward walk from an `obj` at `at` over whitespace and number characters stops (-1: the start of data). */
function stopBefore(bytes: Uint8Array, at: number): number {
  let j = at - 1;
  while (j >= 0 && (isWhite(bytes[j]) || isNumberChar(bytes[j]))) j -= 1;
  return j;
}

/**
 * One forward pass: for each byte, whether a comment may cover it (a `%` earlier on its line, or this byte),
 * and the offset of every `%` that begins such a stretch, in order.
 */
function* commentMap(bytes: Uint8Array, work: Work): Generator<void, { map: Uint8Array; starts: number[] }, void> {
  const map = new Uint8Array(bytes.length);
  const starts: number[] = [];
  let inComment = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const c = bytes[i];
    if (c === 0x0a || c === 0x0d) inComment = 0;
    else if (c === 0x25 && inComment === 0) {
      inComment = 1;
      starts.push(i);
    }
    map[i] = inComment;
    if ((i & 0xfffff) === 0xfffff) {
      work.checkpoint();
      yield;
    }
  }
  return { map, starts };
}

/** The last value in a sorted list that is at most `at`, or -1. */
function lastAtMost(sorted: number[], at: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? sorted[lo - 1] : -1;
}

/** Offsets of the keywords that start a cross-reference section or trailer (not inside a longer word). */
function* keywordOffsets(bytes: Uint8Array, out: number[]): Generator<void, void, void> {
  const starts = (at: number): boolean => at === 0 || isWhite(bytes[at - 1]) || isDelimiter(bytes[at - 1]);
  for (const word of ['xref', 'trailer', 'startxref']) {
    const found: number[] = [];
    yield* offsetsOf(bytes, word, found);
    for (const at of found) if (starts(at) && endsToken(bytes[at + word.length])) out.push(at);
  }
  out.sort((a, b) => a - b);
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
  /** How far each step has looked at `defs` and `sections`, so every round only looks at what is new. */
  private xrefCursor = 0;
  private sectionCursor = 0;
  private targetCursor = 0;
  /** Offsets that lead to a cross-reference section: the last startxref, every /Prev and /XRefStm. */
  private readonly targets: number[] = [];
  private readonly targetSeen = new Set<number>();
  private readonly trailersRead = new Set<number>();
  private readonly firstReading = new Map<string, Definition>();
  /** Definitions with a stream whose extent depends on a referenced /Length, or a nested stream. */
  private readonly rereads: Definition[] = [];
  private readonly headers: number[] = [];
  /** Every `obj` that stands as a keyword, in order. */
  private readonly objWords: number[] = [];
  /** Object numbers whose in-use cross-reference entry led to no definition of them. */
  private readonly claimed = new Set<number>();
  /** Where the `obj` of every definition read with its header is: those are accounted for. */
  private readonly objOfDefinitions = new Set<number>();
  /** The byte ranges the sequence of objects skipped as junk, in order. */
  private readonly junk: [number, number][] = [];
  /** `obj` keywords not accounted for that may begin an object a reader reads (see classifyObjWords). */
  unaccountedObj = 0;
  private readonly keywords: number[] = [];
  private entries = new Map<number, Entry>();
  /** One lexer for the data of every object stream, pointed at each in turn. */
  private streamLexer: Lexer | undefined;
  private chainLength = 0;
  private chainBroken = false;
  private readonly inForceCache = new Map<number, Definition | null>();
  /** Object numbers that have a definition which could not be parsed. */
  readonly undecodable = new Set<number>();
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
  }

  private addDefinition(d: Definition): void {
    this.defs.push(d);
    this.inForceCache.delete(d.num);
    let list = this.byNum.get(d.num);
    if (!list) this.byNum.set(d.num, (list = []));
    list.push(d);
  }

  private addParsed(parsed: ParsedObject, offset: number, hidden: boolean): void {
    this.objOfDefinitions.add(parsed.objAt);
    const d: Definition = { num: parsed.num, gen: parsed.gen, value: parsed.value, offset, order: offset, hidden };
    if (parsed.odd) {
      // pdf.js would give up on this object; what could be read is kept, and the object counts as unresolved.
      d.undecodable = true;
      this.undecodable.add(parsed.num);
      this.repaired = true;
    }
    if (parsed.nestedStream) {
      // A stream after a nested dictionary: no producer writes it and readers disagree. It always counts as
      // unresolved; every reading of it is inspected (see rereadStreams).
      d.undecodable = true;
      this.undecodable.add(parsed.num);
    }
    if (parsed.nestedStream || parsed.indirectLength) this.rereads.push(d);
    this.defsAt.set(offset, d);
    this.addDefinition(d);
    // Where pdf.js and qpdf read the syntax differently, qpdf's reading is a further candidate definition.
    if (parsed.alternate !== undefined) this.addDefinition({ ...d, value: parsed.alternate, hidden: true, undecodable: false, alternateOf: d });
    const s = parsed.value instanceof PdfDict ? parsed.value.stream : undefined;
    if (s && s.declaredLength !== undefined && s.declaredLength !== s.data.length) this.repaired = true;
  }

  private addUndecodable(header: Header, offset: number, hidden: boolean): void {
    this.objOfDefinitions.add(header.after - 3);
    const d: Definition = { num: header.num, gen: header.gen, value: null, offset, order: offset, hidden, undecodable: true };
    this.defsAt.set(offset, d);
    this.addDefinition(d);
    this.undecodable.add(header.num);
    this.repaired = true;
  }

  /** Finds every object header and structure keyword in the file (the scan gives way as it goes). */
  *scan(): Generator<void, void, void> {
    // Each candidate is read forward at once; the header starts are kept as plain numbers.
    const starts: number[] = [];
    yield* headerCandidates(
      this.bytes,
      (start, obj) => {
        const h = this.lexer.headerAt(start);
        if (h && h.after === obj + 3) starts.push(h.start);
      },
      this.objWords,
    );
    yield;
    starts.sort((a, b) => a - b);
    for (let i = 0; i < starts.length; i += 1) if (i === 0 || starts[i] !== starts[i - 1]) this.headers.push(starts[i]);
    // The ends of stream data, found here where the work gives way, for the file's lexer.
    const ends: number[][] = [[], [], []];
    const words = ['endstream', 'endsteam', 'endstrea'];
    for (let w = 0; w < 3; w += 1) yield* offsetsOf(this.bytes, words[w], ends[w]);
    yield;
    this.lexer.presetEnds(mergeEnds(this.bytes, ends[0], ends[1], ends[2]));
    yield;
    yield* keywordOffsets(this.bytes, this.keywords);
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
      const header = isNumberChar(bytes[pos]) ? this.lexer.headerAt(pos) : undefined;
      if (header) {
        if (!header.valid) throw damaged('an object header has no valid object number', pos);
        this.work.object();
        this.tried.add(pos);
        let parsed: ParsedObject;
        try {
          parsed = this.lexer.objectAt(pos)!;
        } catch (error) {
          if (error instanceof PdfToolsError) throw error;
          // The object is there but cannot be parsed (a truncated file, a broken value): it is kept as an
          // undecodable definition, and a reference to it counts as unresolved. Reading goes on after it.
          this.addUndecodable(header, pos, false);
          pos = Math.min(firstAtLeast(this.headers, pos + 1) ?? Infinity, firstAtLeast(this.keywords, pos + 1) ?? Infinity);
          if (pos === Infinity) break;
          continue;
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
      this.junk.push([pos, next]);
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
        if ((count & 4095) === 0) this.work.xrefEntries(4096);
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
    this.work.xrefEntries(count & 4095);
    this.work.section();
    const section: Section = { kind: 'table', offset: at, entries, trailer: undefined };
    this.sections.push(section);
    this.sectionAt.set(at, section);
    return Math.max(i, at + 4);
  }

  /** A trailer dictionary at `at` (the `trailer` keyword); returns the offset after it. */
  private readTrailer(at: number, standalone = false): number {
    this.trailersRead.add(at);
    try {
      const { value, end } = this.lexer.valueAt(skipSpace(this.bytes, at + 7));
      if (value instanceof PdfDict) {
        const table = this.sections.at(-1);
        if (!standalone && table && table.kind === 'table' && !table.trailer && table.offset < at) table.trailer = value;
        else this.standaloneTrailers.push({ offset: at, dict: value });
        this.addTargets(value);
        return end;
      }
    } catch (error) {
      if (error instanceof PdfToolsError) throw error;
    }
    this.repaired = true;
    return at + 7;
  }

  // ---- 2. cross-reference offsets and the header scan ----

  /**
   * Every in-use cross-reference entry must lead to a definition of its object: one read already, or one read
   * now (a hidden definition). An entry that leads to no object header, to another object, or to an object
   * that cannot be parsed is `DAMAGED`. Returns how many hidden definitions were found.
   */
  *checkXrefOffsets(): Generator<void, number, void> {
    let found = 0;
    for (; this.sectionCursor < this.sections.length; this.sectionCursor += 1) {
      const section = this.sections[this.sectionCursor];
      for (const [num, e] of section.entries) {
        if (e.type !== 1) continue;
        yield;
        let header: Header | undefined;
        let other: Header | undefined;
        for (const offset of this.headerOffset > 0 ? [e.offset, e.offset + this.headerOffset] : [e.offset]) {
          if (offset < 0 || offset >= this.bytes.length) continue;
          const h = this.lexer.headerAt(offset);
          if (h && (!h.valid || h.num === num)) {
            header = h;
            break;
          }
          if (h) other ??= h;
        }
        if (header && !header.valid) throw damaged('an object header has no valid object number', header.start);
        if (!header) {
          // The entry does not lead to its object: the file is read from what the scan and the sequence of
          // objects found. When it leads to another object, a reader that does not check the number takes
          // that one: it is filed under this number too. If the object is found nowhere, the entry counts as
          // unresolved (a reader with another header rule may read an object there).
          this.repaired = true;
          this.claimed.add(num);
          if (other && other.valid) {
            if (!this.defsAt.has(other.start)) found += this.readHidden(other.start, true);
            const target = this.defsAt.get(other.start);
            if (target) this.addDefinition({ ...target, num, hidden: true });
          }
          continue;
        }
        if (this.defsAt.has(header.start)) continue;
        found += this.readHidden(header.start, true);
      }
    }
    return found;
  }

  /**
   * Reads every object header found by the scan that is not read yet, wherever it is (also inside a string
   * or another object's stream data, where a reader that rebuilds a broken file may find it). A header that
   * is not valid, or an object that does not parse, is `DAMAGED`.
   */
  *readScannedHeaders(): Generator<void, number, void> {
    let found = 0;
    for (const offset of this.headers) {
      if (this.tried.has(offset) || this.defsAt.has(offset)) continue;
      yield;
      const h = this.lexer.headerAt(offset);
      if (!h) continue;
      if (!h.valid) throw damaged('an object header has no valid object number', offset);
      if (this.defsAt.has(h.start)) continue;
      found += this.readHidden(h.start);
    }
    return found;
  }

  /** Reads the trailer dictionary at every `trailer` keyword in the file not read yet (also inside other data). */
  readAllTrailers(): void {
    for (const at of this.keywords) {
      if (this.trailersRead.has(at) || !keywordAt(this.bytes, at, 'trailer')) continue;
      this.readTrailer(at, true);
    }
  }

  /** Reads a definition at `offset` that the sequence of objects did not reach. */
  private readHidden(offset: number, pointed = false): number {
    if (this.tried.has(offset)) return 0;
    this.tried.add(offset);
    this.work.object();
    let parsed: ParsedObject | undefined;
    try {
      parsed = this.lexer.objectAt(offset);
    } catch (error) {
      if (error instanceof PdfToolsError) throw error;
      // At an offset a cross-reference entry gives, an object that cannot be parsed is kept as undecodable
      // (references to it count as unresolved). Found only by the header scan, it is DAMAGED.
      const h = this.lexer.headerAt(offset);
      if (!pointed || !h) throw damaged('an object cannot be read', offset);
      this.addUndecodable(h, offset, true);
      return 1;
    }
    if (!parsed) return 0;
    this.addParsed(parsed, offset, true);
    return 1;
  }

  /** The candidate values of a referenced /Length: the one in force first, then the others. */
  private lengthsOf = (ref: PdfRef): number[] => {
    const out: number[] = [];
    const inForce = this.resolve(ref);
    if (typeof inForce === 'number') out.push(inForce);
    for (const n of this.numbers(ref)) if (!out.includes(n)) out.push(n);
    return out.slice(0, 4);
  };

  /**
   * Reads again, now that every definition is known, each object whose stream extent depends on a referenced
   * /Length (as pdf.js resolves it: through the cross-reference table, so it may lie later in the file) or
   * that has a nested stream: once for each candidate length, and, for a nested stream, also as qpdf reads it
   * (the dictionary ends in the data) and with every stream ending at the first `endstream`. Each reading is
   * a further candidate definition of the object.
   */
  *rereadStreams(): Generator<void, void, void> {
    for (const d of this.rereads) {
      yield;
      const readings: ReadOptions[] = [];
      const first = this.lexer.objectAt(d.offset, { lengths: this.lengthsOf });
      const choices = Math.max(1, first?.lengthCandidates ?? 1);
      for (let k = 0; k < choices; k += 1) readings.push({ lengths: this.lengthsOf, lengthChoice: k });
      if (d.undecodable) readings.push({ mode: 'noNested' }, { mode: 'first' });
      // The readings are charged to maxValues before they are made, so the limit stops them early.
      this.work.reserveValues((first?.values ?? 0) * readings.length);
      for (const options of readings) {
        this.work.object();
        let parsed: ParsedObject | undefined;
        try {
          parsed = this.lexer.objectAt(d.offset, options);
        } catch (error) {
          if (error instanceof PdfToolsError) throw error;
          continue;
        }
        if (!parsed) continue;
        this.addDefinition({ ...d, value: parsed.value, hidden: true, undecodable: false, alternateOf: d });
        if (parsed.alternate !== undefined) this.addDefinition({ ...d, value: parsed.alternate, hidden: true, undecodable: false, alternateOf: d });
        if (parsed.nestedStream && !d.undecodable) {
          d.undecodable = true;
          this.undecodable.add(d.num);
        }
      }
    }
  }

  /** Every number `v` can be, following references through every definition of each object (at most 8). */
  numbers(v: PdfValue | undefined): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    const visit = (x: PdfValue | undefined, depth: number): void => {
      if (out.length >= 8) return;
      if (typeof x === 'number') {
        if (!out.includes(x)) out.push(x);
      } else if (x instanceof PdfRef && depth < this.work.limits.maxDepth && !seen.has(x.num)) {
        seen.add(x.num);
        for (const d of this.definitionsOf(x.num)) visit(d.value, depth + 1);
      }
    };
    visit(v, 0);
    return out;
  }

  /**
   * Every `obj` keyword in the file (in strings, comments, stream data and junk alike) that is not the header
   * of a definition read is classified once. It counts as unresolved when it lies in bytes the sequence of
   * objects skipped as junk, or when a comment may sit between it and a number before it: it is not itself in
   * a comment, the walk back over whitespace and number characters stops inside a comment on an earlier line,
   * and the token before that comment ends in a number character (qpdf reads such a header; the scan here does
   * not parse it). Otherwise it is ignored: the token before it is neither a number nor such a comment, so it
   * ends a header for no reader. One forward pass maps comments; the classification is linear.
   */
  *classifyObjWords(): Generator<void, void, void> {
    const loose = this.objWords.filter((at) => !this.objOfDefinitions.has(at));
    if (loose.length === 0) return;
    const { map, starts } = yield* commentMap(this.bytes, this.work);
    const b = this.bytes;
    let r = 0;
    let n = 0;
    for (const at of loose) {
      if ((n += 1) % 4096 === 0) yield;
      while (r < this.junk.length && this.junk[r][1] <= at) r += 1;
      if (r < this.junk.length && this.junk[r][0] <= at) {
        this.unaccountedObj += 1;
        continue;
      }
      // The `obj` must not itself lie in a comment, and the walk back over whitespace and number characters
      // must stop inside a comment on an earlier line.
      const q = stopBefore(b, at);
      if (q < 0 || map[q] === 0 || map[at] === 1) continue;
      // Before that comment (and any comments right before it), the last token must end in a number character:
      // the end of a header's number. Each comment line is stepped over at most once for all `obj` together,
      // since the walk stops at the first byte that is neither whitespace nor in a comment.
      let j = lastAtMost(starts, q) - 1;
      for (;;) {
        while (j >= 0 && isWhite(b[j])) j -= 1;
        if (j >= 0 && map[j] === 1) {
          j = lastAtMost(starts, j) - 1;
          continue;
        }
        break;
      }
      if (j >= 0 && isNumberChar(b[j])) this.unaccountedObj += 1;
    }
  }

  /** In-use entries whose object is defined nowhere: each counts as unresolved. */
  unreadableEntries(): number {
    let n = 0;
    for (const num of this.claimed) if (this.definitionsOf(num).length === 0) n += 1;
    return n;
  }

  /** Every trailer dictionary read: of tables, cross-reference streams, and those found by the scan. */
  trailerDicts(): PdfDict[] {
    const out: PdfDict[] = [];
    for (const section of this.sections) if (section.trailer) out.push(section.trailer);
    for (const t of this.standaloneTrailers) out.push(t.dict);
    return out;
  }

  /** Every definition of object `num`, in every revision, hidden ones and those in object streams too. */
  definitionsOf(num: number): Definition[] {
    return this.byNum.get(num) ?? [];
  }

  /**
   * Reads, among the definitions not looked at yet, every stream that may be a cross-reference stream: typed
   * /XRef, or with /W (some readers do not look at /Type). Then every offset that leads to a section (the last
   * startxref, every /Prev and /XRefStm): a table or a stream there is read whatever its type, and an offset
   * that leads to nothing readable is `DAMAGED`. Returns how many sections were added.
   */
  *readXrefStreams(): Generator<void, number, void> {
    const before = this.sections.length;
    for (; this.xrefCursor < this.defs.length; this.xrefCursor += 1) {
      const d = this.defs[this.xrefCursor];
      const dict = d.value;
      if (!(dict instanceof PdfDict) || !dict.stream || d.container) continue;
      if (isName(this.resolve(dict.get('Type')), 'XRef') || dict.has('W')) {
        yield;
        this.readXrefStreamOnce(d, dict);
      }
    }
    if (this.targetCursor === 0 && this.startxrefs.length > 0) this.addTarget(this.startxrefs.at(-1)!);
    for (; this.targetCursor < this.targets.length; this.targetCursor += 1) {
      yield;
      this.readTarget(this.targets[this.targetCursor]);
    }
    return this.sections.length - before;
  }

  private readXrefStreamOnce(d: Definition, dict: PdfDict): void {
    if (this.readXrefStreamDefs.has(d)) return;
    this.readXrefStreamDefs.add(d);
    this.xrefStreams = true;
    for (const v of this.variants(d, dict)) {
      try {
        this.readXrefStream(d, dict, v.data);
      } catch (error) {
        if (v.required || !(error instanceof PdfToolsError) || error.code !== 'DAMAGED') throw error;
      }
    }
    this.addTargets(dict);
  }

  private addTarget(offset: number): void {
    if (this.targetSeen.has(offset)) return;
    this.targetSeen.add(offset);
    this.targets.push(offset);
  }

  /** The /Prev and /XRefStm of a trailer or cross-reference stream dictionary. */
  private addTargets(dict: PdfDict): void {
    for (const key of ['Prev', 'XRefStm']) {
      for (const v of dict.all(key)) {
        for (const at of this.numbers(v)) {
          if (!Number.isSafeInteger(at) || at < 0) throw damaged('a cross-reference offset is not a valid offset');
          this.addTarget(at);
        }
      }
    }
  }

  /** What is at an offset that leads to a cross-reference section: a table, or a stream read as one. */
  private readTarget(target: number): void {
    for (const offset of this.headerOffset > 0 ? [target, target + this.headerOffset] : [target]) {
      if (offset < 0 || offset >= this.bytes.length) continue;
      if (this.sectionAt.has(offset)) return;
      const at = skipSpace(this.bytes, offset);
      if (this.sectionAt.has(at)) return;
      if (keywordAt(this.bytes, at, 'xref')) {
        // A table the sequence of objects did not reach (inside other data): read it and its trailer.
        const end = skipSpace(this.bytes, this.readTable(at));
        if (keywordAt(this.bytes, end, 'trailer')) this.readTrailer(end);
        return;
      }
      const h = this.lexer.headerAt(offset);
      if (!h) continue;
      if (!h.valid) throw damaged('an object header has no valid object number', h.start);
      if (!this.defsAt.has(h.start)) this.readHidden(h.start, true);
      const d = this.defsAt.get(h.start);
      if (d && d.value instanceof PdfDict && d.value.stream) {
        this.readXrefStreamOnce(d, d.value);
        return;
      }
    }
    // Nothing readable there: the file is read from what the scan and the sequence of objects found.
    this.repaired = true;
  }

  /**
   * The data of a structural stream (a cross-reference or object stream), each way it can be read: as found
   * (up to `endstream`, or as long as a direct /Length says), and, when /Length is a reference to another
   * length, as long as that says, which is what a reader that resolves the reference reads. Each reading that
   * is `required` must succeed; when the referenced length gives a reading, that one is required and the
   * reading as found (which no such reader makes) is read too but may fail.
   */
  private variants(d: Definition, dict: PdfDict): { data: Uint8Array; required: boolean }[] {
    const s = dict.stream!;
    const length = dict.get('Length');
    if (length instanceof PdfRef && s.source === this.bytes && !d.container) {
      const n = this.lengthsOf(length)[0];
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n !== s.data.length && s.start + n <= this.bytes.length) {
        // A reader that resolves the length reads that far when `endstream` follows there, and otherwise
        // looks for `endstream` as found here. The reading such a reader makes is required.
        const fits = keywordAt(this.bytes, skipSpace(this.bytes, s.start + n), 'endstream');
        const byLength = this.bytes.subarray(s.start, s.start + n);
        // The required reading comes first.
        return fits
          ? [{ data: byLength, required: true }, { data: s.data, required: false }]
          : [{ data: s.data, required: true }, { data: byLength, required: false }];
      }
    }
    return [{ data: s.data, required: true }];
  }

  /** Runs `read`; when the reading is not required, a `DAMAGED` from it is dropped (limits still stop the call). */
  private *optional(required: boolean, read: () => Generator<void, void, void>): Generator<void, void, void> {
    if (required) return yield* read();
    try {
      yield* read();
    } catch (error) {
      if (!(error instanceof PdfToolsError) || error.code !== 'DAMAGED') throw error;
    }
  }

  private readXrefStream(d: Definition, dict: PdfDict, raw: Uint8Array): void {
    const int = (v: PdfValue | undefined): number | undefined => {
      const x = this.resolve(v);
      return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
    };
    this.work.section();
    const w = this.resolve(dict.get('W'));
    if (w === null || w === undefined) {
      // Without /W it holds no entries (it may be an object stream typed /XRef, read as one elsewhere).
      this.repaired = true;
      return;
    }
    if (!Array.isArray(w) || w.length < 3) throw damaged('a cross-reference stream has no field widths', d.offset);
    const widths = w.slice(0, 3).map(int);
    if (widths.some((x) => x === undefined || x > 8)) throw damaged('a cross-reference stream has wrong field widths', d.offset);
    const [w0, w1, w2] = widths as [number, number, number];
    const rowWidth = w0 + w1 + w2;
    if (rowWidth === 0) throw damaged('a cross-reference stream has wrong field widths', d.offset);
    const index = this.resolve(dict.get('Index'));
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
    const { names, parms } = filtersOf(dict, (v) => this.resolve(v));
    const data = decode(raw, names, parms, this.work);
    const rows = Math.floor(data.length / rowWidth);
    if (rows < total) this.repaired = true;
    // Entries are charged for what the data holds, not for what /Index or /Size declares.
    this.work.xrefEntries(Math.min(rows, total));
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
        if ((row & 65535) === 65535) this.work.checkpoint();
        if (entries.has(num)) continue;
        if (type === 0) entries.set(num, { type: 0 });
        else if (type === 1) entries.set(num, { type: 1, offset: second });
        else if (type === 2) entries.set(num, { type: 2, stream: second, index: third });
      }
    }
    const section: Section = { kind: 'stream', offset: d.offset, entries, trailer: dict };
    this.sections.push(section);
    if (!this.sectionAt.has(d.offset)) this.sectionAt.set(d.offset, section);
  }

  // ---- the cross-reference chain ----

  private findSection(offset: number): Section | undefined {
    for (const o of this.headerOffset > 0 ? [offset, offset + this.headerOffset] : [offset]) {
      if (o < 0 || o >= this.bytes.length) continue;
      const s = this.sectionAt.get(o) ?? this.sectionAt.get(skipSpace(this.bytes, o));
      if (s) return s;
      const h = this.lexer.headerAt(o);
      if (h && this.sectionAt.has(h.start)) return this.sectionAt.get(h.start);
    }
    return undefined;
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
        const x = this.resolve(s.trailer?.get('XRefStm'));
        const hybrid = typeof x === 'number' ? this.findSection(x) : undefined;
        if (hybrid && hybrid.kind === 'stream' && !visited.has(hybrid)) {
          s.hybrid = hybrid;
          visited.add(hybrid);
        }
      }
      const prev = this.resolve(s.trailer?.get('Prev'));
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
      // /Encrypt naming an object defined nowhere: pdf.js opens the file as not encrypted, and so is it read
      // here; the dangling reference counts as unresolved (a trailer reference), so a strict consumer refuses.
      if (this.definitionsOf(encValue.num).length === 0) return null;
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
  streamData(d: Definition | undefined, dict: PdfDict, raw?: Uint8Array): Uint8Array {
    const resolve = (v: PdfValue | undefined): PdfValue => this.resolve(v);
    let { names, parms } = filtersOf(dict, resolve);
    let data = raw ?? dict.stream!.data;
    if (d && this.security && this.encrypted(d)) {
      ({ data, names, parms } = decryptStream(this.security, d.num, d.gen, dict, data, names, parms, resolve));
    }
    return decode(data, names, parms, this.work);
  }

  // ---- 3. object streams ----

  /**
   * Reads every stream that may be an object stream, whatever its /Type, also those found inside object
   * streams: typed /ObjStm, pointed into by a compressed-object entry of any section, or with /N and /First
   * (resolved through references). Some readers do not look at /Type, so a stream typed otherwise (even
   * /XRef) is read as an object stream too when it could be one. Then every compressed-object entry must
   * lead to an object read from its object stream at its index; one that does not is `DAMAGED`.
   */
  *readObjectStreams(): Generator<void, void, void> {
    const containers = new Set<number>();
    for (const section of this.sections) for (const e of section.entries.values()) if (e.type === 2) containers.add(e.stream);
    for (let i = 0; i < this.defs.length; i += 1) {
      const d = this.defs[i];
      if (this.readObjectStreamDefs.has(d)) continue;
      this.readObjectStreamDefs.add(d);
      const dict = d.value;
      if (!(dict instanceof PdfDict) || !dict.stream) continue;
      // /N and /First as each candidate definition gives them: the one in force first, then the others.
      const n = this.resolve(dict.get('N'));
      const first = this.resolve(dict.get('First'));
      const combos: [number, number][] = [];
      if (typeof n === 'number' && typeof first === 'number') combos.push([n, first]);
      for (const cn of this.numbers(dict.get('N'))) {
        for (const cf of this.numbers(dict.get('First'))) {
          if (combos.length < 4 && !combos.some(([a, b]) => a === cn && b === cf)) combos.push([cn, cf]);
        }
      }
      const typed = isName(this.resolve(dict.get('Type')), 'ObjStm') || containers.has(d.num);
      if (!typed && combos.length === 0) continue;
      if (combos.length === 0) throw damaged('an object stream has a wrong header', d.offset);
      yield;
      this.objectStreams = true;
      const variants = this.variants(d, dict);
      for (let c = 0; c < combos.length; c += 1) {
        for (let v = 0; v < variants.length; v += 1) {
          // A further reading of the stream object (an alternate definition) is read as a further reading of
          // its members: they add only what the first reading lacks.
          const required = variants[v].required && c === 0 && !d.alternateOf;
          yield* this.optional(required, () => this.readObjectStream(d, dict, variants[v].data, !required, combos[c][0], combos[c][1]));
        }
      }
    }
    // Every compressed-object entry must lead to its object. A member whose header gives another number is
    // filed under the entry's number too: some readers take the member at the index whatever its number.
    const held = new Map<string, Definition[]>();
    for (const d of this.defs) {
      if (!d.container) continue;
      const key = `${d.container.num} ${d.index}`;
      const list = held.get(key);
      if (list) list.push(d);
      else held.set(key, [d]);
    }
    for (const section of this.sections) {
      for (const [num, e] of section.entries) {
        if (e.type !== 2) continue;
        for (const member of held.get(`${e.stream} ${e.index}`) ?? []) {
          if (member.num !== num && !this.definitionsOf(num).some((x) => x.container === member.container && x.index === member.index)) {
            this.addDefinition({ ...member, num });
          }
        }
      }
    }
    for (const section of this.sections) {
      for (const [, e] of section.entries) {
        if (e.type === 2 && !held.has(`${e.stream} ${e.index}`)) throw damaged('a compressed-object entry leads to no object', section.offset);
      }
    }
    // Lookups made before the objects in object streams were known are dropped.
    this.inForceCache.clear();
  }

  private *readObjectStream(d: Definition, dict: PdfDict, raw: Uint8Array, alternate: boolean, n: number, first: number): Generator<void, void, void> {
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(first) || first < 0) {
      throw damaged('an object stream has a wrong header', d.offset);
    }
    this.work.announce(n);
    const data = this.streamData(d, dict, raw);
    const pairs: [number, number][] = [];
    let at = 0;
    for (let i = 0; i < n; i += 1) {
      const num = intAt(data, skipSpace(data, at), 10);
      const off = num && intAt(data, skipSpace(data, num.end), 10);
      if (!num || !off) throw damaged('an object stream has a wrong header', d.offset);
      pairs.push([num.value, off.value]);
      at = off.end;
      if ((i & 4095) === 4095) this.work.checkpoint();
    }
    const lexer = (this.streamLexer ??= new Lexer(data, this.work));
    lexer.reset(data);
    for (let i = 0; i < pairs.length; i += 1) {
      yield;
      this.work.object();
      const [num, off] = pairs[i];
      const offset = first + off;
      if (offset >= data.length) throw damaged('an object stream has a wrong offset', d.offset);
      let value: PdfValue;
      let odd: boolean;
      let alternateValue: PdfValue | undefined;
      try {
        const r = lexer.valueAt(offset, { lengths: this.lengthsOf });
        ({ value, alternate: alternateValue } = r);
        // pdf.js reads a member only within its slot (up to the next member's offset): a member that runs past
        // it, or holds a nested stream, is one pdf.js gives up on.
        const slotEnd = i + 1 < pairs.length ? first + pairs[i + 1][1] : data.length;
        odd = r.odd || r.nestedStream || r.valueEnd > slotEnd;
      } catch (error) {
        if (error instanceof PdfToolsError) throw error;
        throw damaged('an object in an object stream cannot be read', d.offset);
      }
      // In a reading of the stream that no reader makes for sure (the second of two), a member cut off by
      // that reading is left out.
      if (odd && alternate) continue;
      // Objects read from the second reading of a stream are hidden: they are not what a reader that takes
      // the data as found sees.
      // A member read from the second reading of the stream is a further reading of the member at the same
      // index in the first: it adds only what it has beyond that one.
      const earlier = alternate ? this.firstReading.get(`${d.num} ${d.offset} ${i}`) : undefined;
      const member: Definition = { num, gen: 0, value, offset: d.offset, order: d.order + (i + 1) / (pairs.length + 2), hidden: d.hidden || alternate, container: d, index: i, ...(odd ? { undecodable: true } : {}), ...(earlier ? { alternateOf: earlier } : {}) };
      this.addDefinition(member);
      if (!alternate) this.firstReading.set(`${d.num} ${d.offset} ${i}`, member);
      if (alternateValue !== undefined) this.addDefinition({ ...member, value: alternateValue, hidden: true, undecodable: false, alternateOf: member });
      if (odd) {
        this.undecodable.add(num);
        this.repaired = true;
      }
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
