// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The embedded files of the document in force: for each embedded file stream a file specification's /EF
// gives, its name, media type, relationship, decoded size, and whether the name tree and the catalog's /AF
// list it.
//
// Detection (active.ts) considers every candidate definition of every object, because readers disagree about
// which one an object number means. A description can follow only one reading: this one follows the document
// in force, and says whether it is `complete`, that is whether every other reader is bound to see the same.
// `complete` covers the container (no reader rebuilds, repairs or re-indexes the file) and the attachments (every
// reader lists the same files with the same bytes, without a warning while it lists and reads them); pages, forms
// and content are not part of it. It is not when the file is outside the plain-file profile, when anything in the file, read or not, is written
// outside the one form every reader reads alike (syntax, white space, headers, streams, cross-reference
// sections, trailers, the ending), when the files described are not exactly the files counted, when anything
// counted is unresolved, or when any object read on the way has more than one reading, a key read is repeated,
// a name could be read two ways, a stream is claimed by two file specifications, or a stream cannot be decoded.
// Every such rule is conservative: when in doubt the report is not complete.

import { PdfToolsError } from './errors.ts';
import { canonicalHeader, canonicalText } from './canonical.ts';
import { inflateWhole } from './filters.ts';
import { plainIntegers, type Definition, type Reader } from './reader.ts';
import { plainText, printableAscii, stringBytes, textOf } from './text.ts';
import type { EmbeddedFile, EmbeddedFiles } from './types.ts';
import { isName, PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import { checkXml } from './xml.ts';

/** Nodes visited between two yields. */
const STEP = 256;

/** Keys of a file specification that name the file for one platform, or relate it to other files or systems. */
const SPEC_OTHER = ['DOS', 'Mac', 'Unix', 'RF', 'FS'];
/** Keys of a stream dictionary that put its data in another file. */
const EXTERNAL_DATA = ['F', 'FFilter', 'FDecodeParms'];

/**
 * The longest name, name-tree key, `/Limits` string or date read, in bytes as written. No file name comes near it;
 * a longer string is not complete, and is compared with nothing.
 */
const MAX_TEXT = 4096;

/** The most entries of a file specification (MuPDF loses the name and the data of one of more than 101). */
const MAX_SPEC_ENTRIES = 100;

/**
 * pypdf's limits on what it reads: the entries of an array or a dictionary (it refuses the object), the bytes a
 * stream is written in or decodes to (one embedded file, an object stream), and the bytes all embedded files
 * decode to together (its attachments dictionary).
 */
const PYPDF_ENTRIES = 100_000;
const PYPDF_FILE = 75_000_000;
const PYPDF_FILES = 250_000_000;

/** The most entries a name tree lists: pypdf lists no file from a longer one. */
const MAX_ENTRIES = 1000;

/** The text a report may carry however small the file, in characters (see describeSpecs). */
const MIN_REPORT_TEXT = 1 << 20;

/** The most definitions of the catalog that may stay complete (see olderCatalogsAllowed). */
const MAX_CATALOG_DEFINITIONS = 8;
/** The most values compared between the catalog in force and its older definitions, all of them together. */
const MAX_CATALOG_NODES = 4096;
/** The most bytes of strings, as written, compared between the catalog in force and its older definitions. */
const MAX_CATALOG_STRING_BYTES = 65536;
/** The keys an older catalog may lack or have otherwise: what an update adds to attach a file, and the XMP. */
const CATALOG_UPDATE_KEYS = ['Names', 'AF', 'Metadata'];

/** Whether a media type is XML: `text/xml`, `application/xml`, or a type with the `+xml` suffix. */
const isXmlType = (type: string | null): boolean => {
  if (type === null) return false;
  const t = type.split(';')[0].trim().toLowerCase();
  return t === 'text/xml' || t === 'application/xml' || /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*\+xml$/.test(t);
};

/**
 * Whether the bytes at `at` are `num gen obj` at the start of a line: the numbers in digits, one space between
 * the three. (What follows `obj` needs no check: the definition was read with `obj` as a keyword there, and white
 * space or a byte readers read otherwise after it is refused as syntax.)
 */
function plainHeader(b: Uint8Array, at: number, num: number, gen: number): boolean {
  if (b[at - 1] !== 0x0a && b[at - 1] !== 0x0d) return false;
  const digits = (from: number): { value: number; end: number } | null => {
    let i = from;
    let value = 0;
    while (b[i] >= 0x30 && b[i] <= 0x39) value = value * 10 + b[i++] - 0x30;
    return i === from ? null : { value, end: i };
  };
  const n = digits(at);
  if (!n || n.value !== num || b[n.end] !== 0x20) return false;
  const g = digits(n.end + 1);
  // `obj` right after the one space (a comment there is read otherwise).
  return g !== null && g.value === gen && b[g.end] === 0x20 && b[g.end + 1] === 0x6f;
}

/**
 * Whether the file ends with `startxref` at the start of a line, an end of line, the offset `at` in digits, an end
 * of line and `%%EOF`, then at most one end of line. Readers look for `startxref` from the end, each over its own distance and each
 * skipping other bytes differently (a comment, a second `startxref`, more bytes than qpdf looks at).
 */
function plainEnding(b: Uint8Array, at: number | undefined): boolean {
  const tail = Buffer.from(b.buffer, b.byteOffset + Math.max(0, b.length - 64), Math.min(b.length, 64)).toString('latin1');
  const m = /(?:^|[\r\n])startxref(?:\r\n|\r|\n)(\d+)(?:\r\n|\r|\n)%%EOF(?:\r\n|\r|\n)?$/.exec(tail);
  return m !== null && at !== undefined && Number(m[1]) === at;
}

/** Byte order of two strings, as name-tree keys are sorted. */
const compareBytes = (a: Uint8Array, b: Uint8Array): number => Buffer.compare(a, b);


/** A date as the format writes it: D:YYYY, then optionally MM, DD, HH, mm, SS, and Z or an offset HH'mm. */
const PDF_DATE = /^D:(\d{4})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:Z|[+-](\d{2})(?:'(\d{2})'?)?)?)?)?)?)?)?$/;

/**
 * Whether `text` is a date as the format writes it with every field in range: the year from 1970 (MuPDF warns
 * about an earlier one), the month 01 to 12, the day 01 to 31, the hour 00 to 23, minutes and seconds 00 to 59, an
 * offset of at most 14 hours and 59 minutes (MuPDF warns about any field out of range).
 */
function plainDate(text: string): boolean {
  const m = PDF_DATE.exec(text);
  if (m === null) return false;
  const [, year, month, day, hour, minute, second, offsetHours, offsetMinutes] = m.map((x) => (x === undefined ? undefined : Number(x)));
  const within = (v: number | undefined, lo: number, hi: number): boolean => v === undefined || (v >= lo && v <= hi);
  return (year as number) >= 1970 && within(month, 1, 12) && within(day, 1, 31) && within(hour, 0, 23) && within(minute, 0, 59) && within(second, 0, 59) && within(offsetHours, 0, 14) && within(offsetMinutes, 0, 59);
}

/**
 * Follows references through the definitions in force (at most 8), without counting the objects as read. A
 * reference to an object the chain does not list as in use, or under another generation, is null, as readers
 * that check it read it.
 */
const peek = (reader: Reader, v: PdfValue | undefined): PdfValue => {
  let x: PdfValue = v ?? null;
  for (let hops = 0; x instanceof PdfRef && hops < 8; hops += 1) {
    const d = reader.inForce(x.num);
    x = d && d.gen === x.gen && reader.listedInForce(x.num) ? d.value : null;
  }
  return x instanceof PdfRef ? null : x;
};

