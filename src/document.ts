// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// One opened file: the steps from bytes to an Inspection, and what is read from the document in force
// (pages, version, metadata).

import { countActive } from './active.ts';
import { describeEmbeddedFiles, Values } from './embedded.ts';
import { intAt, isDigit } from './bytes.ts';
import { damaged, limitError, PdfToolsError } from './errors.ts';
import type { OptionsSnapshot } from './options.ts';
import { pdfaClaim } from './pdfa.ts';
import { Reader, type Definition } from './reader.ts';
import type { EmbeddedFiles, InfoField, Inspection, Metadata, PageSize } from './types.ts';
import { isName, PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import { pdfDocText, stringBytesSteps, textOf } from './text.ts';
import type { Work } from './work.ts';
import { eInvoiceClaim, XmpPacket } from './xmp.ts';

export interface Analysis {
  inspection: Inspection;
  metadata: Metadata;
  embeddedFiles: EmbeddedFiles;
  /** The XMP packet's own bytes, which the claims are read from (checked once for all of them); null without one. */
  packet: XmpPacket | null;
}

const INFO_FIELDS: InfoField[] = ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate', 'Trapped'];

/** The `%PDF-x.y` header within the first 1024 bytes: its offset and version. */
function findHeader(bytes: Uint8Array): { offset: number; version: string } {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1024 + 5));
  const offset = head.indexOf('%PDF-', 0, 'latin1');
  if (offset < 0 || offset > 1024) throw new PdfToolsError('NOT_PDF', 'the input is not a PDF file (no %PDF- header)');
  const major = intAt(bytes, offset + 5, 2);
  if (!major || bytes[major.end] !== 0x2e || !isDigit(bytes[major.end + 1])) {
    throw new PdfToolsError('NOT_PDF', 'the input is not a PDF file (no version in the header)');
  }
  return { offset, version: `${major.value}.${bytes[major.end + 1] - 0x30}` };
}

/** How far from the end `%%EOF` is looked for: it and the white space after it must lie within these last bytes. */
const END_WINDOW = 1024;

/**
 * Whether the file ends where a PDF ends: `%%EOF`, then only white space (0x00, 0x09, 0x0A, 0x0C, 0x0D, 0x20), all
 * within the last 1,024 bytes. Reads those bytes only, so the work does not grow with the file. A file that does
 * not is likely cut off: a hint, not a proof.
 */
export function endsAsPdf(bytes: Uint8Array): boolean {
  const start = Math.max(0, bytes.length - END_WINDOW);
  let end = bytes.length;
  while (end > start) {
    const b = bytes[end - 1];
    if (b !== 0x00 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d && b !== 0x20) break;
    end--;
  }
  return (
    end - start >= 5 &&
    bytes[end - 5] === 0x25 &&
    bytes[end - 4] === 0x25 &&
    bytes[end - 3] === 0x45 &&
    bytes[end - 2] === 0x4f &&
    bytes[end - 1] === 0x46
  );
}

const versionValue = (v: string): number => {
  const [a, b] = v.split('.').map(Number);
  return a * 10 + b;
};

// ---- pages ----

/** A node of the page tree as the walk reached it. */
export interface PageNode {
  node: PdfDict;
  /** The value that led to it, as written: the catalog's /Pages, or the entry of its parent's /Kids. */
  via: PdfValue | undefined;
  /** The node whose /Kids holds it; undefined for the root. */
  up: PageNode | undefined;
  box: number[] | undefined;
  rotate: number;
  /** The pages found below it so far (for a page: 0). */
  leaves: number;
}

/**
 * The size of every page, in the order of the page tree. With `pick`, also the page of that index (counted from
 * 0) as the walk reached it, or undefined when the tree has no such page; and whether the tree is `regular`:
 * whether every reader finds the same page under each index. Readers find a page by the /Count of the nodes they
 * pass, tell pages from nodes by /Type or by /Kids, and some refuse a kid written in the array or a node met
 * twice. So in a regular tree every node with kids is typed /Pages, has its /Kids as an array of references and a
 * /Count written in it that is the number of pages below it; every page is typed /Page and has no /Kids; and no
 * node is reached twice. (Without `pick` nothing of this is looked at.) With `leaves`, every page as the walk reached
 * it is added to it, in order. A step per node, and one after every 4,096 nodes left (below a long chain the walk
 * leaves every node of it after the page); with `kidSteps`, also a checkpoint and a step after every 4,096 kids
 * looked at (a node's /Kids can hold as many references as one object has values, each the start of a chain).
 */
