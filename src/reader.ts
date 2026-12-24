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

import { eachOffset, endsToken, firstAtLeast, intAt, isDelimiter, isDigit, isWhite, keywordAt, skipSpace, skipSpaceBounded, WINDOW } from './bytes.ts';
import { decryptStream, openSecurity, revisionOf, type SecurityHandler } from './crypt.ts';
import { damaged, limitError, PdfToolsError } from './errors.ts';
import { MAX_COMMENTS, plainObjectStreamHeader } from './canonical.ts';
import { decode, filtersOf, flateIsWhole } from './filters.ts';
import { digitsOnly, Lexer, LONG, pdfNumber, plainGap, spaceOnly, streamEnds, type Header, type ParsedObject, type ReadOptions } from './lexer.ts';
import { isName, PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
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
  /** A further reading made because pdf.js and qpdf read the object's syntax differently (not another length). */
  syntax?: boolean;
  /** Syntax in it that readers read differently (see ValueReading in lexer.ts). */
  irregular?: boolean;
  /** Read with its header, and no `endobj` followed its value. */
  unended?: boolean;
  /** For a member of an object stream: its value is a whole number written in digits only. */
  digits?: boolean;
  /** Whether the object after its header (for a member, its slot) is in the canonical form (see canonical.ts). */
  plain?: boolean;
  /** For an object stream: whether the header of numbers its data begins with is in the canonical form. */
  membersPlain?: boolean;
}

/** A cross-reference entry; for an object in use, `odd` when its fields are not written in 10 and 5 digits. */
type Entry = { type: 0 } | { type: 1; offset: number; gen: number; odd?: boolean } | { type: 2; stream: number; index: number };

/** White space or a delimiter: where a name or number token ends. */
const tokenEnds = (c: number | undefined): boolean =>
  c === undefined || c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20 || c === 0x2f || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x28 || c === 0x29 || c === 0x25;
const isSpace = (c: number | undefined): boolean => c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;

/** Places (and array elements) plainIntegers looks at between two yields; a power of two. */
const PLACES_PER_STEP = 4096;

/**
 * Whether the integers of dictionary `dict`, written as `text`, are written as every reader reads them: each of
 * `keys` present at most once, as a whole number in digits, directly (not a reference, not `6.0` or `+6`), and
 * each of `arrays` an array of such numbers. qpdf refuses a trailer whose /Size is a reference or a real
 * number; other readers read an offset or a count written otherwise differently, or not at all.
 *
 * It yields every PLACES_PER_STEP places looked at (a dictionary may repeat a key any number of times).
 */
export function* plainIntegers(dict: PdfDict, text: Uint8Array, keys: string[], arrays: string[] = []): Generator<void, boolean, void> {
  const buf = Buffer.from(text.buffer, text.byteOffset, text.length);
  let looked = 0;
  /** Whether the token at `at` is digits only, and where it ends. */
  const digitsAt = (at: number): number => {
    let j = at;
    while (j < buf.length && buf[j] >= 0x30 && buf[j] <= 0x39) j += 1;
    return j > at && tokenEnds(buf[j]) ? j : -1;
  };
  // The keys, then the arrays.
  for (let q = 0; q < keys.length + arrays.length; q += 1) {
    const isArray = q >= keys.length;
    const key = isArray ? arrays[q - keys.length] : keys[q];
    const all = dict.all(key);
    if (all.length === 0) continue;
    if (isArray ? all.length !== 1 || !Array.isArray(all[0]) || !all[0].every((x) => typeof x === 'number') : all.length !== 1 || typeof all[0] !== 'number') return false;
    // Each place `/key` is written, as a whole name: the offset after it and its white space. Every occurrence
    // counts, also one that is the start of a longer name.
    const at: number[] = [];
    const word = `/${key}`;
    for (let i = buf.indexOf(word, 0, 'latin1'); i >= 0; i = buf.indexOf(word, i + 1, 'latin1')) {
      if ((++looked & (PLACES_PER_STEP - 1)) === 0) yield;
      let j = i + 1 + key.length;
      if (!tokenEnds(buf[j])) continue;
      while (isSpace(buf[j])) j += 1;
      at.push(j);
    }
    if (at.length === 0) return false;
    for (const x of at) {
      if ((++looked & (PLACES_PER_STEP - 1)) === 0) yield;
      if (!isArray) {
        if (digitsAt(x) < 0) return false;
        continue;
      }
      if (buf[x] !== 0x5b) return false;
      let j = x + 1;
      for (;;) {
        while (isSpace(buf[j])) j += 1;
        if (buf[j] === 0x5d) break;
        const e = digitsAt(j);
        if (e < 0) return false;
        j = e;
        if ((++looked & (PLACES_PER_STEP - 1)) === 0) yield;
      }
    }
  }
  return true;
}

/** After spaces at `at`, one end of line (LF, CR LF or CR): the offset after it, or -1. */
function lineEndAt(b: Uint8Array, at: number): number {
  let i = at;
  while (b[i] === 0x20) i += 1;
  if (b[i] === 0x0d) return b[i + 1] === 0x0a ? i + 2 : i + 1;
  return b[i] === 0x0a ? i + 1 : -1;
}

interface Section {
  kind: 'table' | 'stream';
  offset: number;
  entries: Map<number, Entry>;
  trailer: PdfDict | undefined;
  /** For a table: where its `trailer` keyword is. */
  trailerAt?: number;
  /** For a table: the cross-reference stream its /XRefStm names (a hybrid-reference file). */
  hybrid?: Section;
}

export interface Trailer {
  Root?: PdfValue;
  Info?: PdfValue;
  Encrypt?: PdfValue;
  ID?: PdfValue;
  /** Read for the description of embedded files only. */
  Size?: PdfValue;
}

/** Whether `c` can be part of a number token. */
const isNumberChar = (c: number | undefined): boolean => isDigit(c) || c === 0x2b || c === 0x2d || c === 0x2e;

/** The most readings of one `obj` that become definitions; an `obj` with more counts as unresolved. */
const MAX_READINGS = 16;

/**
 * Records that object `num` has a definition read from object stream `container` at `index`. Returns whether
 * it was not recorded before.
 */
function fileUnder(filed: Map<Definition, Set<string>>, container: Definition, num: number, index: number): boolean {
  let keys = filed.get(container);
  if (!keys) filed.set(container, (keys = new Set()));
  const key = `${num} ${index}`;
  if (keys.has(key)) return false;
  keys.add(key);
  return true;
}

const isEol = (c: number): boolean => c === 0x0a || c === 0x0d;

/** A run of number characters: [start, end). */
interface Run {
  start: number;
  end: number;
}

/** One reading of the header before an `obj`: the object number and generation, and where the number starts. */
interface Reading {
  num: number;
  gen: number;
  start: number;
}

/** NUL, HT, VT, FF and SP: whitespace for some reader, within a line. */
const isLineSpace = (c: number): boolean => c === 0x00 || c === 0x09 || c === 0x0b || c === 0x0c || c === 0x20;

/** Bytes (and lines) the walk up from an `obj` covers between two yields. */
const WALK_STRETCH = 1 << 16;

/** LF, CR and `%`, the bytes LastBefore looks for. */
const LINE_BYTES = [0x0a, 0x0d, 0x25] as const;

/**
 * For each of LF, CR and `%` (k = 0, 1, 2): the offset of the last such byte before `at`, or -1, for a sequence of
 * calls whose `at` never decreases. Each part of the data is searched once, natively, whatever the calls.
 */
export class LastBefore {
  private readonly whole: Buffer;
  private readonly last = [-1, -1, -1];
  /** Every byte before searched[k] has been searched for the k-th byte. */
  private readonly searched = [0, 0, 0];

  constructor(bytes: Uint8Array) {
    this.whole = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  of(k: 0 | 1 | 2, at: number): number {
    const from = this.searched[k];
    if (at > from) {
      const r = this.whole.subarray(from, at).lastIndexOf(LINE_BYTES[k]);
      if (r >= 0) this.last[k] = from + r;
      this.searched[k] = at;
    }
    return this.last[k];
  }
}

/**
 * Limits on a value two trailers are compared by (/Encrypt written directly, the first string of /ID): how deep
 * it nests, how many values it holds, and how many bytes its strings are written in. A value beyond them is
 * not compared, and counts as differing, so that the comparison never decodes more than this for one trailer.
 */
const MAX_COMPARED_DEPTH = 8;
const MAX_COMPARED_VALUES = 256;
const MAX_COMPARED_STRING_BYTES = 4096;

/** A value prepared once to compare others with: its strings decoded, its limits already checked. */
type Prepared =
  | { kind: 'plain'; value: null | boolean | number }
  | { kind: 'ref'; num: number; gen: number }
  | { kind: 'name' | 'word'; text: string }
  | { kind: 'string'; bytes: Uint8Array }
  | { kind: 'array'; items: Prepared[] }
  | { kind: 'dict'; keys: string[]; items: Prepared[] };

/**
 * `value` prepared for comparison (see `alike`), or undefined when it is beyond the limits above or holds a
 * stream. `used` counts its values and the bytes its strings are written in.
 */
function prepare(value: PdfValue, depth: number, used: { values: number; stringBytes: number }): Prepared | undefined {
  used.values += 1;
  if (used.values > MAX_COMPARED_VALUES || depth > MAX_COMPARED_DEPTH) return undefined;
  if (value === null || typeof value !== 'object') return { kind: 'plain', value };
  if (value instanceof PdfRef) return { kind: 'ref', num: value.num, gen: value.gen };
  if (value instanceof PdfName) return { kind: 'name', text: value.name };
  if (value instanceof PdfKeyword) return { kind: 'word', text: value.word };
  if (value instanceof PdfString) {
    used.stringBytes += value.written;
    return used.stringBytes > MAX_COMPARED_STRING_BYTES ? undefined : { kind: 'string', bytes: value.bytes() };
  }
  const items: Prepared[] = [];
  const list = Array.isArray(value) ? value : value.stream ? undefined : value.entries.map(([, v]) => v);
  if (!list) return undefined;
  for (const v of list) {
    const item = prepare(v, depth + 1, used);
    if (!item) return undefined;
    items.push(item);
  }
  return Array.isArray(value) ? { kind: 'array', items } : { kind: 'dict', keys: value.entries.map(([key]) => key), items };
}

/**
 * Whether `value` is written like the prepared one: the same reference (number and generation), name, number,
 * boolean, keyword or null, a string of the same bytes, an array of values written alike, or a dictionary (not
 * a stream) with the same keys in the same order and values written alike. A reference and the value it leads
 * to differ. A string is decoded only when it is written in at least as many bytes as the prepared one holds
 * and within the limit, so a value is never decoded beyond the limits above; beyond them it differs.
 */
function alike(value: PdfValue, to: Prepared, used: { values: number; stringBytes: number }): boolean {
  used.values += 1;
  if (used.values > MAX_COMPARED_VALUES) return false;
  if (value === null || typeof value !== 'object') return to.kind === 'plain' && to.value === value;
  if (value instanceof PdfRef) return to.kind === 'ref' && to.num === value.num && to.gen === value.gen;
  if (value instanceof PdfName) return to.kind === 'name' && to.text === value.name;
  if (value instanceof PdfKeyword) return to.kind === 'word' && to.text === value.word;
  if (value instanceof PdfString) {
    if (to.kind !== 'string' || value.written < to.bytes.length) return false;
    used.stringBytes += value.written;
    if (used.stringBytes > MAX_COMPARED_STRING_BYTES) return false;
    const bytes = value.bytes();
    if (bytes.length !== to.bytes.length) return false;
    for (let i = 0; i < bytes.length; i += 1) if (bytes[i] !== to.bytes[i]) return false;
    return true;
  }
  if (Array.isArray(value)) {
    if (to.kind !== 'array' || to.items.length !== value.length) return false;
    for (let i = 0; i < value.length; i += 1) if (!alike(value[i], to.items[i], used)) return false;
    return true;
  }
  if (to.kind !== 'dict' || value.stream || to.keys.length !== value.entries.length) return false;
  for (let i = 0; i < value.entries.length; i += 1) {
    if (value.entries[i][0] !== to.keys[i] || !alike(value.entries[i][1], to.items[i], used)) return false;
  }
  return true;
}

/** The first element of a trailer's /ID when /ID is an array and that element is a string. */
function firstId(trailer: PdfDict): PdfString | undefined {
  const id = trailer.get('ID');
  return Array.isArray(id) && id[0] instanceof PdfString ? id[0] : undefined;
}

/**
 * The offsets where `word` (`xref`, `trailer` or `startxref`) stands as a keyword, added to `out` in order: after
 * the start of data, whitespace or a delimiter, and before the end of data, whitespace or a delimiter (so not
 * the `xref` inside `startxref`). Each occurrence is tested as it is found; gives way after each search window.
 * `count`, when given, is called for each keyword before it is added (it may throw to stop the search).
 */
export function* keywordOffsets(bytes: Uint8Array, word: string, out: number[], count?: () => void): Generator<void, void, void> {
  yield* eachOffset(bytes, word, (at) => {
    const before = bytes[at - 1];
    if (!((at === 0 || isWhite(before) || isDelimiter(before)) && endsToken(bytes[at + word.length]))) return;
    count?.();
    out.push(at);
  });
}

/** Whether two trailer values (/Root, /Encrypt, /ID) are the same: the same reference, or equal strings in an equal array. */
function sameTrailerValue(a: PdfValue | undefined, b: PdfValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a instanceof PdfRef || b instanceof PdfRef) return a instanceof PdfRef && b instanceof PdfRef && a.num === b.num && a.gen === b.gen;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameTrailerValue(x, b[i]));
  }
  if (a instanceof PdfString && b instanceof PdfString) return Buffer.from(a.bytes()).equals(Buffer.from(b.bytes()));
  return false;
}