/**
 * Whether pdf.js opens the file without a warning about its pages. When it opens a file it takes the number of
 * pages from the top /Pages node's /Count (or from the linearization dictionary, when it accepts one) and, for
 * more than one page, loads the last page by walking the tree; any failure there is a warning, and a top node
 * that is no dictionary, or a /Count that is no integer, fails the opening. So: /Pages a dictionary with an
 * integer /Count; for more than one page, a tree whose nodes are reached once by reference, each node with
 * /Kids an array and a /Count that is the number of pages below it; for an accepted linearization dictionary,
 * /N that /Count and /O a page. Nothing else about pages is checked: pages are not part of what `complete` says.
 */
function* pagesOpen(reader: Reader, catalog: PdfDict, first: PdfDict | undefined, tick: () => boolean): Generator<void, boolean, void> {
  const value = (v: PdfValue | undefined): PdfValue => peek(reader, v);
  const root = value(catalog.get('Pages'));
  if (!(root instanceof PdfDict) || root.stream) return false;
  const total = value(root.get('Count'));
  if (typeof total !== 'number' || !Number.isInteger(total)) return false;
  // A linearization dictionary pdf.js accepts: the first object, /Linearized a positive number, /L the length.
  if (first?.has('Linearized') && first.get('L') === reader.bytes.length) {
    if (first.get('N') !== total) return false;
    const o = first.get('O');
    const page = typeof o === 'number' ? value(new PdfRef(o, 0)) : null;
    // A page as pdf.js takes it: /Type /Page, or no /Type and no /Kids but /Contents.
    if (!(page instanceof PdfDict) || !(isName(value(page.get('Type')), 'Page') || (!page.has('Type') && !page.has('Kids') && page.has('Contents')))) return false;
  }
  if (total <= 1) return true;
  // pdf.js takes a node with /Type /Page, or without /Kids, for a page.
  const leaf = (n: PdfDict): boolean => isName(value(n.get('Type')), 'Page') || !n.has('Kids');
  const seen = new Set<PdfDict>();
  let pages = 0;
  const stack: (PdfDict | { done: PdfDict; before: number })[] = [root];
  while (stack.length > 0) {
    if (tick()) yield;
    const item = stack.pop()!;
    if (!(item instanceof PdfDict)) {
      if (value(item.done.get('Count')) !== pages - item.before) return false;
      continue;
    }
    if (item.stream || seen.has(item) || seen.size > reader.work.limits.maxObjects) return false;
    seen.add(item);
    if (leaf(item)) {
      pages += 1;
      continue;
    }
    const kids = value(item.get('Kids'));
    if (!Array.isArray(kids)) return false;
    stack.push({ done: item, before: pages });
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      const kid = value(kids[i]);
      if (!(kids[i] instanceof PdfRef) || !(kid instanceof PdfDict)) return false;
      stack.push(kid);
    }
  }
  return pages === total;
}

/** A value as found: the value after its references were followed, and the definition that holds it. */
interface Found {
  value: PdfValue;
  holder: Definition | undefined;
}

interface Spec {
  dict: PdfDict;
  holder: Definition;
}

interface Entry {
  spec: Spec;
  file: EmbeddedFile;
  num: number;
}

/** What every family of rules shares: the reader, the verdict, the walk's clock, and how values are read. */
interface Walk {
  reader: Reader;
  work: Reader['work'];
  maxDepth: number;
  /** One rule of completeness is broken; each rule has a name, so that each can be tested on its own. */
  incomplete: (rule: string) => void;
  /** Counts a step: true when it is time to give the event loop a turn. */
  tick: () => boolean;
  /** Object numbers read, with the generation each was referred to by: each must have one reading only. */
  used: Map<number, Set<number>>;
  /** Follows references through the definitions in force, recording each object read. */
  follow: (v: PdfValue | undefined, holder: Definition | undefined) => Found;
  /** The value of a key (written once: a repeated key is refused as syntax). */
  once: (d: PdfDict, key: string) => PdfValue | undefined;
  /** Whether a dictionary has a key. */
  has: (d: PdfDict, key: string) => boolean;
  /** A string found, decoded once however often it is used; null for anything else. */
  text: (f: Found) => Text | null;
  /** The order of two keys, each pair compared once (see Key). */
  cmp: (a: Key, b: Key) => number;
}

/**
 * A name-tree key or limit, compared by its bytes (the format) and by its text (as qpdf compares them): `a` comes
 * before `b` only when it does in both orders.
 */
interface Key {
  bytes: Uint8Array;
  text: Buffer;
}

/** A string as read: its bytes (decrypted), its text, and what the rules ask of it, each worked out once. */
interface Text {
  holder: Definition | undefined;
  readonly bytes: Uint8Array;
  /** Longer than MAX_TEXT as written. */
  long: boolean;
  /** A hex string with characters that are not hex digits. */
  irregular: boolean;
  /** The text, as `textOf` gives it. */
  readonly text: string;
  /** Whether every reader shows it as `text` (see plainText). */
  readonly plain: boolean;
  /** The text when it is printable ASCII without a backslash or a slash, else null (see printableAscii). */
  readonly ascii: string | null;
  readonly key: Key;
}