export function* readPages(
  reader: Reader,
  catalog: PdfDict,
  pick?: number,
  leaves?: PageNode[],
  kidSteps = false,
): Generator<void, { sizes: PageSize[]; picked: PageNode | undefined; regular: boolean }, void> {
  const { work } = reader;
  const pages = catalog.get('Pages');
  const root = reader.resolve(pages);
  if (!(root instanceof PdfDict)) throw damaged('the page tree is missing');
  const sizes: PageSize[] = [];
  let picked: PageNode | undefined;
  type Frame = PageNode | { exit: PageNode };
  const stack: Frame[] = [{ node: root, via: pages, up: undefined, box: undefined, rotate: 0, leaves: 0 }];
  const open = new Set<PdfDict>();
  const strict = pick !== undefined;
  let regular = true;
  const met = strict ? new Set<PdfDict>() : undefined;
  let nodes = 0;
  let kidsLooked = 0;
  let left = 0;
  const boxOf = (v: PdfValue | undefined): number[] | undefined => {
    const a = reader.resolve(v);
    if (!Array.isArray(a) || a.length < 4) return undefined;
    const n = a.slice(0, 4).map((x) => reader.resolve(x));
    return n.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (n as number[]) : undefined;
  };
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if ('exit' in frame) {
      if ((++left & 4095) === 0) yield;
      const done = frame.exit;
      open.delete(done.node);
      if (strict) {
        const count = done.node.get('Count');
        if (typeof count !== 'number' || done.node.reals?.includes('Count') || count !== done.leaves) regular = false;
      }
      if (done.up) done.up.leaves += done.leaves;
      continue;
    }
    yield;
    nodes += 1;
    if (nodes > work.limits.maxObjects) throw limitError('maxObjects', work.limits.maxObjects, 'the page tree is too large');
    const { node } = frame;
    if (open.has(node)) throw damaged('page tree loop');
    if (met) {
      if (met.has(node)) regular = false;
      met.add(node);
    }
    const box = boxOf(node.get('MediaBox')) ?? frame.box;
    const r = reader.resolve(node.get('Rotate'));
    const rotate = typeof r === 'number' && Number.isFinite(r) ? r : frame.rotate;
    const kids = reader.resolve(node.get('Kids'));
    const type = reader.resolve(node.get('Type'));
    if (!isName(type, 'Page') && Array.isArray(kids)) {
      if (strict && !isName(type, 'Pages')) regular = false;
      open.add(node);
      stack.push({ exit: frame });
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        if (kidSteps && (++kidsLooked & 4095) === 0) {
          work.checkpoint();
          yield;
        }
        const kid = reader.resolve(kids[i]);
        if (strict && !(kids[i] instanceof PdfRef)) regular = false;
        if (kid instanceof PdfDict) stack.push({ node: kid, via: kids[i], up: frame, box, rotate, leaves: 0 });
        else reader.pagesRepaired = true;
      }
      continue;
    }
    if (strict && (!isName(type, 'Page') || node.has('Kids'))) regular = false;
    if (frame.up) frame.up.leaves += 1;
    if (sizes.length >= work.limits.maxPages) throw limitError('maxPages', work.limits.maxPages, 'too many pages');
    if (sizes.length === pick) picked = frame;
    if (leaves) leaves.push(frame);
    const [x1, y1, x2, y2] = box ?? [0, 0, 612, 792];
    const turn = rotate % 90 === 0 ? (((rotate % 360) + 360) % 360) as PageSize['rotate'] : 0;
    sizes.push({ w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), rotate: turn });
  }
  return { sizes, picked, regular };
}

// ---- metadata ----