export class Reader {
  readonly bytes: Uint8Array;
  readonly work: Work;
  readonly headerOffset: number;
  readonly lexer: Lexer;
  readonly defs: Definition[] = [];
  private readonly defsAt = new Map<number, Definition>();
  /** Every definition of a number: a single one as itself, an array from the second on. */
  private readonly byNum = new Map<number, Definition | Definition[]>();
  private tried = new Set<number>();
  private readonly sections: Section[] = [];
  private readonly sectionAt = new Map<number, Section>();
  private readonly standaloneTrailers: { offset: number; dict: PdfDict }[] = [];
  /** The trailer dictionary of the section the last `startxref` leads to. */
  private decidingTrailer: PdfDict | undefined;
  private readonly startxrefs: number[] = [];
  private readonly readXrefStreamDefs = new Set<Definition>();
  /** The definitions readObjectStreams has looked at, while it runs (let go when it ends). */
  private readObjectStreamDefs = new Set<Definition>();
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
  private objOfDefinitions = new Set<number>();
  /** The byte ranges the sequence of objects skipped as junk, in order. */
  private readonly junk: [number, number][] = [];
  /** `obj` keywords not accounted for that may begin an object a reader reads (see classifyObjWords). */
  unaccountedObj = 0;
  /** Readings of headers from the backward enumeration, read as definitions by readScannedHeaders. */
  private readonly readings: { objAt: number; list: Reading[] }[] = [];
  /** `obj` keywords whose header has more than one reading, or a `%` among its lines: each counts. */
  ambiguousObj = 0;
  /** (objAt, num, gen) of every definition read with its header, for the `obj` keywords in `readings`. */
  private readonly readKeys = new Set<string>();
  private readonly readingObjs = new Set<number>();
  /** Every `xref`, `trailer` and `startxref` that stands as a keyword: one list for each word, in file order. */
  private readonly xrefWords: number[] = [];
  private readonly trailerWords: number[] = [];
  private readonly startxrefWords: number[] = [];
  private entries = new Map<number, Entry>();
  /** One lexer for the data of every object stream, pointed at each in turn. */
  private streamLexer: Lexer | undefined;
  private chainLength = 0;
  private chainBroken = false;
  private readonly inForceCache = new Map<number, Definition | null>();
  /** Objects whose lookup finds no definition where the cross-reference chain points (the file needs repair). */
  private readonly repairing = new Set<number>();
  /**
   * While set, lookups only note what they find: the description of the embedded files looks up objects 0.1.0
   * never looked up, and must leave what the inspection reports as it was.
   */
  quiet = false;

  /** Whether any lookup, quiet or not, found an object the file needs repair to reach. */
  repairNoted(): boolean {
    return this.repaired || this.repairing.size > 0;
  }
  /** Object numbers that have a definition which could not be parsed. */
  readonly undecodable = new Set<number>();
  repaired = false;
  /**
   * Set when the page tree has a kid that is not a dictionary: the inspection reports the file repaired, as it
   * did, but this is about pages, not about the file's structure.
   */
  pagesRepaired = false;
  /** Whether a cross-reference stream's data is not exactly as long as its entries declare. */
  xrefStreamSizes = false;
  /**
   * Whether the trailers needed repair: trailers that disagree on /Encrypt or /ID. Damage to one section is noted by
   * its offset in `damagedSections`, so that a damaged section the chain does not use (an older, replaced one) does not
   * count against the chain; a target that leads to no section breaks the chain where the chain uses it.
   */
  sectionDamage = false;
  /** Offsets of sections that needed repair: a table subsection shorter than it says, a table whose trailer could not be read, a cross-reference stream without /W or with fewer rows than its entries. */
  private damagedSections = new Set<number>();
  /**
   * Offsets of tables whose only departure from the one form is spaces before the end of line of a subsection
   * header (`0 437 \n`, as some producers write it): readers read them alike. Counted in `xrefTableForm` for the
   * description, and refused by the whole form, but not damage to the chain for an ordinary update.
   */
  private spacedSections = new Set<number>();
  /** Whether the table being read has a subsection header with spaces before its end of line (see spacedSections). */
  private tableSpaced = false;
  /** Whether a trailer's syntax is read differently by pdf.js and qpdf. */
  trailerSyntax = false;
  /** Whether a cross-reference table entry is not written as 10 digits, 5 digits and n or f, then an end of line. */
  xrefTableForm = false;
  /** Whether a cross-reference stream has an entry of a type other than 0, 1 or 2 (readers drop it or refuse the file). */
  xrefEntryType = false;
  /**
   * Whether a trailer's /Size is missing, or an integer of a trailer, a cross-reference stream or an object
   * stream (/Size, /Prev, /XRefStm, /W, /Index, /N, /First) is not a whole number written in digits directly.
   */
  trailerSize = false;
  /** The trailer of the section the chain starts from (for a cross-reference stream, its dictionary). */
  newestTrailer: PdfDict | undefined;
  /** The sections of the chain, with the cross-reference streams of hybrid files. */
  private chainSections: Section[] = [];