class StringText implements Text {
  readonly holder: Definition | undefined;
  readonly long: boolean;
  readonly irregular: boolean;
  readonly #decode: () => Uint8Array;
  #bytes: Uint8Array | undefined;
  #ascii: string | null | undefined;
  #text: string | undefined;
  #plain: boolean | undefined;
  #key: Key | undefined;
  constructor(holder: Definition | undefined, decode: () => Uint8Array, long: boolean, irregular: boolean) {
    this.holder = holder;
    this.#decode = decode;
    this.long = long;
    this.irregular = irregular;
  }
  /** Decoded when first asked for: a string too long to be compared is never decoded for a comparison. */
  get bytes(): Uint8Array {
    this.#bytes ??= this.#decode();
    return this.#bytes;
  }
  get ascii(): string | null {
    if (this.#ascii === undefined) this.#ascii = printableAscii(this.bytes);
    return this.#ascii;
  }
  get text(): string {
    this.#text ??= this.ascii ?? textOf(this.bytes);
    return this.#text;
  }
  get plain(): boolean {
    this.#plain ??= this.ascii !== null || plainText(this.bytes, this.text);
    return this.#plain;
  }
  get key(): Key {
    this.#key ??= { bytes: this.bytes, text: Buffer.from(this.text, 'utf8') };
    return this.#key;
  }
}

/** The newest trailer's /Size, or -1. */
const newestSizeOf = (reader: Reader): number => (typeof reader.trailer.Size === 'number' ? reader.trailer.Size : -1);

/**
 * Whether a definition is written in the canonical form (see canonical.ts): its header and its text, or for a
 * member of an object stream its slot and the header of the stream.
 */
function canonicalDefinition(reader: Reader, d: Definition): boolean {
  // The form of each object is noted as it is parsed: its header is checked here.
  if (d.container) return d.plain === true && d.container.membersPlain === true && canonicalDefinition(reader, d.container);
  return d.plain === true && canonicalHeader(reader.bytes, d.offset);
}

/** The container: the profile, the cross-reference chain, the trailers, and object numbers. */
function* checkContainer(w: Walk, unresolved: number): Generator<void, void, void> {
  const { reader, incomplete } = w;
  // The profile: a file that is not encrypted, starts with %PDF- at byte 0 (offsets from there).
  // Encryption and bytes before the header are where readers were seen to differ most (padding of partial
  // cipher blocks, offsets counted from the file or from the header): such a file is never complete.
  // (The security handler and the trailer's /Encrypt both come from a trailer dictionary.)
  if (reader.trailerDicts().some((t) => t.has('Encrypt'))) incomplete('encrypted');
  // The header line in its one form: `%PDF-` and a version of one digit, a point and one digit, then an end of line.
  // The versions every reader knows: 1.0 to 1.7 and 2.0 (MuPDF and pdf.js warn about others).
  if (reader.headerOffset !== 0 || !/^%PDF-(?:1\.[0-7]|2\.0)(?:\r\n|\n|\r)/.test(Buffer.from(reader.bytes.subarray(0, 16)).toString('latin1'))) incomplete('header-offset');
  // The file ends where every reader looks for its last startxref: nothing after %%EOF but one end of line.
  if (!plainEnding(reader.bytes, reader.chainStart())) incomplete('ending');
  if (unresolved !== 0) incomplete('unresolved');
  // A file that had to be repaired is read from what a rebuilding reader finds, which another reader may not.
  if (reader.repaired) incomplete('repaired');
  // (An entry that gives another generation than the header it points at is refused below, for every
  // section: 'xref-offset'.)
  // Cross-reference streams: data said to be in another file, or not as long as the entries declare, are
  // refused or read otherwise by strict readers.
  if (reader.xrefStreamSizes) incomplete('xref-stream');
  if (reader.trailerSyntax) incomplete('trailer-syntax');
  if (reader.xrefTableForm) incomplete('xref-table');
  // An entry of a type other than 0, 1 or 2: pdf.js drops it, other readers refuse the section.
  if (reader.xrefEntryType) incomplete('xref-stream');
  // A trailer /Size that is missing, a reference, or not written in digits: qpdf refuses the trailer. Every
  // trailer in the file counts, those of older revisions too.
  if (reader.trailerSize) incomplete('size');
  if (reader.objectStreamForm) incomplete('object-stream');
  // An object stream or a cross-reference stream that decodes to more than pypdf decodes.
  if (reader.largestDecoded > PYPDF_FILE) incomplete('pypdf-size');
  // An object held by an object stream that an update redefined or freed: readers no longer find it.
  if (!(yield* reader.objectStreamsInForce())) incomplete('object-stream-in-force');
  // An offset of the chain that points near its section, not at it: pypdf and others look elsewhere.
  if (reader.chainOffsets || reader.xrefAfterSpace) incomplete('xref-offset');
  for (const t of reader.trailerDicts()) {
    // (A cross-reference stream's dictionary is a definition: checked with every other one below.)
    if (!t.stream) {
      const stack: PdfValue[] = [t];
      while (stack.length > 0) {
        const v = stack.pop();
        const items = Array.isArray(v) ? v : v instanceof PdfDict ? v.entries.map(([, x]) => x) : [];
        if (items.length > PYPDF_ENTRIES) incomplete('pypdf-entries');
        for (const x of items) if (x !== null && typeof x === 'object') stack.push(x);
      }
      continue;
    }
    // (A /Length that does not fit the data needed repair, or is read otherwise: 'repaired' or 'syntax'.)
    if (EXTERNAL_DATA.some((k) => t.has(k)) || t.all('Type').length !== 1 || !isName(t.get('Type'), 'XRef')) incomplete('xref-stream');
  }
  // (Syntax readers read differently in a cross-reference stream dictionary, and its /Length written otherwise than
  // in digits, are refused with every other definition below.)
  const newestSize = newestSizeOf(reader);
  if (!(yield* reader.entriesWithin(Math.max(0, newestSize)))) incomplete('size');
  // Every number is below /Size, and /Size is one more than the highest: so that highest number must be below
  // what qpdf accepts (a third of the file length: it ignores objects above that, and refuses headers at it) and
  // below what MuPDF accepts (8388607; it rebuilds the file otherwise).
  if (newestSize - 1 >= Math.min(Math.floor(reader.bytes.length / 3), 8388607)) incomplete('object-number');
  // An entry that points near its object (at white space or a comment before it): pypdf drops the object.
  if (!(yield* reader.entriesExact())) incomplete('xref-offset');
  // A cross-reference stream the entries in force do not list: qpdf warns.
  if (!reader.xrefStreamsListed()) incomplete('xref-stream');
  // The trailers and cross-reference streams of the chain in the canonical form.
  const chain = reader.chainTexts();
  if (chain.trailers.some((at) => !canonicalText(reader.bytes, at, reader.bytes.length, true)) || chain.streams.some((d) => !canonicalDefinition(reader, d))) incomplete('form');
}

/** The catalog the trailers name, and the pages as pdf.js reads them when it opens the file. Returns the catalog's holder. */
function* checkCatalog(w: Walk, catalog: PdfDict): Generator<void, Definition | undefined, void> {
  const { reader, incomplete, tick, follow, once } = w;
  const root = follow(reader.trailer.Root, undefined);
  // (The catalog given is the one the newest trailer's /Root leads to: 'trailer-roots' refuses a direct /Root.)
  const rootNum = reader.trailer.Root instanceof PdfRef ? reader.trailer.Root.num : undefined;
  for (const t of reader.trailerDicts()) {
    const roots = t.all('Root');
    if (roots.length > 1 || roots.some((r) => !(r instanceof PdfRef) || r.num !== rootNum)) incomplete('trailer-roots');
  }
  // The newest trailer names the catalog itself: qpdf reads /Root from it only, other readers from any trailer.
  // (Older trailers may leave it out, as the main trailer of a linearized file does.)
  if (reader.newestTrailer?.all('Root').length !== 1) incomplete('trailer-roots');
  const catalogHolder = root.holder;
  // The pages as far as pdf.js reads them when it opens the file (see pagesOpen).
  let first: Definition | undefined;
  for (const d of reader.defs) if (!d.container && !d.hidden && !d.alternateOf && (!first || d.offset < first.offset)) first = d;
  if (!(yield* pagesOpen(reader, catalog, first?.value instanceof PdfDict ? first.value : undefined, tick))) incomplete('pages-open');
  // A catalog without /Type /Catalog: pypdf looks for another object as the catalog.
  if (!isName(follow(once(catalog, 'Type'), catalogHolder).value, 'Catalog')) incomplete('catalog-type');
  return catalogHolder;
}

/** The /EmbeddedFiles name tree: each file specification it lists, with the keys it is listed under. */
function* readNameTree(w: Walk, catalog: PdfDict, catalogHolder: Definition | undefined): Generator<void, Map<PdfDict, string[]>, void> {
  const { maxDepth, incomplete, tick, follow, once, text, cmp } = w;
  // Readers list the tree in order (pdf.js keeps one entry per key), or search it by /Limits; so the keys
  // must be unique (also once decoded), in order, and within the /Limits of every node above them.
  const listed = new Map<PdfDict, string[]>();
  let entries = 0;
  const names = follow(once(catalog, 'Names'), catalogHolder);
  if (names.value instanceof PdfDict && names.value.stream) incomplete('names-not-dict');
  if (names.value instanceof PdfDict) {
    const tree = follow(once(names.value, 'EmbeddedFiles'), names.holder);
    if (tree.value !== null) {
      type Frame = { node: Found; depth: number } | { limits: [Key, Key]; from: number };
      const stack: Frame[] = [{ node: tree, depth: 0 }];
      const seen = new Set<PdfDict>();
      /** The /Kids and /Names arrays walked: one met again (shared by two nodes) is not walked again. */
      const arrays = new Set<PdfValue[]>();
      const fresh = (a: PdfValue[]): boolean => {
        if (arrays.has(a)) {
          incomplete('tree-node');
          return false;
        }
        arrays.add(a);
        return true;
      };
      const keys: Key[] = [];
      /** High limits of nodes done, each checked against the next key. */
      const pendingHigh: Key[] = [];
      while (stack.length > 0) {
        if (tick()) yield;
        const frame = stack.pop()!;
        if ('limits' in frame) {
          // The keys below the node are keys[from..]: in order (else 'tree-order'), so the first and the last
          // must lie within the limits. One comparison each per node keeps the check linear in the key bytes.
          const [lo, hi] = frame.limits;
          if (frame.from < keys.length && (cmp(lo, keys[frame.from]) > 0 || cmp(keys[keys.length - 1], hi) > 0)) incomplete('tree-limits');
          // Limits that reach over the keys of another node: a reader that searches by /Limits looks in the wrong
          // node. Every key before the node is below its low limit, every key after it above its high one.
          if (frame.from > 0 && cmp(keys[frame.from - 1], lo) >= 0) incomplete('tree-limits');
          pendingHigh.push(hi);
          continue;
        }
        const { node, depth } = frame;
        // A node met twice (a loop, a kid listed twice, or one shared by two parents): pdf.js reports duplicate
        // entries, qpdf repairs the tree. Too deep: not walked (unresolved).
        if (node.value instanceof PdfDict && seen.has(node.value)) {
          incomplete('tree-node');
          continue;
        }
        // A node that is not a dictionary (the root, or a kid), or a stream: pypdf warns, pdf.js and qpdf skip it.
        if (!(node.value instanceof PdfDict) || node.value.stream) {
          incomplete('tree-node');
          continue;
        }
        if (depth > maxDepth) continue;
        seen.add(node.value);
        // /Limits: two strings in order, required below the root; checked when the node's subtree is done.
        const limits = once(node.value, 'Limits');
        if (limits !== undefined) {
          const l = follow(limits, node.holder);
          // Each limit a string every reader decodes to the same text, as a key must be.
          const limit = (v: PdfValue): Key | null => {
            const t = text(follow(v, l.holder));
            return t !== null && !t.long && t.plain && !t.irregular ? t.key : null;
          };
          const pair = Array.isArray(l.value) && l.value.length === 2 ? l.value : null;
          const lo = pair === null ? null : limit(pair[0]);
          const hi = pair === null ? null : limit(pair[1]);
          if (lo === null || hi === null || cmp(lo, hi) > 0) incomplete('tree-limits');
          else stack.push({ limits: [lo, hi], from: keys.length });
        } else if (depth > 0) {
          incomplete('tree-limits');
        }
        const kids = once(node.value, 'Kids');
        const items = once(node.value, 'Names');
        if (kids !== undefined && items !== undefined) incomplete('kids-and-names');
        // A node with neither a non-empty /Names nor a non-empty /Kids: qpdf warns when it lists the files.
        const filled = (x: PdfValue | undefined): boolean => {
          const v = follow(x, node.holder).value;
          return Array.isArray(v) && v.length > 0;
        };
        if (!filled(kids) && !filled(items)) incomplete('name-tree-empty');
        if (kids !== undefined) {
          const list = follow(kids, node.holder);
          // (A /Kids that is no array leaves the node without kids: 'name-tree-empty' or 'kids-and-names'.)
          if (Array.isArray(list.value) && fresh(list.value)) {
            // Kids by reference: qpdf converts a kid written as a direct dictionary, and warns.
            if (list.value.some((k) => !(k instanceof PdfRef))) incomplete('tree-node');
            for (let i = list.value.length - 1; i >= 0; i -= 1) stack.push({ node: follow(list.value[i], list.holder), depth: depth + 1 });
          }
        }
        if (items !== undefined) {
          const list = follow(items, node.holder);
          if (!Array.isArray(list.value) || list.value.length % 2 !== 0) {
            incomplete('names-not-pairs');
            continue;
          }
          if (!fresh(list.value)) continue;
          for (let i = 0; i + 1 < list.value.length; i += 2) {
            if (tick()) yield;
            const spec = follow(list.value[i + 1], list.holder).value;
            // A key given by reference: pypdf takes the reference for a value and pairs the items otherwise.
            const t = list.value[i] instanceof PdfString ? text(follow(list.value[i], list.holder)) : null;
            if (t === null || !(spec instanceof PdfDict)) {
              incomplete('tree-entry');
              continue;
            }
            // A key too long to be a name is not read, nor compared.
            // pypdf lists no file at all from a tree of more than 1 000 entries (embedded_files_maximum_count).
            entries += 1;
            if (entries > MAX_ENTRIES) incomplete('tree-count');
            const listings = listed.get(spec) ?? [];
            listed.set(spec, listings);
            if (t.long) {
              incomplete('key-encoding');
              listings.push('');
              continue;
            }
            const key = t.text;
            // Covered by the key having to be the file name, whose text is checked the same way; kept so that
            // a key is never trusted on its own.
            if (!t.plain || t.irregular) incomplete('key-encoding');
            // In order by the bytes and by the text (qpdf compares keys as text).
            const k = t.key;
            if (keys.length > 0 && compareBytes(keys[keys.length - 1].bytes, k.bytes) >= 0) incomplete('tree-order');
            if (keys.length > 0 && Buffer.compare(keys[keys.length - 1].text, k.text) >= 0) incomplete('tree-order');
            for (const hi of pendingHigh) if (cmp(hi, k) >= 0) incomplete('tree-limits');
            pendingHigh.length = 0;
            keys.push(k);
            listings.push(key);
          }
        }
      }
    }
  } else if (names.value !== null) {
    incomplete('names-not-dict');
  }
  return listed;
}

/** The catalog's /AF: each file specification it lists, with how many times. */
function* readAssociated(w: Walk, catalog: PdfDict, catalogHolder: Definition | undefined): Generator<void, Map<PdfDict, number>, void> {
  const { incomplete, tick, follow, once } = w;
  const associated = new Map<PdfDict, number>();
  const af = follow(once(catalog, 'AF'), catalogHolder);
  if (Array.isArray(af.value)) {
    for (const item of af.value) {
      if (tick()) yield;
      const spec = follow(item, af.holder).value;
      if (spec instanceof PdfDict) associated.set(spec, (associated.get(spec) ?? 0) + 1);
      else incomplete('af-item');
    }
  } else if (af.value !== null) {
    incomplete('af-not-array');
  }
  return associated;
}

/**
 * Whether the /Length of stream definition `d` is written as a whole number in digits, directly or in the
 * object a reference leads to: qpdf ignores another (13.0, +13) and looks for `endstream`. Undefined when it is
 * written directly: the caller then checks the dictionary's text with plainIntegers, which gives way on a long
 * dictionary (no generator runs for the other definitions).
 */
function integerLength(reader: Reader, d: Definition): boolean | undefined {
  const dict = d.value;
  if (!(dict instanceof PdfDict) || !dict.stream || d.container) return true;
  const v = dict.get('Length');
  const text = (from: number, to: number): string => Buffer.from(reader.bytes.subarray(from, to)).toString('latin1');
  if (v instanceof PdfRef) {
    const target = reader.inForce(v.num);
    if (!target) return false;
    if (target.container) return target.digits === true;
    // The object's text after its header, up to endobj: a whole number only.
    const body = /^\d+[ \t\r\n]+\d+[ \t\r\n]+obj([\s\S]*?)endobj/.exec(text(target.offset, target.offset + 64));
    return body !== null && /^\s*\d+\s*$/.test(body[1]);
  }
  // Written directly: the dictionary's text is checked by the caller.
  return dict.has('Length') ? undefined : false;
}

/**
 * What the walk over every value of every definition finds for the description (detection walks them all once, and
 * hands each value here): in the definitions in force, every dictionary with /EF (a file specification) and every
 * file attachment annotation; and the rules a value breaks.
 */
export class Values {
  readonly specs: Spec[] = [];
  readonly specSeen = new Set<PdfDict>();
  /** The /FS of every file attachment annotation in the definitions in force, with its holder. */
  readonly attached: Found[] = [];
  /** The rules broken by a value. */
  readonly broken = new Set<string>();
  private readonly reader: Reader;
  private def: Definition | undefined;
  private inForce = false;
  /** References are compared with the generation of their objects only when one of either is not 0. */
  private readonly generations: boolean;
  constructor(reader: Reader) {
    this.reader = reader;
    this.generations = reader.referencesWithGenerations() || reader.defs.some((d) => d.gen !== 0);
  }
  /** One value of definition `def`, in the order detection walks them. */
  visit(v: PdfValue, def: Definition): void {
    // Further readings of a definition in force are compared with it (every holder is a used object).
    if (def.alternateOf) return;
    const { reader } = this;
    if (def !== this.def) {
      this.def = def;
      this.inForce = reader.inForce(def.num) === def;
    }
    const inForce = this.inForce;
    if (v instanceof PdfRef) {
      // A reference whose generation is not its object's is null for readers that compare them.
      if (inForce && this.generations) {
        const target = reader.inForce(v.num);
        if (target && target.gen !== v.gen) this.broken.add('reference-generation');
      }
    } else if (Array.isArray(v)) {
      if (v.length > PYPDF_ENTRIES) this.broken.add('pypdf-entries');
    } else if (v instanceof PdfDict) {
      if (v.entries.length > PYPDF_ENTRIES) this.broken.add('pypdf-entries');
      // One pass over the entries: a /Subtype (the last one) and an /EF.
      let subtype: PdfValue | undefined;
      let ef = false;
      for (const [k, x] of v.entries) {
        if (k === 'Subtype') subtype = x;
        else if (k === 'EF') ef = true;
      }
      // A file attachment annotation, wherever it is: a reader that loads the page it is on shows its file.
      if (inForce && subtype !== undefined && isName(peek(reader, subtype), 'FileAttachment')) this.attached.push({ value: v.get('FS') ?? null, holder: def });
      if (ef) {
        if (!inForce || this.specSeen.has(v)) this.broken.add('ef-elsewhere');
        else {
          this.specSeen.add(v);
          this.specs.push({ dict: v, holder: def });
        }
      }
    }
  }
}

/** Every definition in the file, read or not: the one form for each. */
function* scanDefinitions(w: Walk, values: Values): Generator<void, { specs: Spec[]; specSeen: Set<PdfDict>; attached: Found[] }, void> {
  const { reader, incomplete, tick } = w;
  const newestSize = newestSizeOf(reader);
  const { specs, specSeen, attached } = values;
  for (const rule of values.broken) incomplete(rule);
  // The one form is checked in every file, also one without embedded files (a reader may refuse that file).
  for (const def of reader.defs) {
    if (tick()) yield;
    // Syntax readers read differently, anywhere in the file: an object a reader reads otherwise may be one it
    // reaches by another way (a repaired file, an object stream read whole), or make it refuse the file.
    if (def.syntax || def.irregular) incomplete('syntax');
    // Further readings of a definition in force are compared with it below (every holder is a used object).
    if (def.alternateOf) continue;
    // An object found only by scanning (inside other data, or at an offset no section of the chain gives): a
    // reader that rebuilds the file reads it.
    if (def.hidden) incomplete('hidden');
    // An object numbered at or above the newest /Size: qpdf ignores it, MuPDF rebuilds the file.
    if (def.num >= newestSize) incomplete('size');
    // Generation 65535 marks a free entry: qpdf does not read an object in use with it.
    if (def.gen >= 65535) incomplete('generation');
    // A stream /Length not written as a whole number: qpdf looks for endstream instead.
    let lengthOk = integerLength(reader, def);
    // Written directly: every /Length in the dictionary's text, from the header to the stream data, followed by
    // digits only.
    if (lengthOk === undefined) lengthOk = yield* plainIntegers(def.value as PdfDict, reader.bytes.subarray(def.offset, (def.value as PdfDict).stream!.start), ['Length']);
    if (!lengthOk) incomplete('extent');
    // A stream longer than the longest /Length pypdf accepts.
    if (def.value instanceof PdfDict && def.value.stream && Math.max(def.value.stream.data.length, def.value.stream.declaredLength ?? 0) > PYPDF_FILE) incomplete('pypdf-size');
    // A header written as every reader reads it: the numbers, then `obj`, with only spaces, tabs and ends of
    // line between them (pdf.js takes a vertical tab or a form feed as part of a token).
    if (!def.container && !plainHeader(reader.bytes, def.offset, def.num, def.gen)) incomplete('header');
    // Every definition in the canonical form, in force or not, also one that leads to no file: a reader opening the
    // file reads the page tree, parses every member of an object stream it opens (free and shadowed ones too), and
    // reads again the header of an object an update replaces or frees; it may refuse the file over any of them.
    if (!canonicalDefinition(reader, def)) incomplete('form');
  }
  return { specs, specSeen, attached };
}

/** Each file specification, and each stream its /EF gives: the files described. */
function* describeSpecs(w: Walk, specs: Spec[], listed: Map<PdfDict, string[]>, associated: Map<PdfDict, number>): Generator<void, { entries: Entry[]; owners: Map<number, number> }, void> {
  const { reader, work, incomplete, used, follow, once, has, text } = w;
  const entries: Entry[] = [];
  const owners = new Map<number, number>();
  let decoding = true;
  interface Measured {
    size: number | null;
    xml: EmbeddedFile['xml'];
    /** Flate data that is not one whole zlib stream: readers extract different bytes from it. */
    flateDiffers: boolean;
  }
  /**
   * The size of a stream's data once decoded, and the XML check of it. In a file that may be complete, Flate
   * data is read as one whole zlib stream; data readers read differently is measured as this library reads it.
   * A decoder that fails has done work the budget does not count: after one, nothing more is decoded, so many
   * such files cannot add up.
   */
  const measure = function* (def: Definition, s: PdfDict, read: Uint8Array, flate: boolean, mediaType: string | null): Generator<void, Measured, void> {
    const result: Measured = { size: null, xml: null, flateDiffers: false };
    if (!decoding) return result;
    try {
      let decoded: Uint8Array | undefined;
      if (flate && !reader.security) {
        try {
          decoded = inflateWhole(read, work);
        } catch (error) {
          if (!(error instanceof PdfToolsError) || error.code !== 'DAMAGED') throw error;
          result.flateDiffers = true;
        }
      }
      // The data is decoded to be measured (and an XML file checked), and not kept.
      decoded ??= yield* reader.streamData(def, s, read);
      result.size = decoded.length;
      if (isXmlType(mediaType)) result.xml = yield* checkXml(decoded, () => work.checkpoint());
    } catch (error) {
      const budget = error instanceof PdfToolsError && error.code === 'LIMIT_EXCEEDED' && (error.details.limit === 'maxStreamBytes' || error.details.limit === 'maxInflateBytes');
      if (!(error instanceof PdfToolsError) || (error.code !== 'DAMAGED' && !budget)) throw error;
      decoding = false;
    }
    return result;
  };
  /** What is read from one stream: its rules and its measure, once however many file specifications give it. */
  interface Described extends Measured {
    mediaType: string | null;
  }
  const described = new Map<Definition, Described>();
  /** The /Params dictionaries whose dates were read. */
  const paramsRead = new Set<PdfDict>();
  /** The bytes of every stream described, decoded. */
  let total = 0;
  const describe = function* (def: Definition, s: PdfDict): Generator<void, Described, void> {
    if (EXTERNAL_DATA.some((k) => has(s, k))) incomplete('external-data');
    if (has(s, 'DecodeParms') && has(s, 'DP')) incomplete('dp-and-decodeparms');
    const sType = once(s, 'Type');
    if (sType !== undefined) {
      const t = follow(sType, def).value;
      if (!(t instanceof PdfName) || t.name !== 'EmbeddedFile') incomplete('stream-type');
    }
    // /Params dates as the format writes them: MuPDF warns about any other, and shows no date.
    // (Read once however many streams share it, through the object that holds it.)
    const params = follow(once(s, 'Params'), def);
    if (params.value instanceof PdfDict && !paramsRead.has(params.value)) {
      paramsRead.add(params.value);
      for (const key of ['CreationDate', 'ModDate']) {
        const date = once(params.value, key);
        if (date === undefined) continue;
        const t = text(follow(date, params.holder));
        if (t === null || t.long || !plainDate(t.text)) incomplete('params-date');
      }
    }
    let mediaType: string | null = null;
    const sub = once(s, 'Subtype');
    if (sub !== undefined) {
      const m = follow(sub, def).value;
      if (m instanceof PdfName) mediaType = m.name;
      else if (m !== null) incomplete('subtype-not-name');
    }
    // The extent of the data: readers that trust /Length and readers that look for `endstream` must agree.
    const length = follow(once(s, 'Length'), def).value;
    // (A /Length not written as a whole number in digits is refused for every stream above, this one too.)
    const data = s.stream!.data;
    // The data cut to /Length when it is shorter (a first reading may hold the end of line before `endstream`).
    const extent = typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 && length < data.length;
    // (Data whose /Length does not reach `endstream`, or with more than one end of line before it, is syntax
    // readers read otherwise: 'syntax'; a /Length that does not match the data needed repair: 'repaired'.)
    // The profile: no filter, or one whole /FlateDecode stream, written directly (not /Fl, which is meant for
    // inline images). Every other filter or chain was seen, or can be expected, to be read differently.
    const filter = once(s, 'Filter');
    const flate = isName(filter, 'FlateDecode') || (Array.isArray(filter) && filter.length === 1 && isName(filter[0], 'FlateDecode'));
    if (filter !== undefined && !flate) incomplete('filter');
    // Decode parameters: readers apply them differently (partial rows, a shape that is not /Filter's, indirect
    // or non-integer values, /DP), and an embedded file never needs them. Only null, or an array of nulls.
    for (const key of ['DecodeParms', 'DP']) {
      const parms = once(s, key);
      if (parms !== undefined && parms !== null && !(Array.isArray(parms) && parms.every((x) => x === null))) incomplete('decode-parms');
    }
    // Decoded and checked once per stream, however many file specifications or /EF entries give it: the work
    // is then bounded by maxInflateBytes for compressed data and by the size of the input for the rest.
    const measured = yield* measure(def, s, extent ? data.subarray(0, length as number) : data, flate, mediaType);
    if (measured.flateDiffers) incomplete('flate');
    if (measured.size === null) incomplete('not-decoded');
    else if (measured.size > PYPDF_FILE) incomplete('pypdf-size');
    else total += measured.size;
    if (total > PYPDF_FILES) incomplete('pypdf-size');
    return { ...measured, mediaType };
  };
  /** The /EF dictionaries read: whether each has keys other than /F and /UF. */
  const efRead = new Map<PdfDict, boolean>();
  // The text the report carries (names, media types, relationships, XML root names): a string used by many
  // file specifications is repeated in each entry, so all of it together is bounded by the size of the file.
  let room = Math.max(reader.bytes.length, MIN_REPORT_TEXT);
  for (const spec of specs) {
    yield;
    const d = spec.dict;
    if (!used.has(spec.holder.num)) used.set(spec.holder.num, new Set([spec.holder.gen]));
    if (SPEC_OTHER.some((k) => has(d, k))) incomplete('spec-other-keys');
    // MuPDF shows neither the name nor the data of a file specification of more than 101 entries.
    if (d.entries.length > MAX_SPEC_ENTRIES) incomplete('spec-size');
    // A stream is no file specification for pdf.js and qpdf.
    if (d.stream) incomplete('spec-stream');
    const type = once(d, 'Type');
    // /Type /Filespec: qpdf warns about a file specification without it when it shows the file.
    const t = type === undefined ? undefined : follow(type, spec.holder).value;
    if (!(t instanceof PdfName) || t.name !== 'Filespec') incomplete('spec-type');
    // /Desc, if any, a string: pdf.js reads it as it lists the files (and parses a stream it leads to).
    const desc = once(d, 'Desc');
    if (desc !== undefined && !(follow(desc, spec.holder).value instanceof PdfString)) incomplete('spec-desc');
    const read = (key: string): string | null => {
      const raw = once(d, key);
      if (raw === undefined) return null;
      const found = follow(raw, spec.holder);
      const name = text(found);
      if (name === null) {
        // A null name: readers test the key and show an empty name, or take the other one.
        incomplete(found.value === null ? 'empty-name' : 'name-not-string');
        return null;
      }
      // A name too long to be a file name is not read.
      if (name.long) {
        incomplete('name-encoding');
        return null;
      }
      if (!name.plain || name.irregular) incomplete('name-encoding');
      // An empty name, or a byte order mark alone, is no name: readers show nothing, or the stream's number, or
      // the other name.
      if (name.text === '') incomplete('empty-name');
      return name.text === '' ? null : name.text;
    };
    const uf = read('UF');
    const f = read('F');
    if (uf !== null && f !== null && uf !== f) incomplete('f-uf-names');
    const name = uf ?? f;
    if (name === null) incomplete('no-name');
    let relationship: string | null = null;
    const rel = once(d, 'AFRelationship');
    if (rel !== undefined) {
      const r = follow(rel, spec.holder).value;
      if (r instanceof PdfName) relationship = r.name;
      else if (r !== null) incomplete('rel-not-name');
    }
    const keys = listed.get(d);
    if (keys && (keys.length > 1 || keys[0] !== name)) incomplete('tree-key');
    const timesAssociated = associated.get(d) ?? 0;

    const ef = follow(once(d, 'EF'), spec.holder);
    if (!(ef.value instanceof PdfDict)) {
      incomplete('ef-not-dict');
      continue;
    }
    let otherKeys = efRead.get(ef.value);
    if (otherKeys === undefined) {
      otherKeys = ef.value.entries.some(([k]) => k !== 'F' && k !== 'UF');
      efRead.set(ef.value, otherKeys);
    }
    if (otherKeys) incomplete('ef-other-keys');
    // MuPDF takes /EF /UF only along with the specification's /UF name: without that name it shows no data.
    if (has(ef.value, 'UF') && !has(d, 'UF')) incomplete('ef-uf');
    const nums: number[] = [];
    for (const key of ['UF', 'F']) {
      const v = once(ef.value, key);
      if (v === undefined) continue;
      // A null entry: readers that test the key take no stream.
      if (v === null) {
        incomplete('ef-null');
        continue;
      }
      // A direct value is no stream; detection counts it as a file of its own, so 'counted' refuses it.
      if (!(v instanceof PdfRef)) continue;
      const target = follow(v, ef.holder);
      // Not a stream: detection counts the object referred to, so 'counted' refuses it.
      if (!(target.value instanceof PdfDict) || !target.value.stream || !target.holder) continue;
      // (A chain of references to the stream needs an object whose value is a reference: 'syntax'.)
      if (nums.includes(target.holder.num)) continue;
      // /F and /UF leading to different streams: a reader shows one of them (pdf.js /UF), another the other.
      if (nums.length > 0) incomplete('f-uf-streams');
      nums.push(target.holder.num);
      const def = target.holder;
      owners.set(def.num, (owners.get(def.num) ?? 0) + 1);
      let stream = described.get(def);
      if (!stream) {
        stream = yield* describe(def, target.value);
        described.set(def, stream);
      }
      const { size, xml, mediaType } = stream;
      const file: EmbeddedFile = { name, mediaType, relationship, size, inNameTree: keys !== undefined, inAssociatedFiles: timesAssociated > 0, xml };
      room -= (name?.length ?? 0) + (mediaType?.length ?? 0) + (relationship?.length ?? 0) + (xml?.root ? xml.root.name.length + (xml.root.namespace?.length ?? 0) : 0);
      if (room < 0) {
        incomplete('report-text');
        file.name = file.mediaType = file.relationship = file.xml = null;
      }
      entries.push({ spec, num: def.num, file });
    }
  }
  return { entries, owners };
}

/**
 * Whether object `num`, read with more than one definition (`defs`, further readings left out), still has one
 * reading for the description: it is the catalog, and an incremental update rewrote it only to attach files, the
 * way some invoice toolkits save a file and then add its invoice. Every point must hold:
 * - it is the catalog the newest trailer's /Root names, with at most MAX_CATALOG_DEFINITIONS definitions;
 * - the definition in force is the one the cross-reference chain lists, and the last one in the file (a reader
 *   that rebuilds the file by scanning takes the last one);
 * - every older definition is a dictionary, not a stream, not in an object stream, not hidden, under the
 *   generation of the one in force, and listed as in use at its very offset by an earlier section of the chain,
 *   in a file whose every cross-reference section is a table and whose trailers have no /XRefStm;
 * - no older definition has /Names or /AF at all (a reader that falls back to it finds no file);
 * - apart from /Names, /AF and /Metadata, every older definition has the keys of the one in force, each once,
 *   with equal values (the same pages): numbers, booleans, null, names and words alike, strings by their bytes,
 *   references by number and generation, arrays item by item, dictionaries entry by entry in order (none with a
 *   stream), nested no deeper than maxDepth. The values compared, all older definitions together, are counted
 *   with those still waiting to be compared: past MAX_CATALOG_NODES, no. So are the bytes the strings compared
 *   are written in, before any is decoded: past MAX_CATALOG_STRING_BYTES, no.
 * A reader that reads an older definition then shows fewer files than the report, never others.
 */
function* olderCatalogsAllowed(w: Walk, num: number, defs: Definition[]): Generator<void, boolean, void> {
  const { reader, maxDepth, tick } = w;
  const root = reader.newestTrailer?.get('Root');
  if (!(root instanceof PdfRef) || root.num !== num) return false;
  // The count first, before any comparison.
  if (defs.length < 2 || defs.length > MAX_CATALOG_DEFINITIONS) return false;
  const current = reader.inForce(num);
  if (!current || !defs.includes(current) || !reader.listedInForce(num)) return false;
  if (!(current.value instanceof PdfDict) || current.value.stream) return false;
  for (const d of defs) {
    if (d === current) continue;
    if (d.order >= current.order) return false;
    if (!(d.value instanceof PdfDict) || d.value.stream || d.container || d.hidden || d.gen !== current.gen) return false;
    if (!reader.listedByEarlierSection(d)) return false;
  }
  // The keys of the definition in force, each once (but for the three an update may change).
  const keys = new Map<string, PdfValue>();
  for (const [k, v] of current.value.entries) {
    if (tick()) yield;
    if (CATALOG_UPDATE_KEYS.includes(k)) continue;
    if (keys.has(k)) return false;
    keys.set(k, v);
  }
  let nodes = 0;
  let strings = 0;
  const stack: { a: PdfValue; b: PdfValue; depth: number }[] = [];
  for (const d of defs) {
    if (d === current) continue;
    const older = d.value as PdfDict;
    const seen = new Set<string>();
    for (const [k, v] of older.entries) {
      if (tick()) yield;
      if (k === 'Names' || k === 'AF') return false;
      if (k === 'Metadata') continue;
      const b = keys.get(k);
      if (b === undefined || seen.has(k)) return false;
      seen.add(k);
      stack.push({ a: v, b, depth: 1 });
      if (nodes + stack.length > MAX_CATALOG_NODES) return false;
    }
    if (seen.size !== keys.size) return false;
    // Every pair taken from the stack is one value compared; what is on the stack is still to be counted.
    while (stack.length > 0) {
      if (tick()) yield;
      const { a, b, depth } = stack.pop()!;
      nodes += 1;
      if (a === null || typeof a === 'boolean' || typeof a === 'number') {
        if (a !== b) return false;
      } else if (a instanceof PdfName) {
        if (!(b instanceof PdfName) || a.name !== b.name) return false;
      } else if (a instanceof PdfKeyword) {
        if (!(b instanceof PdfKeyword) || a.word !== b.word) return false;
      } else if (a instanceof PdfRef) {
        if (!(b instanceof PdfRef) || a.num !== b.num || a.gen !== b.gen) return false;
      } else if (a instanceof PdfString) {
        if (!(b instanceof PdfString)) return false;
        // What both are written in bounds the decoding: counted before a byte is decoded.
        strings += a.written + b.written;
        if (strings > MAX_CATALOG_STRING_BYTES) return false;
        if (compareBytes(stringBytes(reader, a, d), stringBytes(reader, b, current)) !== 0) return false;
      } else if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length || depth >= maxDepth) return false;
        if (nodes + stack.length + a.length > MAX_CATALOG_NODES) return false;
        for (let i = 0; i < a.length; i += 1) stack.push({ a: a[i], b: b[i], depth: depth + 1 });
      } else {
        if (!(b instanceof PdfDict) || a.stream || b.stream || a.entries.length !== b.entries.length || depth >= maxDepth) return false;
        if (nodes + stack.length + a.entries.length > MAX_CATALOG_NODES) return false;
        for (let i = 0; i < a.entries.length; i += 1) {
          if (a.entries[i][0] !== b.entries[i][0]) return false;
          stack.push({ a: a.entries[i][1], b: b.entries[i][1], depth: depth + 1 });
        }
      }
    }
  }
  return true;
}