/** The document information dictionary's fields; each string's bytes are decoded, decrypted and turned into text in steps. */
function* readInfo(reader: Reader): Generator<void, { fields: InfoField[]; custom: number; values: Metadata['info'] }, void> {
  const { value: info, definition } = reader.resolveWithDefinition(reader.trailer.Info);
  const out: { fields: InfoField[]; custom: number; values: Metadata['info'] } = { fields: [], custom: 0, values: {} };
  if (!(info instanceof PdfDict)) return out;
  const keys = new Set(info.entries.map(([k]) => k));
  for (const field of INFO_FIELDS) {
    if (!keys.has(field)) continue;
    const { value, definition: own } = reader.resolveWithDefinition(info.get(field));
    if (value === null) continue;
    out.fields.push(field);
    if (value instanceof PdfName) out.values[field] = value.name;
    else if (value instanceof PdfString) {
      out.values[field] = yield* textOfSteps(yield* stringBytesSteps(reader, value, own ?? definition), reader.work);
    }
  }
  for (const k of keys) if (!(INFO_FIELDS as string[]).includes(k)) out.custom += 1;
  return out;
}

/** The XMP packet as text (decoded as 0.1.0 decoded it), with its bytes. */
function* readXmp(reader: Reader, catalog: PdfDict): Generator<void, { text: string; bytes: Uint8Array } | null, void> {
  const { value, definition } = reader.resolveWithDefinition(catalog.get('Metadata'));
  if (!(value instanceof PdfDict) || !value.stream) return null;
  let bytes: Uint8Array;
  try {
    bytes = yield* reader.streamData(definition, value);
  } catch (error) {
    // The metadata cannot decide whether anything is active: a stream that cannot be decoded (a cut file)
    // is reported as no XMP, and the file as repaired.
    if (!(error instanceof PdfToolsError) || error.code !== 'DAMAGED') throw error;
    reader.repaired = true;
    return null;
  }
  return { text: yield* xmpText(bytes, reader.work), bytes };
}

/** Bytes of an XMP packet, or of a document information string, turned into text between two steps. */
const XMP_STEP = 1 << 20;

/**
 * `textOf(b)`, in steps: a string longer than XMP_STEP bytes is turned into text in parts of XMP_STEP bytes, with a
 * checkpoint and a step between two (UTF-8 and UTF-16BE as an XMP packet is; PDFDocEncoding gives one character for
 * each byte, so each part is mapped on its own). The text is the same as `textOf` gives at once.
 */
export function* textOfSteps(b: Uint8Array, work: Work): Generator<void, string, void> {
  if (b.length <= XMP_STEP) return textOf(b);
  if (b[0] === 0xfe && b[1] === 0xff) return yield* utf16beSteps(b, work);
  // (The decoder drops a second byte order mark at the start, as textOf's does.)
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return yield* decodeSteps('utf-8', b.subarray(3), work);
  const parts: string[] = [];
  for (let at = 0; at < b.length; at += XMP_STEP) {
    if (at > 0) {
      work.checkpoint();
      yield;
    }
    parts.push(pdfDocText(b.subarray(at, Math.min(b.length, at + XMP_STEP))));
  }
  return parts.join('');
}

/**
 * An XMP packet's bytes as text, as 0.1.0 decoded them: UTF-16BE or UTF-16LE after its byte order mark, else UTF-8
 * (after a UTF-8 byte order mark, if there is one). A packet longer than XMP_STEP bytes is decoded in parts of
 * XMP_STEP bytes, with a checkpoint and a step between two; the text is the same as decoded at once.
 */
export function* xmpText(bytes: Uint8Array, work: Work): Generator<void, string, void> {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return yield* utf16beSteps(bytes, work);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return yield* decodeSteps('utf-16le', bytes.subarray(2), work);
  return yield* decodeSteps('utf-8', bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes, work);
}

/**
 * `new TextDecoder(label).decode(b)`, in steps: the decoder's stream mode keeps a character cut at the edge of a part
 * for the next, and the last call ends the stream, so the text is the same.
 */