  /**
   * Whether every cross-reference stream of the chain is listed, as in use at its own offset, by the entries in
   * force (qpdf warns when the entry for a cross-reference stream itself is missing).
   */
  xrefStreamsListed(): boolean {
    for (const sec of this.chainSections) {
      if (sec.kind !== 'stream') continue;
      const d = this.defsAt.get(sec.offset);
      const e = d ? this.entries.get(d.num) : undefined;
      if (!d || !e || e.type !== 1 || e.offset !== sec.offset) return false;
    }
    return true;
  }
  /** Whether startxref, a /Prev or an /XRefStm gives an offset that is not exactly that of its section. */
  chainOffsets = false;
  /**
   * Whether the `xref` keyword of a table of the chain, at the offset startxref or a /Prev gives, follows white space
   * other than an end of line (`endobj xref`, as some producers write it). Not counted in `chainOffsets`; the
   * description and the whole form count it as such, an ordinary update does not.
   */
  xrefAfterSpace = false;
  /**
   * Whether an object stream holds an object of its own number, an entry gives an object as held by itself, an
   * object stream lacks `/Type /ObjStm` (pypdf does not read it then), or its header gives another number than the
   * entry for an index.
   */
  objectStreamForm = false;
  /** The most bytes an object stream or a cross-reference stream decoded to. */
  largestDecoded = 0;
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
    this.repairing.delete(d.num);
    const had = this.byNum.get(d.num);
    if (had === undefined) this.byNum.set(d.num, d);
    else if (Array.isArray(had)) had.push(d);
    else this.byNum.set(d.num, [had, d]);
  }

  /**
   * Drops the tables only the reading of the structure uses (offsets tried, the `obj` of every definition): called
   * once the structure is read, nothing reads them after.
   */
  releaseStructureTables(): void {
    this.tried = new Set<number>();
    this.objOfDefinitions = new Set<number>();
  }

  private addParsed(parsed: ParsedObject, offset: number, hidden: boolean, keyed = true): void {
    this.objOfDefinitions.add(parsed.objAt);
    if (this.readingObjs.has(parsed.objAt)) this.readKeys.add(`${parsed.objAt}:${parsed.num}:${parsed.gen}`);
    const d: Definition = { num: parsed.num, gen: parsed.gen, value: parsed.value, offset, order: offset, hidden, ...(parsed.irregular ? { irregular: true } : {}), ...(parsed.plain ? { plain: true } : {}), ...(parsed.endobj ? {} : { unended: true }) };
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
    if (keyed || !this.defsAt.has(offset)) this.defsAt.set(offset, d);
    this.addDefinition(d);
    // Where pdf.js and qpdf read the syntax differently, qpdf's reading is a further candidate definition.
    if (parsed.alternate !== undefined) this.addDefinition({ ...d, value: parsed.alternate, hidden: true, undecodable: false, alternateOf: d, syntax: true });
    const s = parsed.value instanceof PdfDict ? parsed.value.stream : undefined;
    if (s && s.declaredLength !== undefined && s.declaredLength !== s.data.length) this.repaired = true;
  }

  private addUndecodable(header: Header, offset: number, hidden: boolean, keyed = true): void {
    this.objOfDefinitions.add(header.after - 3);
    if (this.readingObjs.has(header.after - 3)) this.readKeys.add(`${header.after - 3}:${header.num}:${header.gen}`);
    const d: Definition = { num: header.num, gen: header.gen, value: null, offset, order: offset, hidden, undecodable: true };
    if (keyed || !this.defsAt.has(offset)) this.defsAt.set(offset, d);
    this.addDefinition(d);
    this.undecodable.add(header.num);
    this.repaired = true;
  }

  /**
   * For each `obj` that stands as a keyword (followed by a delimiter, whitespace, a digit or the end of data;
   * preceded by whitespace, a number character or a delimiter), every reading of the bytes before it as
   * `<number> [separators] <number> [separators] obj`, without choosing a tokenisation: separators are
   * whitespace and comments, and a comment may start at any `%` (so a number after a `%` may be a token, or
   * comment content). Every number start is read forwards by the lexer, exactly as pdf.js tokenises, and kept
   * in `starts` when it reaches this `obj`; every reading is also kept for readScannedHeaders, which reads the
   * value after `obj` under each number. An `obj` with more than one reading, or with a `%` on the lines its
   * header spans, counts as ambiguous. See docs/syntax.md, "Which number a header defines".
   *
   * Cost: the walk from an `obj` goes back over its own line and up over lines that may be only separators
   * (blank, or whose first byte that is not whitespace is `%`) to the first that may not; that line holds an
   * `obj` of no other walk, so every byte is walked a bounded number of times, and the readings are capped.
   */
  private *headerReadings(starts: number[]): Generator<void, void, void> {
    const b = this.bytes;
    // The last line end and the last % before each obj (native searches, each byte searched once).
    const lastBefore = new LastBefore(b);
    // Bytes walked back from the `obj` keywords over white space and number characters: a yield every WALK_STRETCH
    // (a run before one `obj` may be as long as the file).
    let back = 0;
    let backMark = WALK_STRETCH;
    let seen = 0;
    // Each occurrence of `obj` is handled as it is found, in order, one window at a time with a yield between
    // windows (windows overlap by two bytes, so an occurrence across a border is found once, in the next).
    const whole = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    let prev = -1;
    for (let w = 0; w < whole.length; w += WINDOW) {
      const view = whole.subarray(w, Math.min(whole.length, w + WINDOW + 2));
      for (let pos = view.indexOf('obj', 0, 'latin1'); pos >= 0; pos = view.indexOf('obj', pos + 1, 'latin1')) {
        const at = w + pos;
        if (at <= prev) continue;
        prev = at;
        if ((seen += 1) % 4096 === 0) {
          this.work.checkpoint();
          yield;
        }
        const next = b[at + 3];
        if (!(next === undefined || endsToken(next) || isDigit(next))) continue;
        const before = b[at - 1];
        if (!(at === 0 || isWhite(before) || isNumberChar(before) || isDelimiter(before))) continue;
        this.work.objKeyword();
        this.objWords.push(at);
        // The starts of the two runs of number characters right before it, over whitespace only: read forwards
        // (this also finds headers whose numbers are not valid, which are DAMAGED).
        let j = at - 1;
        let triedAt = -1;
        let tried: Header | undefined;
        for (let runs = 0; runs < 2 && j >= 0; runs += 1) {
          while (j >= 0 && isWhite(b[j])) {
            j -= 1;
            if (++back >= backMark) {
              backMark = back + WALK_STRETCH;
              yield;
            }
          }
          const end = j;
          while (j >= 0 && isNumberChar(b[j])) {
            j -= 1;
            if (++back >= backMark) {
              backMark = back + WALK_STRETCH;
              yield;
            }
          }
          if (j === end) break;
          let h = this.lexer.headerQuick(j + 1);
          if (h === LONG) h = yield* this.lexer.headerSteps(j + 1);
          triedAt = j + 1;
          tried = h;
          if (h && h.after === at + 3 && starts[starts.length - 1] !== h.start) starts.push(h.start);
        }
        const { list, pct, over } = yield* this.readingsOf(at);
        if (list.length === 0) continue;
        // Readings the lexer confirms forwards are read by readScannedHeaders from `starts`; only the others are kept.
        let others: Reading[] | undefined;
        for (const r of list) {
          let h = r.start === triedAt ? tried : this.lexer.headerQuick(r.start);
          if (h === LONG) h = yield* this.lexer.headerSteps(r.start);
          const confirmed = h !== undefined && h.after === at + 3 && h.num === r.num && h.gen === r.gen;
          if (h && h.after === at + 3 && starts[starts.length - 1] !== h.start) starts.push(h.start);
          if (!confirmed) (others ??= []).push(r);
        }
        if (others) {
          this.readings.push({ objAt: at, list: others });
          this.readingObjs.add(at);
        }
        let percent = pct;
        if (!percent) percent = lastBefore.of(2, at) > Math.max(lastBefore.of(0, at), lastBefore.of(1, at));
        let distinct = false;
        for (const r of list) if (r.num !== list[0].num || r.gen !== list[0].gen) distinct = true;
        if (distinct || percent || over) {
          this.ambiguousObj += 1;
          // Each further reading becomes a definition: charged now, so that a file of them stops early.
          for (let i = 1; i < list.length; i += 1) this.work.object();
        }
      }
      yield;
    }
  }

  /** The readings of the header before the `obj` at `at`, whether a `%` was on the lines walked, and whether the cap was hit. */
  private *readingsOf(at: number): Generator<void, { list: Reading[]; pct: boolean; over: boolean }, void> {
    const b = this.bytes;
    const list: Reading[] = [];
    let pct = false;
    let over = false;
    // The generation: the number run right before obj on its own line, or runs on the lines above.
    const gens: Run[] = [];
    // The white space walked back over within a line: a yield every WALK_STRETCH bytes.
    let back = 0;
    let backMark = WALK_STRETCH;
    let k = at - 1;
    while (k >= 0 && isLineSpace(b[k])) {
      k -= 1;
      if (++back >= backMark) {
        backMark = back + WALK_STRETCH;
        yield;
      }
    }
    if (k >= 0 && isNumberChar(b[k])) gens.push(this.runEndingAt(k));
    else if (k < 0 || isEol(b[k])) {
      const w = yield* this.walkUp(k + 1, gens);
      pct ||= w.pct;
      over ||= w.over;
    }
    for (const g of gens) {
      const gt = this.lastTokens(g);
      if (gt.length === 0) continue;
      const gen = gt[gt.length - 1];
      const nums: { value: number; start: number }[] = [];
      if (gt.length >= 2) nums.push(gt[gt.length - 2]);
      else {
        const runs: Run[] = [];
        let j = g.start - 1;
        while (j >= 0 && isLineSpace(b[j])) {
          j -= 1;
          if (++back >= backMark) {
            backMark = back + WALK_STRETCH;
            yield;
          }
        }
        if (j >= 0 && isNumberChar(b[j])) runs.push(this.runEndingAt(j));
        else if (j < 0 || isEol(b[j])) {
          const w = yield* this.walkUp(j + 1, runs);
          pct ||= w.pct;
          over ||= w.over;
        }
        for (const r of runs) {
          const t = this.lastTokens(r);
          if (t.length > 0) nums.push(t[t.length - 1]);
        }
      }
      for (const n of nums) {
        if (!(Number.isSafeInteger(n.value) && n.value >= 0 && Number.isSafeInteger(gen.value) && gen.value >= 0)) continue;
        let dup = false;
        for (const r of list) if (r.num === n.value && r.gen === gen.value && r.start === n.start) dup = true;
        if (dup) continue;
        if (list.length >= MAX_READINGS) {
          over = true;
          break;
        }
        list.push({ num: n.value + 0, gen: gen.value + 0, start: n.start });
      }
    }
    return { list, pct, over };
  }

  /** The run of number characters that ends at `k` (inclusive). */
  private runEndingAt(k: number): Run {
    let s = k;
    while (s > 0 && isNumberChar(this.bytes[s - 1])) s -= 1;
    return { start: s, end: k + 1 };
  }

  /** The last two number tokens of a run, as pdf.js splits it (`+4+0` is 4 then 0). */
  private lastTokens(r: Run): { value: number; start: number }[] {
    const out: { value: number; start: number }[] = [];
    let i = r.start;
    while (i < r.end) {
      const n = pdfNumber(this.bytes, i);
      if (n.end <= i) break;
      if (!Number.isNaN(n.value)) {
        out.push({ value: n.value, start: i });
        if (out.length > 2) out.shift();
      }
      i = n.end;
    }
    return out;
  }

  /**
   * The lines above the line that starts at `lineStart`: on each, every number run followed by only whitespace
   * up to the line end or up to some `%` (a number that may end the line) goes to `out`; the walk goes on while
   * the line may be only separators and stops after the first line that may not.
   */
  private *walkUp(lineStart: number, out: Run[]): Generator<void, { pct: boolean; over: boolean }, void> {
    const b = this.bytes;
    let pct = false;
    let over = false;
    // Every byte visited, and every line, counts: a yield every WALK_STRETCH (a line may be long, and lines many).
    let walked = 0;
    let mark = WALK_STRETCH;
    // The runs of the lines that may be only separators, and of the first line that may not (the earliest
    // start, which goes first so that the cap never drops it).
    const mid: Run[] = [];
    const top: Run[] = [];
    let end = lineStart - 1;
    while (end >= 0) {
      if (++walked >= mark) {
        mark = walked + WALK_STRETCH;
        yield;
      }
      let s = end;
      while (s > 0 && !isEol(b[s - 1])) {
        s -= 1;
        if (++walked >= mark) {
          mark = walked + WALK_STRETCH;
          yield;
        }
      }
      let first = -1;
      const line: Run[] = [];
      for (let i = s; i < end; ) {
        if (++walked >= mark) {
          mark = walked + WALK_STRETCH;
          yield;
        }
        const c = b[i];
        if (first < 0 && !isLineSpace(c)) first = c;
        if (c === 0x25) pct = true;
        if (isNumberChar(c)) {
          const rs = i;
          while (i < end && isNumberChar(b[i])) {
            i += 1;
            if (++walked >= mark) {
              mark = walked + WALK_STRETCH;
              yield;
            }
          }
          let q = i;
          while (q < end && isLineSpace(b[q])) {
            q += 1;
            if (++walked >= mark) {
              mark = walked + WALK_STRETCH;
              yield;
            }
          }
          if (q === end || b[q] === 0x25) {
            if (line.length < MAX_READINGS) line.push({ start: rs, end: i });
            else over = true;
          }
          continue;
        }
        i += 1;
      }
      if (!(first < 0 || first === 0x25)) {
        top.push(...line);
        break;
      }
      for (const r of line) {
        if (mid.length < MAX_READINGS) mid.push(r);
        else over = true;
      }
      end = s - 1;
    }
    out.push(...top, ...mid.reverse());
    return { pct, over };
  }

  /** Finds every object header and structure keyword in the file (the scan gives way as it goes). */
  *scan(): Generator<void, void, void> {
    // Each candidate is read forward at once; the header starts are kept as plain numbers.
    const starts: number[] = [];
    yield* this.headerReadings(starts);
    yield;
    starts.sort((a, b) => a - b);
    for (let i = 0; i < starts.length; i += 1) if (i === 0 || starts[i] !== starts[i - 1]) this.headers.push(starts[i]);
    // The ends of stream data, found here where the work gives way, for the file's lexer; then the structure
    // keywords. Each is counted as it is kept (against maxObjects and maxSections), so a list never holds more
    // than the limit allows.
    const ends: number[] = [];
    yield* streamEnds(this.bytes, ends, () => this.work.streamEnd());
    this.lexer.presetEnds(ends);
    yield;
    yield* keywordOffsets(this.bytes, 'xref', this.xrefWords, () => this.work.sectionKeyword('xref'));
    yield* keywordOffsets(this.bytes, 'trailer', this.trailerWords, () => this.work.sectionKeyword('trailer'));
    yield* keywordOffsets(this.bytes, 'startxref', this.startxrefWords, () => this.work.sectionKeyword('startxref'));
  }

  /** The first object header or structure keyword at `at` or after it; Infinity when there is none. */
  private nextStop(at: number): number {
    return Math.min(
      firstAtLeast(this.headers, at) ?? Infinity,
      firstAtLeast(this.xrefWords, at) ?? Infinity,
      firstAtLeast(this.trailerWords, at) ?? Infinity,
      firstAtLeast(this.startxrefWords, at) ?? Infinity,
    );
  }

  // ---- 1. the sequence of objects ----

  /** Reads the file front to back. An object that does not parse is `DAMAGED`; junk between objects is skipped. */
  *walk(): Generator<void, void, void> {
    const { bytes } = this;
    let pos = this.headerOffset;
    while (pos < bytes.length) {
      yield;
      // White space and comments, in bounded steps with a yield between them.
      pos = skipSpaceBounded(bytes, pos);
      while (pos < 0) {
        yield;
        pos = skipSpaceBounded(bytes, -pos - 1);
      }
      if (pos >= bytes.length) break;
      let header = isNumberChar(bytes[pos]) ? this.lexer.headerQuick(pos) : undefined;
      if (header === LONG) header = yield* this.lexer.headerSteps(pos);
      if (header) {
        if (!header.valid) throw damaged('an object header has no valid object number', pos);
        this.work.object();
        this.tried.add(pos);
        let parsed: ParsedObject;
        try {
          // The header is read already: the object after it.
          parsed = yield* this.lexer.objectWithSteps(header);
        } catch (error) {
          if (error instanceof PdfToolsError) throw error;
          // The object is there but cannot be parsed (a truncated file, a broken value): it is kept as an
          // undecodable definition, and a reference to it counts as unresolved. Reading goes on after it.
          this.addUndecodable(header, pos, false);
          pos = this.nextStop(pos + 1);
          if (pos === Infinity) break;
          continue;
        }
        this.addParsed(parsed, pos, false);
        if (!parsed.endobj) this.repaired = true;
        pos = Math.max(parsed.end, pos + 1);
        continue;
      }
      if (keywordAt(bytes, pos, 'xref')) {
        pos = yield* this.readTable(pos);
        continue;
      }
      if (keywordAt(bytes, pos, 'trailer')) {
        pos = yield* this.readTrailer(pos);
        continue;
      }
      if (keywordAt(bytes, pos, 'startxref')) {
        const n = intAt(bytes, skipSpace(bytes, pos + 9), 12);
        if (n) this.startxrefs.push(n.value);
        pos = n ? n.end : pos + 9;
        continue;
      }
      // Junk: go on at the next object header or keyword. Junk at the very end is ignored.
      const next = this.nextStop(pos + 1);
      if (next === Infinity) break;
      this.repaired = true;
      this.junk.push([pos, next]);
      pos = next;
    }
  }

  /** A cross-reference table at `at` (the `xref` keyword); returns the offset after it. Its own damage, of form or
   * of length, is noted by its offset in `damagedSections` (the file-wide flags are kept for the description). */
  private *readTable(at: number): Generator<void, number, void> {
    const was = this.xrefTableForm;
    this.xrefTableForm = false;
    this.tableSpaced = false;
    try {
      return yield* this.readTableOnly(at);
    } finally {
      if (this.xrefTableForm) this.damagedSections.add(at);
      if (this.tableSpaced) {
        this.spacedSections.add(at);
        this.xrefTableForm = true;
      }
      this.xrefTableForm ||= was;
    }
  }

  private *readTableOnly(at: number): Generator<void, number, void> {
    const { bytes } = this;
    const entries = new Map<number, Entry>();
    // The one form every reader reads alike: `xref`, an end of line; each subsection `first count` with one
    // space, an end of line; the entries; then `trailer` (spaces before an end of line are allowed).
    let i = skipSpace(bytes, at + 4);
    if (lineEndAt(bytes, at + 4) !== i) this.xrefTableForm = true;
    let subsections = 0;
    let empty = false;
    let count = 0;
    for (;;) {
      const first = intAt(bytes, i, 10);
      if (!first) break;
      const n = intAt(bytes, skipSpace(bytes, first.end), 10);
      if (!n) break;
      subsections += 1;
      // A subsection header is a step too: a table may hold any number of empty subsections.
      if ((subsections & 4095) === 0) {
        this.work.checkpoint();
        yield;
      }
      if (n.value === 0) empty = true;
      if (n.value === 0 && first.value !== 0) this.xrefTableForm = true;
      // `first count` and the end of line right after (MuPDF reports a subsection with spaces before it broken).
      const eol = bytes[n.end] === 0x0d ? (bytes[n.end + 1] === 0x0a ? n.end + 2 : n.end + 1) : bytes[n.end] === 0x0a ? n.end + 1 : -1;
      const single = skipSpace(bytes, first.end) === first.end + 1 && bytes[first.end] === 0x20;
      const next = skipSpace(bytes, n.end);
      // Spaces before that end of line (`0 437 \n`) are the one departure readers read alike: noted apart.
      if (single && eol === -1 && bytes[n.end] === 0x20 && lineEndAt(bytes, n.end) === next) this.tableSpaced = true;
      else if (!single || eol !== next) this.xrefTableForm = true;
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
        if ((count & 4095) === 0) {
          // (The count checks the time limit and the abort.)
          this.work.xrefEntries(4096);
          yield;
        }
        const num = first.value + k;
        const odd = offset.end - j !== 10 || gen.end - g !== 5;
        // One space between the fields, and an end of line after the type (qpdf rebuilds a table otherwise): the
        // white space after the type, from s0 on, `length` bytes.
        const s0 = t + 1;
        const length = skipSpace(bytes, s0) - s0;
        // Every entry 20 bytes: SP CR, SP LF or CR LF after the type (MuPDF reads entries of 20 bytes).
        const pair = (bytes[s0] === 0x20 && (bytes[s0 + 1] === 0x0a || bytes[s0 + 1] === 0x0d)) || (bytes[s0] === 0x0d && bytes[s0 + 1] === 0x0a);
        // After the last entry, one empty line (LF or CR LF) may come before `trailer`, as pdf-lib writes it.
        // (SP CR then LF is one end of line, not an empty one.)
        const blank = length === 3 ? bytes[s0 + 2] === 0x0a && bytes[s0 + 1] !== 0x0d : length === 4 && bytes[s0 + 2] === 0x0d && bytes[s0 + 3] === 0x0a;
        const eol = (length === 2 && pair) || (blank && pair && keywordAt(bytes, s0 + length, 'trailer'));
        if (odd || g !== offset.end + 1 || t !== gen.end + 1 || bytes[offset.end] !== 0x20 || bytes[gen.end] !== 0x20 || !eol) this.xrefTableForm = true;
        // Object 0 is the head of the free list: MuPDF warns, and pdf.js rebuilds the file, when it is in use.
        if (num === 0 && type === 0x6e) this.xrefTableForm = true;
        if (!entries.has(num)) entries.set(num, type === 0x6e ? { type: 1, offset: offset.value, gen: gen.value, ...(odd ? { odd } : {}) } : { type: 0 });
        j = skipSpace(bytes, t + 1);
      }
      if (k < n.value) {
        this.repaired = true;
        this.damagedSections.add(at);
        i = j;
        break;
      }
      i = j;
    }
    // At least one subsection header, and no empty one (MuPDF reports it broken) except `0 0` alone, which some
    // producers write in an update whose objects are in its /XRefStm: pypdf cannot read a table without one.
    if (!keywordAt(bytes, i, 'trailer') || bytes.subarray(at, i).includes(0x25) || subsections === 0 || (empty && subsections > 1)) this.xrefTableForm = true;
    this.work.xrefEntries(count & 4095);
    this.work.section();
    const section: Section = { kind: 'table', offset: at, entries, trailer: undefined };
    this.sections.push(section);
    this.sectionAt.set(at, section);
    return Math.max(i, at + 4);
  }

  /** A trailer dictionary at `at` (the `trailer` keyword); returns the offset after it. */
  private *readTrailer(at: number, standalone = false): Generator<void, number, void> {
    // Noted for readAllTrailers, the only place this set is read. Its own readings (`standalone`) need no note:
    // it runs once and passes each offset once, in order, and what reads trailers after it never asks the set.
    if (!standalone) this.trailersRead.add(at);
    try {
      const start = skipSpace(this.bytes, at + 7);
      const { value, end, alternate, odd, irregular, valueEnd } = yield* this.lexer.valueAtSteps(start);
      // Syntax readers read differently, or that pdf.js gives up on: noted for the description.
      if (alternate !== undefined || odd || irregular || !plainGap(this.bytes, at + 7, start)) {
        this.trailerSyntax = true;
        const table = this.sections.at(-1);
        if (!standalone && table && table.kind === 'table' && !table.trailer && table.offset < at) this.damagedSections.add(table.offset);
      }
      if (value instanceof PdfDict && (!value.has('Size') || !(yield* plainIntegers(value, this.bytes.subarray(at, valueEnd), ['Size', 'Prev', 'XRefStm'])))) this.trailerSize = true;
      if (value instanceof PdfDict) {
        const table = this.sections.at(-1);
        if (!standalone && table && table.kind === 'table' && !table.trailer && table.offset < at) {
          table.trailer = value;
          table.trailerAt = at;
        }
        else this.standaloneTrailers.push({ offset: at, dict: value });
        this.addTargets(value);
        return end;
      }
    } catch (error) {
      if (error instanceof PdfToolsError) throw error;
    }
    this.repaired = true;
    const table = this.sections.at(-1);
    if (!standalone && table && table.kind === 'table' && !table.trailer && table.offset < at) this.damagedSections.add(table.offset);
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
          let h = this.lexer.headerQuick(offset);
          if (h === LONG) h = yield* this.lexer.headerSteps(offset);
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
            if (!this.defsAt.has(other.start)) found += yield* this.readHidden(other.start, true);
            const target = this.defsAt.get(other.start);
            if (target) this.addDefinition({ ...target, num, hidden: true });
          }
          continue;
        }
        if (this.defsAt.has(header.start)) continue;
        found += yield* this.readHidden(header.start, true);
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
      found += yield* this.readHidden(h.start);
    }
    // Every other reading of a header: the value after its obj, under that number.
    for (const { objAt, list } of this.readings) {
      const missing = list.filter((r) => !this.readKeys.has(`${objAt}:${r.num}:${r.gen}`));
      if (missing.length === 0) continue;
      yield;
      const header = (r: Reading): Header => ({ num: r.num, gen: r.gen, start: r.start, after: objAt + 3, valid: true });
      let parsed: ParsedObject | undefined;
      try {
        this.work.object();
        parsed = yield* this.lexer.objectWithSteps(header(missing[0]));
      } catch (error) {
        if (error instanceof PdfToolsError) throw error;
      }
      for (const r of missing) {
        if (parsed) this.addParsed({ ...parsed, num: r.num, gen: r.gen }, r.start, true, false);
        else this.addUndecodable(header(r), r.start, true, false);
        found += 1;
      }
    }
    return found;
  }

  /**
   * Reads the trailer dictionary at every `trailer` keyword in the file not read yet (also inside other data).
   * It gives way before each one it reads: one read may skip a long run of comments or whitespace, and many
   * keywords may stand before the same run.
   */
  *readAllTrailers(): Generator<void, void, void> {
    for (const at of this.trailerWords) {
      if (this.trailersRead.has(at)) continue;
      yield;
      yield* this.readTrailer(at, true);
    }
  }

  /** Reads a definition at `offset` that the sequence of objects did not reach. */
  private *readHidden(offset: number, pointed = false): Generator<void, number, void> {
    if (this.tried.has(offset)) return 0;
    this.tried.add(offset);
    this.work.object();
    let parsed: ParsedObject | undefined;
    try {
      parsed = yield* this.lexer.objectAtSteps(offset);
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
      const first = yield* this.lexer.objectAtSteps(d.offset, { lengths: this.lengthsOf });
      const choices = Math.max(1, first?.lengthCandidates ?? 1);
      for (let k = 0; k < choices; k += 1) readings.push({ lengths: this.lengthsOf, lengthChoice: k });
      if (d.undecodable) readings.push({ mode: 'noNested' }, { mode: 'first' });
      // The readings are charged to maxValues before they are made, so the limit stops them early.
      this.work.reserveValues((first?.values ?? 0) * readings.length);
      for (const options of readings) {
        this.work.object();
        let parsed: ParsedObject | undefined;
        try {
          parsed = yield* this.lexer.objectAtSteps(d.offset, options);
        } catch (error) {
          if (error instanceof PdfToolsError) throw error;
          continue;
        }
        if (!parsed) continue;
        // A reading with the /Length the reference gives that still has to look for endstream is irregular.
        this.addDefinition({ ...d, value: parsed.value, hidden: true, undecodable: false, alternateOf: d, ...(parsed.irregular ? { irregular: true } : {}) });
        if (parsed.alternate !== undefined) this.addDefinition({ ...d, value: parsed.alternate, hidden: true, undecodable: false, alternateOf: d, syntax: true });
        if (parsed.nestedStream && !d.undecodable) {
          d.undecodable = true;
          this.undecodable.add(d.num);
        }
      }
    }
  }

  /**
   * Every number `v` can be, following references through every definition of each object (at most 8). When
   * `cost` is given, the definitions of each object the walk enters are added to `cost.n`: each object is entered
   * at most once, so a walk adds at most every definition once.
   */
  numbers(v: PdfValue | undefined, cost?: { n: number }): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    const visit = (x: PdfValue | undefined, depth: number): void => {
      if (out.length >= 8) return;
      if (typeof x === 'number') {
        if (!out.includes(x)) out.push(x);
      } else if (x instanceof PdfRef && depth < this.work.limits.maxDepth && !seen.has(x.num)) {
        seen.add(x.num);
        const list = this.definitionsOf(x.num);
        if (cost) cost.n += list.length;
        for (const d of list) visit(d.value, depth + 1);
      }
    };
    visit(v, 0);
    return out;
  }

  /**
   * Every `obj` keyword in the file (in strings, comments, stream data and junk alike) that is not the header
   * of a definition read is classified once, without choosing how the bytes before it are tokenised. It counts
   * as unresolved when it lies in bytes skipped as junk, or when there is any way to read the bytes before it
   * as `<number> [separators] obj`, where separators are whitespace bytes of any reader (NUL, HT, LF, VT, FF,
   * CR, SP) and comments, and a comment may start at ANY `%` and runs to the end of its line:
   *
   * - on its own line, the last byte before it that is not whitespace is a number character (`0-9 + - .`);
   * - or only whitespace precedes it on its line, and going up, past lines that may be only whitespace and
   *   comment (blank, or whose first non-whitespace byte is `%`), some line on the way, or the first line that
   *   may not, may end in a number: a number character followed by only whitespace up to the line end or up
   *   to some `%`.
   *
   * Otherwise it is ignored: on its own line the byte before it is something no number ends with (a `%` there
   * puts the `obj` itself in a comment for every reader). One forward pass keeps, for the line above, whether
   * such a number may end it or the lines above it; each `obj` costs O(1).
   */
  *classifyObjWords(): Generator<void, void, void> {
    const loose = this.objWords.filter((at) => !this.objOfDefinitions.has(at));
    if (loose.length === 0) return;
    const b = this.bytes;
    let next = 0;
    let r = 0;
    // The current line: whether only whitespace has been seen so far, the type of the last non-whitespace byte
    // (0 none, 1 number, 2 other), whether a number may end it so far, and whether a number may end the lines
    // above (through lines that may be only whitespace and comment).
    let blankSoFar = true;
    let firstIsPercent = false;
    let last = 0;
    let pending = false;
    let mayEnd = false;
    let above = false;
    for (let i = 0; i <= b.length && next < loose.length; i += 1) {
      if ((i & 0xfffff) === 0xfffff) {
        this.work.checkpoint();
        yield;
      }
      if (i === loose[next]) {
        const at = i;
        next += 1;
        while (r < this.junk.length && this.junk[r][1] <= at) r += 1;
        const inJunk = r < this.junk.length && this.junk[r][0] <= at;
        if (inJunk || last === 1 || (last === 0 && above)) this.unaccountedObj += 1;
      }
      if (i === b.length) break;
      const c = b[i];
      if (c === 0x0a || c === 0x0d) {
        if (pending) mayEnd = true;
        const blankable = blankSoFar || firstIsPercent;
        above = blankable ? mayEnd || above : mayEnd;
        blankSoFar = true;
        firstIsPercent = false;
        last = 0;
        pending = false;
        mayEnd = false;
      } else if (isLineSpace(c)) {
        // whitespace: nothing changes
      } else if (isNumberChar(c)) {
        if (blankSoFar) blankSoFar = false;
        last = 1;
        pending = true;
      } else {
        if (blankSoFar) {
          blankSoFar = false;
          firstIsPercent = c === 0x25;
        }
        if (c === 0x25 && pending) mayEnd = true;
        last = 2;
        pending = false;
      }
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
    return this.listOf(num);
  }

  /** As definitionsOf, for the reader's own lookups. */
  private listOf(num: number): Definition[] {
    const v = this.byNum.get(num);
    return v === undefined ? [] : Array.isArray(v) ? v : [v];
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
        yield* this.readXrefStreamOnce(d, dict);
      }
    }
    if (this.targetCursor === 0 && this.startxrefs.length > 0) this.addTarget(this.startxrefs.at(-1)!);
    for (; this.targetCursor < this.targets.length; this.targetCursor += 1) {
      yield;
      yield* this.readTarget(this.targets[this.targetCursor]);
    }
    return this.sections.length - before;
  }

  private *readXrefStreamOnce(d: Definition, dict: PdfDict): Generator<void, void, void> {
    if (this.readXrefStreamDefs.has(d)) return;
    this.readXrefStreamDefs.add(d);
    this.xrefStreams = true;
    if (d.container || !dict.stream || !dict.has('Size') || !(yield* plainIntegers(dict, this.bytes.subarray(d.offset, dict.stream.start), ['Size', 'Prev', 'Length'], ['W', 'Index']))) this.trailerSize = true;
    // /Index in pairs: qpdf reports damage for a number left over, pdf.js ignores it.
    const index = dict.get('Index');
    if (Array.isArray(index) && index.length % 2 !== 0) this.trailerSize = true;
    for (const v of this.variants(d, dict)) {
      try {
        yield* this.readXrefStream(d, dict, v.data);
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
  private *readTarget(target: number): Generator<void, void, void> {
    for (const offset of this.headerOffset > 0 ? [target, target + this.headerOffset] : [target]) {
      if (offset < 0 || offset >= this.bytes.length) continue;
      if (this.sectionAt.has(offset)) return;
      const at = skipSpace(this.bytes, offset);
      if (this.sectionAt.has(at)) return;
      if (keywordAt(this.bytes, at, 'xref')) {
        // A table the sequence of objects did not reach (inside other data): read it and its trailer.
        const end = skipSpace(this.bytes, yield* this.readTable(at));
        if (keywordAt(this.bytes, end, 'trailer')) yield* this.readTrailer(end);
        return;
      }
      const h = this.lexer.headerAt(offset);
      if (!h) continue;
      if (!h.valid) throw damaged('an object header has no valid object number', h.start);
      if (!this.defsAt.has(h.start)) yield* this.readHidden(h.start, true);
      const d = this.defsAt.get(h.start);
      if (d && d.value instanceof PdfDict && d.value.stream) {
        yield* this.readXrefStreamOnce(d, d.value);
        return;
      }
    }
    // Nothing readable there: the file is read from what the scan and the sequence of objects found. (Where the chain
    // uses this offset, the chain is broken: see buildChain.)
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

  /** A cross-reference stream's entries; its own damage of form is noted by its offset in `damagedSections`. */
  private *readXrefStream(d: Definition, dict: PdfDict, raw: Uint8Array): Generator<void, void, void> {
    const sizes = this.xrefStreamSizes;
    const types = this.xrefEntryType;
    this.xrefStreamSizes = false;
    this.xrefEntryType = false;
    try {
      yield* this.readXrefStreamOnly(d, dict, raw);
    } finally {
      if (this.xrefStreamSizes || this.xrefEntryType) this.damagedSections.add(d.offset);
      this.xrefStreamSizes ||= sizes;
      this.xrefEntryType ||= types;
    }
  }

  private *readXrefStreamOnly(d: Definition, dict: PdfDict, raw: Uint8Array): Generator<void, void, void> {
    const int = (v: PdfValue | undefined): number | undefined => {
      const x = this.resolve(v);
      return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
    };
    this.work.section();
    const w = this.resolve(dict.get('W'));
    if (w === null || w === undefined) {
      // Without /W it holds no entries (it may be an object stream typed /XRef, read as one elsewhere).
      this.repaired = true;
      this.damagedSections.add(d.offset);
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
        // An empty subsection: qpdf reports damage and rebuilds the file.
        if (b === 0) this.xrefStreamSizes = true;
        ranges.push([a, b]);
      }
    } else ranges.push([0, size]);
    const total = ranges.reduce((n, [, c]) => n + c, 0);
    const { names, parms } = filtersOf(dict, (v) => this.resolve(v));
    const data = yield* decode(raw, names, parms, this.work);
    this.largestDecoded = Math.max(this.largestDecoded, data.length);
    // Flate data that is not one whole zlib stream: qpdf warns. (Rows with a predictor take a byte more each.)
    const flated = names[0] === 'FlateDecode' || names[0] === 'Fl';
    if (flated && !flateIsWhole(raw, 2 * data.length + 1024)) this.xrefStreamSizes = true;
    const rows = Math.floor(data.length / rowWidth);
    if (rows < total) {
      this.repaired = true;
      this.damagedSections.add(d.offset);
    }
    // More data than /Index or /Size declares: readers that check the size refuse the section.
    if (data.length !== total * rowWidth) this.xrefStreamSizes = true;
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
        // Object 0 is the head of the free list: readers warn or rebuild the file when it is in use.
        if (num === 0 && type !== 0) this.xrefEntryType = true;
        if (type === 0) entries.set(num, { type: 0 });
        else if (type === 1) entries.set(num, { type: 1, offset: second, gen: third });
        else if (type === 2) {
          entries.set(num, { type: 2, stream: second, index: third });
          if (second === num) this.objectStreamForm = true;
        } else this.xrefEntryType = true;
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

  /**
   * Whether every number a cross-reference section lists is below its own trailer's /Size and below `size` (the
   * newest /Size), and `size` is one more than the highest of them: MuPDF rebuilds a file otherwise.
   */
  *entriesWithin(size: number): Generator<void, boolean, void> {
    let highest = -1;
    let steps = 0;
    for (const section of this.sections) {
      const own = section.trailer?.get('Size');
      const limit = typeof own === 'number' ? Math.min(own, size) : size;
      for (const num of section.entries.keys()) {
        if ((++steps & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (num >= limit) return false;
        if (num > highest) highest = num;
      }
    }
    // The newest /Size is one more than the highest number listed, as the format has it: MuPDF refuses a /Size
    // out of its range and rebuilds the file.
    return size === highest + 1;
  }

  /**
   * Whether every in-use entry of every cross-reference section gives the exact offset of a header of its object,
   * under its generation (pypdf drops an object whose entry points at white space or a comment before it; qpdf
   * rebuilds a file whose entry gives another generation, in any section).
   */
  *entriesExact(): Generator<void, boolean, void> {
    let steps = 0;
    for (const section of this.sections) {
      for (const [num, e] of section.entries) {
        if ((++steps & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (e.type !== 1) continue;
        const d = this.defsAt.get(e.offset);
        // (Under the generation its header gives, too: qpdf reads every section of a hybrid file.)
        if (!d || d.num !== num || d.gen !== e.gen) return false;
      }
    }
    return true;
  }

  /**
   * Whether every object the cross-reference chain gives as held by an object stream is read from the definition
   * of that stream in force, and that definition is a stream (an update that redefines or frees the stream leaves
   * readers without the objects it held, though an earlier definition of the stream holds them).
   */
  *objectStreamsInForce(): Generator<void, boolean, void> {
    let steps = 0;
    for (const [num, e] of this.entries) {
      if ((++steps & 4095) === 0) {
        this.work.checkpoint();
        yield;
      }
      if (e.type !== 2) continue;
      const container = this.inForce(e.stream);
      if (!container || !(container.value instanceof PdfDict) || !container.value.stream) return false;
      const d = this.inForce(num);
      if (d && d.container !== container) return false;
    }
    return true;
  }

  /**
   * The texts of the cross-reference chain the description reads: where each table's trailer starts (after its
   * keyword), and each cross-reference stream's definition.
   */
  chainTexts(): { trailers: number[]; streams: Definition[] } {
    const trailers: number[] = [];
    const streams: Definition[] = [];
    for (const sec of this.chainSections) {
      if (sec.kind === 'table' && sec.trailerAt !== undefined) trailers.push(sec.trailerAt + 7);
      const d = sec.kind === 'stream' ? this.defsAt.get(sec.offset) : undefined;
      if (d) streams.push(d);
    }
    return { trailers, streams };
  }

  /** Whether any reference read has a generation other than 0. */
  referencesWithGenerations(): boolean {
    return this.lexer.generations || this.streamLexer?.generations === true;
  }

  /** The definition read with its header at `offset`, if any. */
  definitionAt(offset: number): Definition | undefined {
    return this.defsAt.get(offset);
  }

  /** The offset the last `startxref` gives: where the chain of cross-reference sections starts. */
  chainStart(): number | undefined {
    return this.startxrefs.at(-1);
  }

  /** The kind of the section `chainStart()` leads to (a hybrid file's table: `table`); undefined when it leads to none. */
  newestSectionKind(): 'table' | 'stream' | undefined {
    return this.chainSections[0]?.kind;
  }

  /**
   * Whether the last cross-reference section is sound, so that an update with /Prev attaches to a structure every
   * reader reads as it is: the last `startxref` and every /Prev (and /XRefStm) lead exactly to a section read, without
   * a break or a loop; no section's syntax is read differently; every in-use entry of the chain leads to the header
   * of its object under its generation, every compressed entry to its member through the object stream in force;
   * the newest trailer's /Root is `catalog`; and no lookup found an object the chain does not lead to. Three forms
   * some producers write, which every reader reads alike, are passed and no other: spaces before the end of line of
   * a subsection header (spacedSections), `xref` after white space on its line (xrefAfterSpace), and an in-use entry
   * that leads to no object header for a number with no definition and no reference (unusedEntry).
   */
  *chainSound(catalog: PdfRef): Generator<void, boolean, void> {
    if (this.chainSections.length === 0 || this.chainBroken || this.chainOffsets) return false;
    // Damage to the sections the chain uses, each noted by its offset; damage to a section no longer used does not count.
    if (this.sectionDamage || this.chainSections.some((section) => this.damagedSections.has(section.offset))) return false;
    const root = this.newestTrailer?.get('Root');
    if (!(root instanceof PdfRef) || root.num !== catalog.num || root.gen !== catalog.gen) return false;
    // In-use entries that lead to no object header, for numbers that have no definition and that nothing references.
    const unused = new Set<number>();
    let steps = 0;
    for (const section of this.chainSections) {
      for (const [num, e] of section.entries) {
        if ((++steps & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (e.type !== 1) continue;
        const d = this.defsAt.get(e.offset) ?? (this.headerOffset > 0 ? this.defsAt.get(e.offset + this.headerOffset) : undefined);
        if (d && d.num === num && d.gen === e.gen) continue;
        if (d && d.num === num) return false;
        if (!(yield* this.unusedEntry(num, e.offset))) return false;
        unused.add(num);
      }
    }
    for (const num of this.repairing) if (!unused.has(num)) return false;
    return yield* this.compressedEntriesHeld();
  }

  /**
   * Whether an in-use entry of `num` at `offset` that does not lead to its object is one readers all pass over: the
   * offset holds no object header (only white space may stand before one), `num` has no definition of its own (at a
   * header of its number; copies filed under it from the header of another object do not count), and no reference
   * read anywhere in the file names it. The reading parses every object and trailer of the file, and the lexer
   * records the number of every reference it reads, so the set is complete for a file read within the limits (a
   * file beyond them is refused before this). A file with an object stream is not passed: its members' references
   * are recorded only as far as the streams were decoded.
   */
  private *unusedEntry(num: number, offset: number): Generator<void, boolean, void> {
    if (this.headerOffset > 0 || this.objectStreams || this.isReferenced(num)) return false;
    for (const d of this.byNum.get(num) ?? []) if (!d.alternateOf && this.defsAt.get(d.offset)?.num === num) return false;
    if (offset < 0 || offset >= this.bytes.length) return true;
    let at = offset;
    const end = Math.min(this.bytes.length, offset + WINDOW);
    while (at < end && isSpace(this.bytes[at])) at += 1;
    // White space beyond one window is not passed (fail closed): the walk stays bounded for every entry.
    if (at === end && at < this.bytes.length) return false;
    let h = this.lexer.headerQuick(at);
    if (h === LONG) h = yield* this.lexer.headerSteps(at);
    return !h || h.start !== at;
  }

  /**
   * Whether the file's only damage is cross-reference entries that lead elsewhere, so that every reader's repair
   * finds what this reading finds (the whitelist for writing the file again whole). The chain is read without a
   * break, a loop or an offset that drifts, and no section's syntax is read differently; no object stream; no
   * bytes skipped as junk, no `obj` keyword with more than one reading or unaccounted for; every object number
   * with a header is defined exactly once, by a definition that has `endobj`, parses as every reader parses it, and,
   * for a stream, has the /Length of its data; every in-use entry of the chain lists such a number under its
   * generation; every trailer in the file names the same /Root (`catalog`, the catalog the reading used), /Encrypt and
   * /ID, and a /Size above every number defined. One pass over the definitions and one over the entries, each checked against the time limit.
   */
  *onlyEntriesLeadElsewhere(catalog: PdfRef): Generator<void, boolean, void> {
    if (this.chainSections.length === 0 || this.chainBroken || this.chainOffsets || this.xrefAfterSpace) return false;
    // Damage to the sections the chain uses, each noted by its offset; damage to a section no longer used does not count.
    if (this.sectionDamage || this.chainSections.some((section) => this.damagedSections.has(section.offset) || this.spacedSections.has(section.offset))) return false;
    if (this.objectStreams || this.ambiguousObj > 0 || this.unaccountedObj > 0 || this.junk.length > 0) return false;
    // Plain tables only: a file with a cross-reference stream is not written again whole.
    if (this.chainSections.some((section) => section.kind !== 'table')) return false;
    const once = new Map<number, Definition>();
    let highest = 0;
    let steps = 0;
    for (const d of this.defs) {
      if ((++steps & 4095) === 0) {
        this.work.checkpoint();
        yield;
      }
      if (d.alternateOf) continue;
      if (d.container || d.undecodable || d.unended || d.irregular || once.has(d.num)) return false;
      // A copy filed under the number of an entry that leads to the header of another object: readers that check
      // the number find no object there and read null, so writing it under that number would change what they show.
      if (this.defsAt.get(d.offset)?.num !== d.num) return false;
      const s = d.value instanceof PdfDict ? d.value.stream : undefined;
      if (s && s.declaredLength !== s.data.length) return false;
      once.set(d.num, d);
      if (d.num > highest) highest = d.num;
    }
    for (const section of this.chainSections) {
      for (const [num, e] of section.entries) {
        if ((++steps & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (e.type === 2) return false;
        if (e.type === 1 && once.get(num)?.gen !== e.gen) return false;
      }
    }
    const trailers = this.trailerDicts();
    if (trailers.length === 0) return false;
    const same = (a: PdfValue | undefined, b: PdfValue | undefined): boolean => sameTrailerValue(a, b);
    for (const t of trailers) {
      for (const key of ['Root', 'Encrypt', 'ID']) if (!same(t.get(key), trailers[0].get(key))) return false;
      const size = t.get('Size');
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= highest) return false;
    }
    return sameTrailerValue(trailers[0].get('Root'), catalog);
  }

  /** Whether a reference read, in the file or in an object stream, names object number `num`. */
  isReferenced(num: number): boolean {
    return this.lexer.references.has(num) || (this.streamLexer?.references.has(num) ?? false);
  }

  /**
   * The first `count` numbers above `above` that no reference in the file names, ascending; `LIMIT_EXCEEDED`
   * (`maxObjects`) when they would pass `above + maxGap` or `largest`. The search takes at most `count` steps more than
   * the references above `above` (each a value counted against maxValues), with the time check every 4,096.
   */
  freeNumbersAbove(above: number, count: number, maxGap: number, largest: number): number[] {
    const out: number[] = [];
    for (let n = above + 1; out.length < count; n += 1) {
      if (n > above + maxGap || n > largest) throw limitError('maxObjects', maxGap, "the stamp's objects would take numbers too far above those the file defines");
      if (!this.isReferenced(n)) out.push(n);
      if (((n - above) & 4095) === 0) this.work.checkpoint();
    }
    return out;
  }

  /** The highest object number in the file: of every definition read, and the trailer's /Size less one. */
  highestObjectNumber(): number {
    let n = 0;
    for (const d of this.defs) if (d.num > n) n = d.num;
    const size = this.resolve(this.trailer.Size);
    if (typeof size === 'number' && Number.isSafeInteger(size) && size - 1 > n) n = size - 1;
    return n;
  }

  /**
   * Every object number with a definition read or a cross-reference entry, ascending: the numbers `inForce` can give
   * a definition for. Bounded by the file, unlike the trailer's /Size.
   */
  definedNumbers(): number[] {
    const nums = new Set<number>(this.byNum.keys());
    for (const num of this.entries.keys()) nums.add(num);
    return [...nums].sort((a, b) => a - b);
  }

  /** Follows the last `startxref` and every /Prev, and settles the trailer and the entries in force. */
  *buildChain(): Generator<void, void, void> {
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
      // The offset must be that of the section itself, at the start of a line: `xref`, or the header of the stream.
      if (this.sectionAt.get(at) !== s) this.chainOffsets = true;
      else if (at > 0 && this.bytes[at - 1] !== 0x0a && this.bytes[at - 1] !== 0x0d) {
        // `xref` after white space on the line (`endobj xref`): noted apart; anything else before it is an offset that drifts.
        if (s.kind === 'table' && isSpace(this.bytes[at - 1])) this.xrefAfterSpace = true;
        else this.chainOffsets = true;
      }
      if (s.kind === 'table') {
        const x = this.resolve(s.trailer?.get('XRefStm'));
        const hybrid = typeof x === 'number' ? this.findSection(x) : undefined;
        if (hybrid && (this.sectionAt.get(x as number) !== hybrid || (this.bytes[(x as number) - 1] !== 0x0a && this.bytes[(x as number) - 1] !== 0x0d))) this.chainOffsets = true;
        // An /XRefStm that leads to no cross-reference stream: readers differ on what the section then holds.
        if (typeof x === 'number' && hybrid?.kind !== 'stream') this.chainOffsets = true;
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
    this.repairing.clear();

    // Every 4,096 entries copied, the time limit and the abort are checked and the event loop gets a turn. With one
    // section and no hybrid stream, the entries in force are that section's: its table is used as it is.
    let copied = 0;
    if (chain.length === 1 && !chain[0].hybrid && this.entries.size === 0) this.entries = chain[0].entries;
    else for (const s of chain) {
      for (const part of s.hybrid ? [s, s.hybrid] : [s]) {
        for (const [num, e] of part.entries) {
          if ((++copied & 4095) === 0) {
            this.work.checkpoint();
            yield;
          }
          if (!this.entries.has(num)) this.entries.set(num, e);
        }
      }
    }
    this.chainLength = chain.length;
    this.newestTrailer = chain[0]?.trailer;
    this.chainSections = chain.flatMap((sec) => (sec.hybrid ? [sec, sec.hybrid] : [sec]));

    // The trailer: newest first, each key from the newest section that has it. Without a chain, every
    // trailer in the file, the last one first.
    const dicts: PdfDict[] = chain.length > 0 && !this.chainBroken
      ? chain.map((s) => s.trailer).filter((t): t is PdfDict => t !== undefined)
      : [
          ...this.sections.filter((s) => s.trailer).map((s) => ({ offset: s.offset, dict: s.trailer! })),
          ...this.standaloneTrailers,
        ].sort((a, b) => b.offset - a.offset).map((t) => t.dict);
    for (const key of ['Root', 'Info', 'Encrypt', 'ID', 'Size'] as const) {
      for (const t of dicts) {
        const v = t.get(key);
        if (v !== undefined && v !== null) {
          this.trailer[key] = v;
          break;
        }
      }
    }
    this.decidingTrailer = chain[0]?.trailer;
  }

  /**
   * Marks the file repaired when the trailer dictionaries read disagree on /Encrypt or, in an encrypted file, on
   * the file identifier. Each trailer key is taken from the newest trailer that has it, so a file whose newest
   * trailer (the one the last `startxref` leads to) drops /Encrypt is still decrypted here, where a reader that
   * takes that trailer as it is reads the file as not encrypted. The trailers agree when none has an /Encrypt
   * other than null; or when the newest has one, every trailer that has one gives the same value (the same
   * reference, or a direct value written alike, see `alike`), and the newest has an /ID whose first
   * element is a string, which every trailer with an /ID other than null gives as its first string too. An
   * older trailer may leave out /Encrypt and /ID, as the main trailer of a linearized file does. Each trailer
   * is looked at once, within the limits of `alike`. (A broken chain has already made the file repaired.)
   */
  *checkTrailers(): Generator<void, void, void> {
    if (this.chainBroken || this.repaired) return;
    const trailers = this.trailerDicts();
    const encryptOf = (t: PdfDict): PdfValue | undefined => t.get('Encrypt') ?? undefined;
    const deciding = this.decidingTrailer;
    let encrypt: Prepared | undefined;
    let id: Prepared | undefined;
    let known = false;
    for (let i = 0; i < trailers.length; i += 1) {
      if ((i & 63) === 63) {
        this.work.checkpoint();
        yield;
      }
      const t = trailers[i];
      const e = encryptOf(t);
      const own = t.get('ID');
      if (e === undefined && !known) continue;
      if (!known) {
        // The first trailer found with /Encrypt: from here on the newest one decides, and the trailers before
        // this one, which have no /Encrypt, are looked at again for their /ID.
        known = true;
        const decides = deciding ? encryptOf(deciding) : undefined;
        const first = deciding ? firstId(deciding) : undefined;
        encrypt = decides === undefined ? undefined : prepare(decides, 0, { values: 0, stringBytes: 0 });
        id = first ? prepare(first, 0, { values: 0, stringBytes: 0 }) : undefined;
        if (encrypt === undefined || id === undefined) {
          this.repaired = true;
          this.sectionDamage = true;
          return;
        }
        i = -1;
        continue;
      }
      if (t === deciding) continue;
      const first = firstId(t);
      if ((e !== undefined && !alike(e, encrypt!, { values: 0, stringBytes: 0 })) || (own !== undefined && own !== null && (!first || !alike(first, id!, { values: 0, stringBytes: 0 })))) {
        this.repaired = true;
        this.sectionDamage = true;
        return;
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
   * Returns null for a file that is not encrypted. A step of the reading (see openSecurity).
   */
  *openEncryption(password: string | undefined): Generator<void, { revision: number; userPassword: boolean } | null, void> {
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
    // (Decoded in steps, as every hash over it is made: its length is the file's.)
    const id0 = first instanceof PdfString ? yield* first.bytesSteps() : new Uint8Array(0);
    const resolve = (v: PdfValue | undefined): PdfValue => this.resolve(v);
    const revision = revisionOf(enc, resolve);
    const checkpoint = (): void => this.work.checkpoint();
    const empty = yield* openSecurity(enc, id0, '', resolve, checkpoint);
    let handler = empty;
    if (password !== undefined && password !== '') {
      // A password that does not fit is refused, unless the file opens without one (owner password only).
      handler = (yield* openSecurity(enc, id0, password, resolve, checkpoint)) ?? empty;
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

  /** The decoded data of stream `dict` of definition `d`, decrypted when the file is encrypted; a step of the reading. */
  *streamData(d: Definition | undefined, dict: PdfDict, raw?: Uint8Array): Generator<void, Uint8Array, void> {
    const resolve = (v: PdfValue | undefined): PdfValue => this.resolve(v);
    let { names, parms } = filtersOf(dict, resolve);
    let data = raw ?? dict.stream!.data;
    if (d && this.security && this.encrypted(d)) {
      ({ data, names, parms } = yield* decryptStream(this.security, d.num, d.gen, dict, data, names, parms, resolve, () => this.work.checkpoint()));
    }
    return yield* decode(data, names, parms, this.work);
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
    // Every 4,096 entries or definitions looked at, the time limit and an abort are checked and the event loop
    // gets a turn.
    const containers = new Set<number>();
    let looked = 0;
    for (const section of this.sections) {
      for (const e of section.entries.values()) {
        if ((++looked & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (e.type === 2) containers.add(e.stream);
      }
    }
    let charged = 0;
    for (let i = 0; i < this.defs.length; i += 1) {
      if ((i & 4095) === 4095) {
        this.work.checkpoint();
        yield;
      }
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
      // The definitions the candidates of /N and /First are found in count as steps too: an object may have many
      // definitions, and many streams may refer to it. Right after each walk the count is charged, so a long walk
      // is followed by a check and a turn. /First is looked at once, whatever the candidates of /N.
      const cost = { n: 0 };
      const ns = this.numbers(dict.get('N'), cost);
      charged += cost.n;
      if (charged >= 4096) {
        charged = 0;
        this.work.checkpoint();
        yield;
      }
      cost.n = 0;
      const firsts = ns.length > 0 ? this.numbers(dict.get('First'), cost) : [];
      charged += cost.n;
      if (charged >= 4096) {
        charged = 0;
        this.work.checkpoint();
        yield;
      }
      for (const cn of ns) {
        for (const cf of firsts) {
          if (combos.length < 4 && !combos.some(([a, b]) => a === cn && b === cf)) combos.push([cn, cf]);
        }
      }
      const typed = isName(this.resolve(dict.get('Type')), 'ObjStm') || containers.has(d.num);
      if (!typed && combos.length === 0) continue;
      if (combos.length === 0) throw damaged('an object stream has a wrong header', d.offset);
      yield;
      this.objectStreams = true;
      if (!isName(dict.get('Type'), 'ObjStm') || dict.all('Type').length !== 1) this.objectStreamForm = true;
      if (d.container || !(yield* plainIntegers(dict, this.bytes.subarray(d.offset, dict.stream.start), ['N', 'First']))) this.trailerSize = true;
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
      if ((++looked & 4095) === 0) {
        this.work.checkpoint();
        yield;
      }
      if (!d.container) continue;
      const key = `${d.container.num} ${d.index}`;
      const list = held.get(key);
      if (list) list.push(d);
      else held.set(key, [d]);
    }
    // Every entry and every definition looked at from here on is a step: every 4,096 steps the time limit and an
    // abort are checked and the event loop gets a turn.
    let steps = 0;
    for (const section of this.sections) {
      for (const [, e] of section.entries) {
        if ((++steps & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (e.type === 2 && !held.has(`${e.stream} ${e.index}`)) throw damaged('a compressed-object entry leads to no object', section.offset);
      }
    }
    // Each copy filed is a definition and counts against maxObjects. Whether `num` already has a definition read
    // from the member's object stream at its index is looked up in `filed`, made on the first member that needs
    // it: one key (number, index) per object stream for every definition read from an object stream and every
    // copy filed. Each of those was counted (a further reading of a member has the member's key), so it holds at
    // most maxObjects keys.
    let filed: Map<Definition, Set<string>> | undefined;
    // An entry of a later section that repeats an earlier one (number, stream, index) can file nothing new: it is
    // skipped. One key per compressed-object entry; the entries of all sections count against maxObjects.
    const walked = this.sections.length > 1 ? new Set<string>() : undefined;
    for (const section of this.sections) {
      for (const [num, e] of section.entries) {
        if ((++steps & 4095) === 0) {
          this.work.checkpoint();
          yield;
        }
        if (e.type !== 2) continue;
        if (walked) {
          const key = `${num} ${e.stream} ${e.index}`;
          if (walked.has(key)) continue;
          walked.add(key);
        }
        for (const member of held.get(`${e.stream} ${e.index}`) ?? []) {
          if ((++steps & 4095) === 0) {
            this.work.checkpoint();
            yield;
          }
          // The header gives another number than the entry: qpdf, MuPDF and pypdf then do not find the object.
          if (member.num === num) continue;
          this.objectStreamForm = true;
          if (!filed) {
            filed = new Map();
            for (const d of this.defs) {
              if ((++steps & 4095) === 0) {
                this.work.checkpoint();
                yield;
              }
              if (d.container) fileUnder(filed, d.container, d.num, d.index!);
            }
          }
          if (fileUnder(filed, member.container!, num, member.index!)) {
            this.work.object();
            this.addDefinition({ ...member, num });
          }
        }
      }
    }
    yield;
    if (!(yield* this.compressedEntriesHeld())) this.repaired = true;
    // Lookups made before the objects in object streams were known are dropped.
    this.inForceCache.clear();
    this.repairing.clear();
    this.readObjectStreamDefs = new Set<Definition>();
  }

  /**
   * Whether every compressed-object entry in force leads to its object through the object stream the chain
   * gives: the entry in force for the stream's number is in use at an offset where a definition of that
   * number starts, that definition is a stream, and it holds a member at the entry's index filed under the
   * entry's number. The member is read from whichever object stream of that number holds it (see
   * `findInForce`); one whose stream an update redefined, freed or listed elsewhere is read all the same, and
   * the file is repaired. Each object stream number is looked at once, however many members point into it.
   */
  private *compressedEntriesHeld(): Generator<void, boolean, void> {
    const streams = new Map<number, Definition | null>();
    let i = 0;
    for (const [num, e] of this.entries) {
      if ((i & 4095) === 4095) {
        this.work.checkpoint();
        yield;
      }
      i += 1;
      if (e.type !== 2) continue;
      let container = streams.get(e.stream);
      if (container === undefined) {
        const ce = this.entries.get(e.stream);
        const d = ce && ce.type === 1 ? (this.defsAt.get(ce.offset) ?? (this.headerOffset > 0 ? this.defsAt.get(ce.offset + this.headerOffset) : undefined)) : undefined;
        container = d && d.num === e.stream && d.value instanceof PdfDict && d.value.stream ? d : null;
        streams.set(e.stream, container);
      }
      if (!container) return false;
      const held = container;
      if (!this.listOf(num).some((m) => m.container === held && m.index === e.index)) return false;
    }
    return true;
  }

  private *readObjectStream(d: Definition, dict: PdfDict, raw: Uint8Array, alternate: boolean, n: number, first: number): Generator<void, void, void> {
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(first) || first < 0) {
      throw damaged('an object stream has a wrong header', d.offset);
    }
    this.work.announce(n);
    const data = yield* this.streamData(d, dict, raw);
    this.largestDecoded = Math.max(this.largestDecoded, data.length);
    // Flate data that is not one whole zlib stream: qpdf warns when it reads the stream. (An encrypted file is
    // never complete, so its data is not looked at again.)
    const firstFilter = filtersOf(dict, (v) => this.resolve(v)).names[0];
    const flated = firstFilter === 'FlateDecode' || firstFilter === 'Fl';
    if (!this.security && flated && !flateIsWhole(raw, 2 * data.length + 1024)) this.objectStreamForm = true;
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
    // The header of numbers in the canonical form (the first reading of the stream is the one readers make).
    if (!alternate) d.membersPlain = plainObjectStreamHeader(data, first);
    const lexer = (this.streamLexer ??= new Lexer(data, this.work));
    lexer.reset(data);
    for (let i = 0; i < pairs.length; i += 1) {
      yield;
      this.work.object();
      const [num, off] = pairs[i];
      if (num === d.num) this.objectStreamForm = true;
      const offset = first + off;
      if (offset >= data.length) throw damaged('an object stream has a wrong offset', d.offset);
      let value: PdfValue;
      let odd: boolean;
      let alternateValue: PdfValue | undefined;
      let irregular = false;
      let digits = false;
      let plain = false;
      try {
        const r = yield* lexer.valueAtSteps(offset, { lengths: this.lengthsOf });
        ({ value, alternate: alternateValue } = r);
        // A member whose whole value is a reference: pypdf cannot read the object stream.
        irregular = r.irregular === true || value instanceof PdfRef;
        // pdf.js reads a member only within its slot (up to the next member's offset): a member that runs past
        // it, or holds a nested stream, is one pdf.js gives up on.
        const slotEnd = i + 1 < pairs.length ? first + pairs[i + 1][1] : data.length;
        odd = r.odd || r.nestedStream || r.valueEnd > slotEnd;
        // Reading the value may have skipped a long run of white space, and the rest of the slot is scanned next:
        // the event loop gets a turn between the two.
        yield;
        // Anything but white space after the value in its slot: pdf.js ignores it, MuPDF fails on the stream (a
        // top-level object would lack its `endobj`).
        if (r.valueEnd <= slotEnd && !spaceOnly(data, r.valueEnd, slotEnd)) irregular = true;
        // (A number written in more than 4,096 bytes has no value, NaN, and is not walked again; a number written
        // in digits only always has one.)
        digits = typeof value === 'number' && !Number.isNaN(value) && digitsOnly(data, skipSpace(data, offset), r.valueEnd);
        plain = r.form >= 0 && r.form <= MAX_COMMENTS;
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
      const member: Definition = { num, gen: 0, value, offset: d.offset, order: d.order + (i + 1) / (pairs.length + 2), hidden: d.hidden || alternate, container: d, index: i, ...(odd ? { undecodable: true } : {}), ...(earlier ? { alternateOf: earlier } : {}), ...(irregular ? { irregular: true } : {}), ...(digits ? { digits } : {}), ...(plain ? { plain } : {}) };
      this.addDefinition(member);
      if (!alternate) this.firstReading.set(`${d.num} ${d.offset} ${i}`, member);
      if (alternateValue !== undefined) this.addDefinition({ ...member, value: alternateValue, hidden: true, undecodable: false, alternateOf: member, syntax: true });
      if (odd) {
        this.undecodable.add(num);
        this.repaired = true;
      }
    }
  }

  // ---- what is in force ----

  /** The definition of object `num` in force: the one the cross-reference chain gives, else the latest in file order. */
  inForce(num: number): Definition | undefined {
    let found = this.inForceCache.get(num);
    if (found === undefined) {
      found = this.findInForce(num) ?? null;
      this.inForceCache.set(num, found);
    }
    if (!this.quiet && this.repairing.has(num)) this.repaired = true;
    return found ?? undefined;
  }

  private findInForce(num: number): Definition | undefined {
    const list = this.listOf(num);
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
      if (list.length > 0) this.repairing.add(num);
    }
    const visible = list.filter((d) => !d.hidden);
    const pool = visible.length > 0 ? visible : list;
    return pool.length > 0 ? pool.reduce((a, b) => (b.order >= a.order ? b : a)) : undefined;
  }

  /**
   * Whether the definition of object `num` in force is the one an in-use entry of the cross-reference chain
   * leads to (not one chosen by file order, for an object the chain does not list or lists elsewhere).
   */
  listedInForce(num: number): boolean {
    const e = this.entries.get(num);
    const d = this.inForce(num);
    if (!e || !d || e.type === 0) return false;
    if (e.type === 1) return d.num === num && (this.defsAt.get(e.offset) === d || (this.headerOffset > 0 && this.defsAt.get(e.offset + this.headerOffset) === d));
    return d.container !== undefined && d.container.num === e.stream && d.index === e.index;
  }

  /**
   * Whether every cross-reference section read, on the chain or not, is a table, and no trailer dictionary read,
   * of a section or standing alone, has /XRefStm (whatever it leads to).
   */
  private tablesOnly(): boolean {
    const table = (section: Section): boolean => section.kind === 'table' && section.hybrid === undefined && section.trailer !== undefined;
    return this.sections.every(table) && this.chainSections.every(table) && !this.trailerDicts().some((t) => t.has('XRefStm'));
  }

  /**
   * Whether a section of the cross-reference chain other than the one whose entry is in force lists `def` as in
   * use (type 1) at exactly its offset: a definition an earlier revision wrote and listed, not one found by
   * scanning. Offsets are matched exactly, as in a file whose header is at byte 0. Only in a file whose every
   * cross-reference section is a table and whose trailers have no /XRefStm.
   */
  listedByEarlierSection(def: Definition): boolean {
    if (def.container) return false;
    // Tables only: with a cross-reference stream, or a table that names one (/XRefStm, whatever it leads to), a
    // revision may have two listings, and readers differ on which they take.
    if (!this.tablesOnly()) return false;
    const current = this.entries.get(def.num);
    for (const section of this.chainSections) {
      const e = section.entries.get(def.num);
      if (e && e !== current && e.type === 1 && e.offset === def.offset && this.defsAt.get(e.offset) === def) return true;
    }
    return false;
  }

  /**
   * The generation the in-use cross-reference entry of `num` gives: 0 for an object in an object stream;
   * undefined for no entry, a free one, or one whose fields are not written in 10 and 5 digits.
   */
  entryGeneration(num: number): number | undefined {
    const e = this.entries.get(num);
    if (!e || e.type === 0) return undefined;
    if (e.type === 2) return 0;
    return e.odd ? undefined : e.gen;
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
  *shadowedCount(): Generator<void, number, void> {
    let n = 0;
    let steps = 0;
    for (const list of this.byNum.values()) {
      if ((++steps & 4095) === 0) {
        this.work.checkpoint();
        yield;
      }
      const visible = Array.isArray(list) ? list.filter((d) => !d.hidden).length : list.hidden ? 0 : 1;
      if (visible > 1) n += visible - 1;
    }
    return n;
  }
}