/**
 * What the readers list against what is described: annotations, listings, streams, the files counted, and one
 * reading of every object read.
 */
function* checkAgreement(
  w: Walk,
  r: { entries: Entry[]; owners: Map<number, number>; listed: Map<PdfDict, string[]>; associated: Map<PdfDict, number>; specSeen: Set<PdfDict>; attached: Found[]; counted: ReadonlySet<string> },
): Generator<void, void, void> {
  const { reader, incomplete, tick, used, follow, has } = w;
  const { entries, owners, listed, associated, specSeen, attached, counted } = r;
  // ---- every file a file attachment annotation shows is a file the name tree lists ----
  // Readers find these annotations on the pages they load (pdf.js shows the file, with no data when its /EF
  // holds no stream); so whichever pages a reader loads, it shows no file the list lacks.
  for (const fs of attached) {
    const spec = follow(fs.value, fs.holder).value;
    if (!(spec instanceof PdfDict) || !listed.has(spec)) incomplete('annotation-file');
  }

  // ---- every listing leads to a file specification described above ----
  // Every reader lists each entry of the name tree, also one without data: each must lead to a file described.
  const describedSpecs = new Set(entries.map((e) => e.spec.dict));
  for (const spec of listed.keys()) if (!describedSpecs.has(spec)) incomplete('tree-not-described');
  for (const spec of associated.keys()) if (!specSeen.has(spec)) incomplete('af-not-described');

  // ---- each stream claimed by one file specification; the files described are the files counted ----
  for (const n of owners.values()) if (n > 1) incomplete('two-specs');
  const described = new Set(entries.map((e) => `n${e.num}`));
  // (Each stream described is reached through an /EF that detection counts, so the files described are a part of
  // the files counted: they are the same when every file counted is described.)
  if ([...counted].some((k) => !described.has(k))) incomplete('counted');

  // ---- every object read has one reading ----
  // (Every definition is below the newest /Size, and every further reading of a definition is either syntax
  // readers read otherwise or data that differs by the end of line before `endstream` at most: the one form
  // above covers both.)
  for (const [num, gens] of used) {
    if (tick()) yield;
    const defs = reader.definitionsOf(num);
    const primary = defs.filter((x) => !x.alternateOf);
    // A reader that follows the cross-reference chain must find this very definition, under one generation:
    // the one every reference, the object's header and its entry give. (A definition the chain does not list
    // has no entry generation, or another definition is listed: 'generation' or 'one-definition'.)
    const gen = [...gens][0];
    // (References under two generations: one is not the generation of the definition in force,
    // 'reference-generation'.)
    if (reader.inForce(num)?.gen !== gen || reader.entryGeneration(num) !== gen) incomplete('generation');
    // More than one: only a catalog that an update rewrote to attach a file (see olderCatalogsAllowed), read as
    // the definition in force. (Every older definition is checked for the canonical form with every other
    // definition in the file, above.)
    if (primary.length !== 1 && !(yield* olderCatalogsAllowed(w, num, primary))) {
      incomplete('one-definition');
      continue;
    }
    const def = primary.length === 1 ? primary[0] : reader.inForce(num)!;
    // (An undecodable definition is counted as unresolved: 'unresolved'.)
    // Written in the canonical form, within the windows and limits of every reader's tokenizer.
    if (!canonicalDefinition(reader, def)) incomplete('form');
    // The object stream that holds it: its data said to be in another file is not read by pdf.js.
    const container = def.container?.value;
    // (A /Length that does not fit the data, or is not written in digits, is refused for every stream above.)
    if (container instanceof PdfDict && EXTERNAL_DATA.some((k) => has(container, k))) incomplete('object-stream');
  }
}