function* decodeSteps(label: 'utf-8' | 'utf-16le', b: Uint8Array, work: Work): Generator<void, string, void> {
  if (b.length <= XMP_STEP) return new TextDecoder(label).decode(b);
  const decoder = new TextDecoder(label);
  const parts: string[] = [];
  for (let at = 0; at < b.length; at += XMP_STEP) {
    if (at > 0) {
      work.checkpoint();
      yield;
    }
    parts.push(decoder.decode(b.subarray(at, Math.min(b.length, at + XMP_STEP)), { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

/** `textOf(b)` of UTF-16BE bytes after their byte order mark, in steps of whole code units (XMP_STEP is even). */
function* utf16beSteps(b: Uint8Array, work: Work): Generator<void, string, void> {
  if (b.length <= XMP_STEP) return textOf(b);
  // (An odd last byte is dropped, as textOf drops it.)
  const units = (b.length - 2) & ~1;
  const parts: string[] = [];
  for (let at = 0; at < units; at += XMP_STEP) {
    if (at > 0) {
      work.checkpoint();
      yield;
    }
    const n = Math.min(units - at, XMP_STEP);
    const le = Buffer.allocUnsafe(n);
    le.set(b.subarray(2 + at, 2 + at + n));
    parts.push(le.swap16().toString('utf16le'));
  }
  return parts.join('');
}

// ---- the whole analysis ----

/** The catalog: the trailer's /Root, or else the latest catalog in force. */
export function findCatalog(reader: Reader): PdfDict {
  const { value: root, definition } = reader.resolveWithDefinition(reader.trailer.Root);
  if (root instanceof PdfDict && root.has('Pages')) return root;
  // /Root names an object that exists but cannot be read: no other catalog stands in for it.
  if (definition?.undecodable) throw damaged('the catalog cannot be read');
  reader.repaired = true;
  let best: Definition | undefined;
  for (const d of reader.defs) {
    if (!(d.value instanceof PdfDict) || !isName(d.value.get('Type'), 'Catalog') || reader.inForce(d.num) !== d) continue;
    if (!best || d.order > best.order) best = d;
  }
  if (!best) throw damaged('there is no catalog');
  return best.value as PdfDict;
}

/**
 * The reference of the catalog `findCatalog` returns: the trailer's /Root, or the definition of the latest catalog in
 * force. A catalog written directly in the trailer has no reference: `DAMAGED`.
 */
export function findCatalogRef(reader: Reader): PdfRef {
  const catalog = findCatalog(reader);
  const root = reader.trailer.Root;
  if (root instanceof PdfRef && reader.resolve(root) === catalog) return root;
  for (const d of reader.defs) {
    if (d.value === catalog && reader.inForce(d.num) === d) return new PdfRef(d.num, d.gen);
  }
  throw damaged('the catalog is not an indirect object');
}

/**
 * The structure of a file, read as far as the trailers: every object definition outside object streams, the
 * cross-reference chain and the trailers. Encryption is not opened and no object stream is read yet.
 */
export function* readStructure(bytes: Uint8Array, work: Work): Generator<void, { reader: Reader; version: string }, void> {
  const header = findHeader(bytes);
  const reader = new Reader(bytes, work, header.offset);

  // 1. The sequence of objects, then the cross-reference sections it leads to.
  yield* reader.scan();
  yield* reader.walk();
  yield* reader.readXrefStreams();
  // 2. Every object header anywhere in the file is read; every cross-reference entry must lead to its
  // object, and every section offset to a section. Each round looks only at what the round before added, so
  // the work stays linear; sections are bounded by maxSections and definitions by maxObjects.
  yield* reader.readScannedHeaders();
  yield* reader.readAllTrailers();
  for (;;) {
    const found = yield* reader.checkXrefOffsets();
    const sections = yield* reader.readXrefStreams();
    if (found === 0 && sections === 0) break;
  }
  // Objects whose stream extent depends on a referenced /Length, or that hold a nested stream, are read again
  // now that every definition is known.
  yield* reader.rereadStreams();
  // Every `obj` keyword that is not the header of a definition read: possibly an object no reading here sees.
  yield* reader.classifyObjWords();
  yield* reader.buildChain();
  yield* reader.checkTrailers();
  reader.releaseStructureTables();
  return { reader, version: header.version };
}

/**
 * Whether the file says it is linearised (the first definition in its sequence of objects is a dictionary with
 * /Linearized), and how many definitions were found only inside other objects' data or at a cross-reference
 * offset. One pass over the definitions, in short steps.
 */
export function* surveyDefinitions(reader: Reader): Generator<void, { linearized: boolean; hidden: number }, void> {
  let first: Definition | undefined;
  let hidden = 0;
  let steps = 0;
  for (const d of reader.defs) {
    if ((++steps & 4095) === 0) {
      reader.work.checkpoint();
      yield;
    }
    if (d.container) continue;
    if (!d.hidden) {
      if (!first || d.offset < first.offset) first = d;
    } else if (!d.alternateOf) hidden += 1;
  }
  return { linearized: first !== undefined && first.value instanceof PdfDict && first.value.has('Linearized'), hidden };
}

/** The reader and the catalog `analyse` read the file with, for work that goes on with the file. */
export interface Reading {
  reader: Reader;
  catalog: PdfDict;
}

/**
 * Reads the whole file into an `Analysis`. With `reading`, the reader and the catalog are put in it when the analysis
 * is complete. (One generator, not one that hands on to another: each step of the reading passes every generator
 * between it and `drive`, so a further one would make every reading slower.)
 */
export function* analyse(snapshot: OptionsSnapshot, work: Work, reading?: Partial<Reading>): Generator<void, Analysis, void> {
  const { reader, version: headerVersion } = yield* readStructure(snapshot.bytes, work);
  // Encryption, before any object stream is read.
  const encrypted = yield* reader.openEncryption(snapshot.password);
  // 3. Object streams.
  yield* reader.readObjectStreams();

  const catalog = findCatalog(reader);
  const { sizes: pageSizes } = yield* readPages(reader, catalog);
  const info = yield* readInfo(reader);
  const packet = yield* readXmp(reader, catalog);
  const xmp = packet?.text ?? null;
  // One handle for the packet's bytes: the claims read from it share one well-formedness check.
  const shared = packet === null ? null : new XmpPacket(packet.bytes);
  const counted = new Set<string>();
  // The walk over every value that detection makes also finds what the description of the embedded files needs.
  const values = new Values(reader);
  const active = yield* countActive(reader, counted, (v, def) => {
    reader.quiet = true;
    try {
      values.visit(v, def);
    } finally {
      reader.quiet = false;
    }
  });

  let version = headerVersion;
  const catalogVersion = reader.resolve(catalog.get('Version'));
  if (catalogVersion instanceof PdfName && /^\d\.\d$/.test(catalogVersion.name) && versionValue(catalogVersion.name) > versionValue(version)) {
    version = catalogVersion.name;
  }
  const shadowedObjects = yield* reader.shadowedCount();
  const { linearized, hidden: hiddenObjects } = yield* surveyDefinitions(reader);

  // The PDF/A claim, in short steps; at the same point of the work as before, so errors come in the same order.
  const pdfa = packet === null ? null : yield* pdfaClaim(shared, () => work.checkpoint());
  const inspection: Inspection = {
    version,
    pages: pageSizes.length,
    pageSizes,
    encrypted,
    pdfa,
    structure: {
      revisions: reader.revisions(linearized),
      xrefStreams: reader.xrefStreams,
      objectStreams: reader.objectStreams,
      linearized,
      shadowedObjects,
      hiddenObjects,
      repaired: reader.repaired || reader.pagesRepaired,
      truncated: !endsAsPdf(snapshot.bytes),
    },
    metadata: { infoFields: info.fields, customInfoFields: info.custom, xmp: xmp !== null },
    active,
  };
  // What follows reads nothing the inspection depends on, and runs after it is complete: what the description
  // costs (lookups that may mark the file repaired, decompression) cannot change it.
  reader.quiet = true;
  let embeddedFiles;
  try {
    embeddedFiles = yield* describeEmbeddedFiles(reader, catalog, counted, active.unresolved, values);
  } finally {
    reader.quiet = false;
  }
  // The e-invoice declaration is read from the packet's own bytes (see xmp.ts); the metadata fields above read the
  // packet as 0.1.0 did.
  const eInvoice = yield* eInvoiceClaim(shared, () => work.checkpoint());
  if (reading !== undefined) {
    reading.reader = reader;
    reading.catalog = catalog;
  }
  return { inspection, metadata: { info: info.values, xmp, eInvoice }, embeddedFiles, packet: shared };
}
