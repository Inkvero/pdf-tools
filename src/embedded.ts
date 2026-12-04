// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The embedded files of the document in force: for each embedded file stream a file specification's /EF
// gives, its name, media type, relationship, decoded size, and whether the name tree and the catalog's /AF
// list it.
//
// Detection (active.ts) considers every candidate definition of every object, because readers disagree about
// which one an object number means. A description can follow only one reading: this one follows the document
// in force, and says whether it is `complete`, that is whether every other reader is bound to see the same.
// It is not when the file is outside the plain-file profile, when anything in the file, read or not, is written
// outside the one form every reader reads alike (syntax, white space, headers, streams, cross-reference
// sections, trailers, the ending), when the files described are not exactly the files counted, when anything
// counted is unresolved, or when any object read on the way has more than one reading, a key read is repeated,
// a name could be read two ways, a stream is claimed by two file specifications, or a stream cannot be decoded.
// Every such rule is conservative: when in doubt the report is not complete.

import { PdfToolsError } from './errors.ts';
import { inflateWhole } from './filters.ts';
import { plainIntegers, type Definition, type Reader } from './reader.ts';
import { plainText, printableAscii, stringBytes, textOf } from './text.ts';
import type { EmbeddedFile, EmbeddedFiles } from './types.ts';
import { isName, PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import { checkXml } from './xml.ts';

/** Nodes visited between two yields. */
const STEP = 256;

/** Keys of a file specification that name the file for one platform, or relate it to other files or systems. */
const SPEC_OTHER = ['DOS', 'Mac', 'Unix', 'RF', 'FS'];
/** Keys of a stream dictionary that put its data in another file. */
const EXTERNAL_DATA = ['F', 'FFilter', 'FDecodeParms'];

/** Whether a media type is XML: `text/xml`, `application/xml`, or a type with the `+xml` suffix. */
const isXmlType = (type: string | null): boolean => {
  if (type === null) return false;
  const t = type.split(';')[0].trim().toLowerCase();
  return t === 'text/xml' || t === 'application/xml' || /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*\+xml$/.test(t);
};

/**
 * Whether the bytes at `at` are `num gen obj` at the start of a line: the numbers in digits, one space between
 * the three, and white space or a delimiter after `obj`.
 */
function plainHeader(b: Uint8Array, at: number, num: number, gen: number): boolean {
  if (at > 0 && b[at - 1] !== 0x0a && b[at - 1] !== 0x0d) return false;
  const digits = (from: number): { value: number; end: number } | null => {
    let i = from;
    let value = 0;
    while (i < b.length && i - from < 20 && b[i] >= 0x30 && b[i] <= 0x39) value = value * 10 + b[i++] - 0x30;
    return i === from ? null : { value, end: i };
  };
  const n = digits(at);
  if (!n || n.value !== num || b[n.end] !== 0x20) return false;
  const g = digits(n.end + 1);
  if (!g || g.value !== gen || b[g.end] !== 0x20 || b[g.end + 1] !== 0x6f || b[g.end + 2] !== 0x62 || b[g.end + 3] !== 0x6a) return false;
  const c = b[g.end + 4];
  return c === undefined || c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20 || c === 0x3c || c === 0x5b || c === 0x2f || c === 0x28 || c === 0x25;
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

/** Whether `data` past `n` is at most one end of line (the end of line before `endstream`). */
const eolAfter = (data: Uint8Array, n: number): boolean => {
  const tail = data.subarray(n);
  return tail.length === 0 || (tail.length === 1 && (tail[0] === 0x0a || tail[0] === 0x0d)) || (tail.length === 2 && tail[0] === 0x0d && tail[1] === 0x0a);
};

/** A date as the format writes it: D:YYYY, then optionally MM, DD, HH, mm, SS, and Z or an offset HH'mm. */
const PDF_DATE = /^D:\d{4}(?:\d{2}(?:\d{2}(?:\d{2}(?:\d{2}(?:\d{2}(?:Z|[+-]\d{2}(?:'\d{2}'?)?)?)?)?)?)?)?$/;

/** Annotation types readers know (ISO 32000-2, 12.5.6), for which they make an appearance or show the annotation. */
const ANNOTATION_TYPES = new Set(['Text', 'Link', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Caret', 'Stamp', 'Ink', 'Popup', 'FileAttachment', 'Sound', 'Movie', 'Screen', 'Widget', 'PrinterMark', 'TrapNet', 'Watermark', '3D', 'Redact', 'Projection', 'RichMedia']);

/**
 * Whether every reader loads the page tree: dictionaries only, each node once, /Pages nodes with a /Kids array and
 * a /Count that is the number of pages below, /Page leaves (at least one) with a /MediaBox of four numbers that
 * encloses an area and /Resources as a dictionary (both may be inherited), and annotations that are dictionaries
 * of a known /Subtype. Values are followed without being counted as read: the tree is checked, not described.
 */
function* pageTreeLoads(reader: Reader, root: PdfDict, work: Reader['work'], tick: () => boolean, attached: PdfDict[]): Generator<void, boolean, void> {
  const value = (v: PdfValue | undefined): PdfValue => peek(reader, v);
  const isNumber = (x: PdfValue): x is number => typeof x === 'number';
  const box = (x: PdfValue): boolean => Array.isArray(x) && x.length === 4 && x.every((y) => isNumber(value(y))) && value(x[0]) !== value(x[2]) && value(x[1]) !== value(x[3]);
  const seen = new Set<PdfDict>();
  type Node = { node: PdfDict; media: boolean; resources: boolean; depth: number };
  // Each /Pages node is checked when its kids are done: its /Count against the pages counted below it.
  let pages = 0;
  const stack: (Node | { done: PdfDict; before: number })[] = [{ node: root, media: false, resources: false, depth: 0 }];
  while (stack.length > 0) {
    if (tick()) yield;
    const item = stack.pop()!;
    if ('done' in item) {
      const count = value(item.done.get('Count'));
      if (!isNumber(count) || count !== pages - item.before) return false;
      continue;
    }
    const { node, depth } = item;
    if (node.stream || seen.has(node) || depth > work.limits.maxDepth || node.all('Type').length !== 1) return false;
    seen.add(node);
    const mediaBox = node.get('MediaBox');
    if (mediaBox !== undefined && !box(value(mediaBox))) return false;
    const resources = node.get('Resources');
    if (resources !== undefined && !(value(resources) instanceof PdfDict)) return false;
    const media = item.media || mediaBox !== undefined;
    const res = item.resources || resources !== undefined;
    const type = value(node.get('Type'));
    if (isName(type, 'Pages')) {
      const kids = value(node.get('Kids'));
      if (!Array.isArray(kids)) return false;
      stack.push({ done: node, before: pages });
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        if (!(kids[i] instanceof PdfRef)) return false;
        const kid = value(kids[i]);
        if (!(kid instanceof PdfDict)) return false;
        // Each kid names this node as its /Parent: MuPDF fixes any other.
        if (value(kid.get('Parent')) !== node) return false;
        stack.push({ node: kid, media, resources: res, depth: depth + 1 });
      }
    } else if (isName(type, 'Page')) {
      // A page with /Kids: qpdf takes it for a page tree node.
      if (!media || !res || node.has('Kids')) return false;
      // /Contents, if any: a stream or an array of streams (qpdf warns otherwise; the content is not read).
      const contents = node.get('Contents');
      if (contents !== undefined) {
        const c = value(contents);
        const isStream = (x: PdfValue): boolean => x instanceof PdfDict && x.stream !== undefined;
        if (!(isStream(c) || (Array.isArray(c) && c.every((x) => x instanceof PdfRef && isStream(value(x)))))) return false;
      }
      pages += 1;
      const annots = node.get('Annots');
      if (annots !== undefined) {
        const list = value(annots);
        if (!Array.isArray(list)) return false;
        for (const a of list) {
          const annot = value(a);
          if (!(annot instanceof PdfDict)) return false;
          const subtype = value(annot.get('Subtype'));
          if (!(subtype instanceof PdfName) || !ANNOTATION_TYPES.has(subtype.name)) return false;
          // An action without the name of its type in /S, or whose /Type is not /Action: pdf.js warns.
          const action = value(annot.get('A'));
          if (annot.has('A') && (!(action instanceof PdfDict) || !(value(action.get('S')) instanceof PdfName) || (action.has('Type') && !isName(value(action.get('Type')), 'Action')))) return false;
          // A file attachment shows a file: its /FS must be a file specification with /EF (described here).
          if (subtype.name === 'FileAttachment') {
            const fs = value(annot.get('FS'));
            if (!(fs instanceof PdfDict) || !(value(fs.get('EF')) instanceof PdfDict)) return false;
            attached.push(fs);
          }
        }
      }
    } else {
      return false;
    }
  }
  return pages > 0;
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

/** Whether the outline, if any, has items that are dictionaries (not streams), each reached once along /First and /Next. */
function* outlineLoops(reader: Reader, catalog: PdfDict, tick: () => boolean): Generator<void, boolean, void> {
  if (!catalog.has('Outlines')) return true;
  const root = peek(reader, catalog.get('Outlines'));
  if (!(root instanceof PdfDict)) return false;
  const seen = new Set<PdfDict>([root]);
  const stack: (PdfValue | undefined)[] = [root.get('First')];
  while (stack.length > 0) {
    if (tick()) yield;
    const v = stack.pop();
    if (v === undefined) continue;
    const item = peek(reader, v);
    if (!(item instanceof PdfDict) || item.stream || seen.has(item)) return false;
    seen.add(item);
    stack.push(item.get('Next'), item.get('First'));
  }
  return true;
}

/** Whether every node of every name tree under the catalog's /Names has a non-empty /Names or /Kids array. */
function* nameTreesFilled(reader: Reader, names: PdfDict, tick: () => boolean): Generator<void, boolean, void> {
  const seen = new Set<PdfDict>();
  for (const [key, root] of names.entries) {
    // (A /Type /Names entry is no tree.)
    if (key === 'Type') continue;
    const stack: PdfValue[] = [root];
    while (stack.length > 0) {
      if (tick()) yield;
      const node = peek(reader, stack.pop());
      if (!(node instanceof PdfDict)) return false;
      if (seen.has(node)) continue;
      seen.add(node);
      const kids = peek(reader, node.get('Kids'));
      const items = peek(reader, node.get('Names'));
      const filled = (Array.isArray(kids) && kids.length > 0) || (Array.isArray(items) && items.length > 0);
      if (!filled) return false;
      if (Array.isArray(kids)) for (const k of kids) stack.push(k);
    }
  }
  return true;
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

/**
 * Describes the embedded files. Runs after the inspection is made: it reads `reader.repaired` as the
 * inspection reports it. `counted` holds the keys of the files detection counted (see countActive),
 * `unresolved` its unresolved count. Decoding counts against `maxStreamBytes` and `maxInflateBytes`; a file
 * that cannot be decoded within them, or is damaged, has the size null, and no further file is decoded.
 */
export function* describeEmbeddedFiles(reader: Reader, catalog: PdfDict, counted: ReadonlySet<string>, unresolved: number): Generator<void, EmbeddedFiles, void> {
  const { work } = reader;
  const maxDepth = work.limits.maxDepth;
  let complete = true;
  /** One rule of completeness is broken; each rule has a name, so that each can be tested on its own. */
  const incomplete = (_rule: string): void => {
    complete = false;
  };
  // ---- the profile: a file that is not encrypted, starts with %PDF- at byte 0 (offsets from there) ----
  // Encryption and bytes before the header are where readers were seen to differ most (padding of partial
  // cipher blocks, offsets counted from the file or from the header): such a file is never complete.
  if (reader.security || reader.trailer.Encrypt !== undefined || reader.trailerDicts().some((t) => t.has('Encrypt'))) incomplete('encrypted');
  // The header line in its one form: `%PDF-` and a version of one digit, a point and one digit, then an end of line.
  // The versions every reader knows: 1.0 to 1.7 and 2.0 (MuPDF and pdf.js warn about others).
  if (reader.headerOffset !== 0 || !/^%PDF-(?:1\.[0-7]|2\.0)(?:\r\n|\n|\r)/.test(Buffer.from(reader.bytes.subarray(0, 16)).toString('latin1'))) incomplete('header-offset');
  // The file ends where every reader looks for its last startxref: nothing after %%EOF but one end of line.
  if (!plainEnding(reader.bytes, reader.chainStart())) incomplete('ending');
  if (unresolved !== 0) incomplete('unresolved');
  // A file that had to be repaired is read from what a rebuilding reader finds, which another reader may not.
  if (reader.repaired) incomplete('repaired');
  // An object whose header and entry give different generations is missing for qpdf and pdf.js.
  if (reader.entryGenerationsDiffer()) incomplete('entry-generation');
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
  /** The value of `key`, which must not be repeated (readers keep the first or the last). */
  const once = (d: PdfDict, key: string): PdfValue | undefined => {
    const all = d.all(key);
    // (A key written twice in any dictionary of the file is syntax readers read otherwise: 'syntax'.)
    return all.at(-1);
  };
  /** The bytes of a string found, decrypted; null for anything else. */
  const keyBytes = (f: Found): Uint8Array | null => (f.value instanceof PdfString ? stringBytes(reader, f.value, f.holder) : null);

  /**
   * Whether the /Length of stream definition `d` is written as a whole number in digits, directly or in the
   * object a reference leads to: qpdf ignores another (13.0, +13) and looks for `endstream`.
   */
  const integerLength = (d: Definition): boolean => {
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
    // The dictionary's text, from the header to the stream data: every /Length in it followed by digits only.
    return dict.has('Length') && plainIntegers(dict, reader.bytes.subarray(d.offset, dict.stream.start), ['Length']);
  };

  /** Whether a structural stream has one /Length, a number (or a reference to one) that is the length of its data. */
  const lengthFits = (d: PdfDict): boolean => {
    const all = d.all('Length');
    const v = all.length === 1 ? reader.resolve(all[0]) : undefined;
    return typeof v === 'number' && d.stream !== undefined && eolAfter(d.stream.data, v) && v <= d.stream.data.length;
  };

  // ---- the catalog: the one the trailer names, named the same by every trailer ----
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
  // A catalog whose /Pages is not a page tree node: pdf.js and qpdf refuse the file.
  const pages = follow(once(catalog, 'Pages'), catalogHolder).value;
  if (!(pages instanceof PdfDict) || pages.stream || !isName(follow(once(pages, 'Type'), undefined).value, 'Pages')) incomplete('page-tree');
  // The page tree as readers load it: qpdf checks every page, MuPDF and pdf.js load the first one.
  /** The file specifications of file attachment annotations: each a file the description lists (checked below). */
  const attached: PdfDict[] = [];
  if (pages instanceof PdfDict && !(yield* pageTreeLoads(reader, pages, work, tick, attached))) incomplete('page-tree');
  // The outline: its items, along /First and /Next, each met once (qpdf reports a loop).
  if (!(yield* outlineLoops(reader, catalog, tick))) incomplete('outlines');
  // A catalog without /Type /Catalog: pypdf looks for another object as the catalog.
  if (!isName(follow(once(catalog, 'Type'), catalogHolder).value, 'Catalog')) incomplete('catalog-type');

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
  // An object held by an object stream that an update redefined or freed: readers no longer find it.
  if (!reader.objectStreamsInForce()) incomplete('object-stream-in-force');
  // A linearization dictionary (the first object of the file) must describe the file: its length /L, and a hint
  // stream where /H puts it (qpdf checks the linearization data and warns otherwise; the hint tables themselves
  // are not looked into).
  let first: Definition | undefined;
  for (const d of reader.defs) if (!d.container && !d.hidden && !d.alternateOf && (!first || d.offset < first.offset)) first = d;
  if (first?.value instanceof PdfDict && first.value.has('Linearized')) {
    const l = first.value.get('L');
    const h = first.value.get('H');
    const hint = Array.isArray(h) && (h.length === 2 || h.length === 4) && typeof h[0] === 'number' ? reader.definitionAt(h[0]) : undefined;
    if (l !== reader.bytes.length || !(hint?.value instanceof PdfDict) || !hint.value.stream) incomplete('linearization');
  }
  // An offset of the chain that points near its section, not at it: pypdf and others look elsewhere.
  if (reader.chainOffsets) incomplete('xref-offset');
  for (const t of reader.trailerDicts()) {
    if (!t.stream) continue;
    if (EXTERNAL_DATA.some((k) => t.has(k)) || !lengthFits(t) || t.all('Type').length !== 1 || !isName(t.get('Type'), 'XRef')) incomplete('xref-stream');
  }
  // (Syntax readers read differently in a cross-reference stream dictionary, and its /Length written otherwise than
  // in digits, are refused with every other definition below.)

  // ---- the /EmbeddedFiles name tree: each listing, with its key ----
  // Readers list the tree in order (pdf.js keeps one entry per key), or search it by /Limits; so the keys
  // must be unique (also once decoded), in order, and within the /Limits of every node above them.
  const listed = new Map<PdfDict, string[]>();
  const names = follow(once(catalog, 'Names'), catalogHolder);
  if (names.value instanceof PdfDict && names.value.stream) incomplete('names-not-dict');
  // Every name tree under /Names: qpdf warns about a node with neither a non-empty /Names nor /Kids.
  if (names.value instanceof PdfDict && !names.value.stream && !(yield* nameTreesFilled(reader, names.value, tick))) incomplete('name-tree-empty');
  if (names.value instanceof PdfDict) {
    const tree = follow(once(names.value, 'EmbeddedFiles'), names.holder);
    if (tree.value !== null) {
      // Keys and limits are compared by their bytes (the format) and by their text (as qpdf compares them): a
      // key is a pair of both, and `a` comes before `b` only when it does in both orders.
      type Key = { bytes: Uint8Array; text: Buffer };
      const keyOf = (bytes: Uint8Array, text: string): Key => ({ bytes, text: Buffer.from(text, 'utf8') });
      const cmp = (a: Key, b: Key): number => Math.max(compareBytes(a.bytes, b.bytes), Buffer.compare(a.text, b.text));
      type Frame = { node: Found; depth: number } | { limits: [Key, Key]; from: number };
      const stack: Frame[] = [{ node: tree, depth: 0 }];
      const seen = new Set<PdfDict>();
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
        // entries, qpdf repairs the tree. Not a node, or too deep: not walked (an empty node, or unresolved).
        if (node.value instanceof PdfDict && seen.has(node.value)) {
          incomplete('tree-node');
          continue;
        }
        if (!(node.value instanceof PdfDict) || depth > maxDepth) continue;
        seen.add(node.value);
        // /Limits: two strings in order, required below the root; checked when the node's subtree is done.
        const limits = once(node.value, 'Limits');
        if (limits !== undefined) {
          const l = follow(limits, node.holder);
          // Each limit a string every reader decodes to the same text, as a key must be.
          const limit = (v: PdfValue): Key | null => {
            const found = follow(v, l.holder);
            const b = keyBytes(found);
            if (b === null) return null;
            const text = textOf(b);
            return plainText(b, text) && !(found.value instanceof PdfString && found.value.irregular()) ? keyOf(b, text) : null;
          };
          const lo = Array.isArray(l.value) && l.value.length === 2 ? limit(l.value[0]) : null;
          const hi = Array.isArray(l.value) && l.value.length === 2 ? limit(l.value[1]) : null;
          if (lo === null || hi === null || cmp(lo, hi) > 0) incomplete('tree-limits');
          else stack.push({ limits: [lo, hi], from: keys.length });
        } else if (depth > 0) {
          incomplete('tree-limits');
        }
        const kids = once(node.value, 'Kids');
        const items = once(node.value, 'Names');
        if (kids !== undefined && items !== undefined) incomplete('kids-and-names');
        if (kids !== undefined) {
          const list = follow(kids, node.holder);
          // (A /Kids that is no array leaves the node without kids: 'name-tree-empty' or 'kids-and-names'.)
          if (Array.isArray(list.value)) {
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
          for (let i = 0; i + 1 < list.value.length; i += 2) {
            if (tick()) yield;
            const keyFound = follow(list.value[i], list.holder);
            const bytes = keyBytes(keyFound);
            const spec = follow(list.value[i + 1], list.holder).value;
            // A key given by reference: pypdf takes the reference for a value and pairs the items otherwise.
            if (bytes === null || !(spec instanceof PdfDict) || !(list.value[i] instanceof PdfString)) {
              incomplete('tree-entry');
              continue;
            }
            const ascii = printableAscii(bytes);
            const key = ascii ?? textOf(bytes);
            // Covered by the key having to be the file name, whose text is checked the same way; kept so that
            // a key is never trusted on its own.
            if ((ascii === null && !plainText(bytes, key)) || (keyFound.value instanceof PdfString && keyFound.value.irregular())) incomplete('key-encoding');
            // In order by the bytes and by the text (qpdf compares keys as text).
            const k = keyOf(bytes, key);
            if (keys.length > 0 && compareBytes(keys[keys.length - 1].bytes, bytes) >= 0) incomplete('tree-order');
            if (keys.length > 0 && Buffer.compare(keys[keys.length - 1].text, k.text) >= 0) incomplete('tree-order');
            for (const hi of pendingHigh) if (cmp(hi, k) >= 0) incomplete('tree-limits');
            pendingHigh.length = 0;
            keys.push(k);
            const listings = listed.get(spec) ?? [];
            listings.push(key);
            listed.set(spec, listings);
          }
        }
      }
    }
  } else if (names.value !== null) {
    incomplete('names-not-dict');
  }

  // ---- the catalog's /AF ----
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

  const newestSizeValue = reader.trailer.Size;
  const newestSize = typeof newestSizeValue === 'number' ? newestSizeValue : -1;
  if (!reader.entriesWithin(Math.max(0, newestSize))) incomplete('size');
  // Every number is below /Size, and /Size is one more than the highest: so that highest number must be below
  // what qpdf accepts (a third of the file length: it ignores objects above that, and refuses headers at it) and
  // below what MuPDF accepts (8388607; it rebuilds the file otherwise).
  if (newestSize - 1 >= Math.min(Math.floor(reader.bytes.length / 3), 8388607)) incomplete('object-number');
  // An entry that points near its object (at white space or a comment before it): pypdf drops the object.
  if (!reader.entriesExact()) incomplete('xref-offset');
  // A cross-reference stream the entries in force do not list: qpdf warns.
  if (!reader.xrefStreamsListed()) incomplete('xref-stream');

  // ---- every definition in the file, read or not; every dictionary with /EF in the definitions in force ----
  const specs: Spec[] = [];
  const specSeen = new Set<PdfDict>();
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
    if (!integerLength(def)) incomplete('extent');
    // A header written as every reader reads it: the numbers, then `obj`, with only spaces, tabs and ends of
    // line between them (pdf.js takes a vertical tab or a form feed as part of a token).
    if (!def.container && !plainHeader(reader.bytes, def.offset, def.num, def.gen)) incomplete('header');
    const inForce = reader.inForce(def.num) === def;
    const stack: PdfValue[] = [def.value];
    while (stack.length > 0) {
      if (tick()) yield;
      const v = stack.pop()!;
      if (v instanceof PdfRef) {
        // A reference whose generation is not its object's is null for readers that compare them.
        if (inForce) {
          const target = reader.inForce(v.num);
          if (target && target.gen !== v.gen) incomplete('reference-generation');
        }
      } else if (Array.isArray(v)) {
        for (const x of v) if (x !== null && typeof x === 'object') stack.push(x);
      } else if (v instanceof PdfDict) {
        if (v.has('EF')) {
          if (!inForce || specSeen.has(v)) incomplete('ef-elsewhere');
          else {
            specSeen.add(v);
            specs.push({ dict: v, holder: def });
          }
        }
        for (const [, x] of v.entries) if (x !== null && typeof x === 'object') stack.push(x);
      }
    }
  }

  // ---- each file specification, and each stream its /EF gives ----
  const entries: Entry[] = [];
  const owners = new Map<number, number>();
  let decoding = true;
  interface Measured {
    size: number | null;
    xml: EmbeddedFile['xml'];
    /** Flate data that is not one whole zlib stream: readers extract different bytes from it. */
    flateDiffers: boolean;
  }
  const measuredStreams = new Map<Definition, Measured>();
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
      decoded ??= reader.streamData(def, s, read);
      result.size = decoded.length;
      if (isXmlType(mediaType)) result.xml = yield* checkXml(decoded, () => work.checkpoint());
    } catch (error) {
      const budget = error instanceof PdfToolsError && error.code === 'LIMIT_EXCEEDED' && (error.details.limit === 'maxStreamBytes' || error.details.limit === 'maxInflateBytes');
      if (!(error instanceof PdfToolsError) || (error.code !== 'DAMAGED' && !budget)) throw error;
      decoding = false;
    }
    return result;
  };
  for (const spec of specs) {
    yield;
    const d = spec.dict;
    if (!used.has(spec.holder.num)) used.set(spec.holder.num, new Set([spec.holder.gen]));
    if (SPEC_OTHER.some((k) => d.has(k))) incomplete('spec-other-keys');
    const type = once(d, 'Type');
    // /Type /Filespec: qpdf warns about a file specification without it when it shows the file.
    const t = type === undefined ? undefined : follow(type, spec.holder).value;
    if (!(t instanceof PdfName) || t.name !== 'Filespec') incomplete('spec-type');
    const read = (key: string): string | null => {
      const raw = once(d, key);
      if (raw === undefined) return null;
      const found = follow(raw, spec.holder);
      const bytes = keyBytes(found);
      if (bytes === null) {
        // A null name: readers test the key and show an empty name, or take the other one.
        incomplete(found.value === null ? 'empty-name' : 'name-not-string');
        return null;
      }
      if (!plainText(bytes) || (found.value instanceof PdfString && found.value.irregular())) incomplete('name-encoding');
      // An empty name, or a byte order mark alone, is no name: readers show nothing, or the stream's number, or
      // the other name.
      const text = textOf(bytes);
      if (text === '') incomplete('empty-name');
      return text === '' ? null : text;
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
    const nums: number[] = [];
    for (const [k] of ef.value.entries) if (k !== 'F' && k !== 'UF') incomplete('ef-other-keys');
    // MuPDF takes /EF /UF only along with the specification's /UF name: without that name it shows no data.
    if (ef.value.has('UF') && !d.has('UF')) incomplete('ef-uf');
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
      const s = target.value;
      const def = target.holder;
      owners.set(def.num, (owners.get(def.num) ?? 0) + 1);

      if (EXTERNAL_DATA.some((k) => s.has(k))) incomplete('external-data');
      if (s.has('DecodeParms') && s.has('DP')) incomplete('dp-and-decodeparms');
      const sType = once(s, 'Type');
      if (sType !== undefined) {
        const t = follow(sType, def).value;
        if (!(t instanceof PdfName) || t.name !== 'EmbeddedFile') incomplete('stream-type');
      }
      // /Params dates as the format writes them: MuPDF warns about any other, and shows no date.
      const params = follow(once(s, 'Params'), def).value;
      if (params instanceof PdfDict) {
        for (const key of ['CreationDate', 'ModDate']) {
          const date = params.get(key);
          if (date === undefined) continue;
          const found = follow(date, def);
          const bytes = keyBytes(found);
          if (bytes === null || !PDF_DATE.test(textOf(bytes))) incomplete('params-date');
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
      const extent = typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 && length <= data.length && eolAfter(data, length);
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
      let measured = measuredStreams.get(def);
      if (!measured) {
        measured = yield* measure(def, s, extent ? data.subarray(0, length as number) : data, flate, mediaType);
        measuredStreams.set(def, measured);
      }
      const { size, xml } = measured;
      if (measured.flateDiffers) incomplete('flate');
      if (size === null) incomplete('not-decoded');
      entries.push({
        spec,
        num: def.num,
        file: { name, mediaType, relationship, size, inNameTree: keys !== undefined, inAssociatedFiles: timesAssociated > 0, xml },
      });
    }
  }

  // ---- every file a file attachment annotation shows is a file described above ----
  // (pdf.js shows the file of such an annotation, with no data when its /EF holds no stream.)
  const describedSpecs = new Set(entries.map((e) => e.spec.dict));
  for (const fs of attached) if (!describedSpecs.has(fs)) incomplete('annotation-file');

  // ---- every listing leads to a file specification described above ----
  for (const spec of listed.keys()) if (!specSeen.has(spec)) incomplete('tree-not-described');
  for (const spec of associated.keys()) if (!specSeen.has(spec)) incomplete('af-not-described');

  // ---- each stream claimed by one file specification; the files described are the files counted ----
  for (const n of owners.values()) if (n > 1) incomplete('two-specs');
  const described = new Set(entries.map((e) => `n${e.num}`));
  if (described.size !== counted.size || [...counted].some((k) => !described.has(k))) incomplete('counted');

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
    if (gens.size !== 1 || reader.inForce(num)?.gen !== gen || reader.entryGeneration(num) !== gen) incomplete('generation');
    if (primary.length !== 1) {
      incomplete('one-definition');
      continue;
    }
    // (An undecodable definition is counted as unresolved: 'unresolved'.)
    // The object stream that holds it: its data said to be in another file is not read by pdf.js.
    const container = primary[0].container?.value;
    // (A /Length that does not fit the data, or is not written in digits, is refused for every stream above.)
    if (container instanceof PdfDict && EXTERNAL_DATA.some((k) => container.has(k))) incomplete('object-stream');
  }

  entries.sort((a, b) => a.num - b.num);
  return { files: entries.map((e) => e.file), complete };
}