/**
 * Describes the embedded files. Runs after the inspection is made: it reads `reader.repaired` as the
 * inspection reports it. `counted` holds the keys of the files detection counted (see countActive),
 * `unresolved` its unresolved count. Decoding counts against `maxStreamBytes` and `maxInflateBytes`; a file
 * that cannot be decoded within them, or is damaged, has the size null, and no further file is decoded.
 */
export function* describeEmbeddedFiles(reader: Reader, catalog: PdfDict, counted: ReadonlySet<string>, unresolved: number, values: Values): Generator<void, EmbeddedFiles, void> {
  const { work } = reader;
  const maxDepth = work.limits.maxDepth;
  let complete = true;
  const incomplete = (_rule: string): void => {
    complete = false;
  };
  let nodes = 0;
  const tick = (): boolean => {
    nodes += 1;
    if ((nodes & 1023) === 0) work.checkpoint();
    return nodes % STEP === 0;
  };

  /** Object numbers read, with the generation each was referred to by: each must have one reading only. */
  const used = new Map<number, Set<number>>();
  const follow = (v: PdfValue | undefined, holder: Definition | undefined): Found => {
    let value: PdfValue = v ?? null;
    let h = holder;
    for (let hops = 0; value instanceof PdfRef; hops += 1) {
      let gens = used.get(value.num);
      if (!gens) used.set(value.num, (gens = new Set()));
      gens.add(value.gen);
      const d = hops < maxDepth ? reader.inForce(value.num) : undefined;
      // Defined nowhere, marked free, a loop or too long a chain: null here, maybe something elsewhere. (The
      // object is also a used one without one listed definition: 'one-definition' or 'generation' refuses it.)
      if (!d) {
        return { value: null, holder: undefined };
      }
      h = d;
      value = d.value;
    }
    return { value, holder: h };
  };
  // A dictionary or a string may be used many times by reference: each is read once, so that the work stays in
  // proportion to the file however often a large value is used.
  const indexes = new Map<PdfDict, Map<string, PdfValue>>();
  const indexOf = (d: PdfDict): Map<string, PdfValue> => {
    let index = indexes.get(d);
    if (!index) {
      index = new Map();
      for (const [k, v] of d.entries) index.set(k, v);
      indexes.set(d, index);
    }
    return index;
  };
  /** The value of `key`, which must not be repeated (readers keep the first or the last). */
  // (A key written twice in any dictionary of the file is syntax readers read otherwise: 'syntax'.)
  const once = (d: PdfDict, key: string): PdfValue | undefined => indexOf(d).get(key);
  const has = (d: PdfDict, key: string): boolean => indexOf(d).has(key);
  const texts = new Map<PdfString, Text>();
  const text = (f: Found): Text | null => {
    if (!(f.value instanceof PdfString)) return null;
    let t = texts.get(f.value);
    if (!t || t.holder !== f.holder) {
      const s = f.value;
      const holder = f.holder;
      t = new StringText(holder, () => stringBytes(reader, s, holder), s.written > MAX_TEXT, s.written <= MAX_TEXT && s.irregular());
      texts.set(f.value, t);
    }
    return t;
  };
  const orders = new Map<Key, Map<Key, number>>();
  const cmp = (a: Key, b: Key): number => {
    let known = orders.get(a);
    if (!known) orders.set(a, (known = new Map()));
    let order = known.get(b);
    if (order === undefined) {
      order = Math.max(compareBytes(a.bytes, b.bytes), Buffer.compare(a.text, b.text));
      known.set(b, order);
    }
    return order;
  };
  const w: Walk = { reader, work, maxDepth, incomplete, tick, used, follow, once, has, text, cmp };

  yield* checkContainer(w, unresolved);
  const catalogHolder = yield* checkCatalog(w, catalog);
  const listed = yield* readNameTree(w, catalog, catalogHolder);
  const associated = yield* readAssociated(w, catalog, catalogHolder);
  const { specs, specSeen, attached } = yield* scanDefinitions(w, values);
  const { entries, owners } = yield* describeSpecs(w, specs, listed, associated);
  yield* checkAgreement(w, { entries, owners, listed, associated, specSeen, attached, counted });
  // A lookup made here that found no definition where the chain points: the file needs repair.
  if (reader.repairNoted()) incomplete('repaired');

  entries.sort((a, b) => a.num - b.num);
  return { files: entries.map((e) => e.file), complete };
}
