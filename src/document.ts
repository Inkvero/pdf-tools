// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// One opened file: the steps from bytes to an Inspection, and what is read from the document in force
// (pages, version, metadata).

import { countActive } from './active.ts';
import { describeEmbeddedFiles, Values } from './embedded.ts';
import { intAt, isDigit } from './bytes.ts';
import { damaged, limitError, PdfToolsError } from './errors.ts';
import type { OptionsSnapshot } from './options.ts';
import { Reader, type Definition } from './reader.ts';
import type { EmbeddedFiles, InfoField, Inspection, Metadata, PageSize } from './types.ts';
import { isName, PdfDict, PdfName, PdfString, type PdfValue } from './values.ts';
import { stringBytes, textOf } from './text.ts';
import type { Work } from './work.ts';
import { eInvoiceClaim } from './xmp.ts';

export interface Analysis {
  inspection: Inspection;
  metadata: Metadata;
  embeddedFiles: EmbeddedFiles;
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

const versionValue = (v: string): number => {
  const [a, b] = v.split('.').map(Number);
  return a * 10 + b;
};

// ---- pages ----

function* readPages(reader: Reader, catalog: PdfDict): Generator<void, PageSize[], void> {
  const { work } = reader;
  const root = reader.resolve(catalog.get('Pages'));
  if (!(root instanceof PdfDict)) throw damaged('the page tree is missing');
  const sizes: PageSize[] = [];
  type Frame = { node: PdfDict; box: number[] | undefined; rotate: number } | { exit: PdfDict };
  const stack: Frame[] = [{ node: root, box: undefined, rotate: 0 }];
  const open = new Set<PdfDict>();
  let nodes = 0;
  const boxOf = (v: PdfValue | undefined): number[] | undefined => {
    const a = reader.resolve(v);
    if (!Array.isArray(a) || a.length < 4) return undefined;
    const n = a.slice(0, 4).map((x) => reader.resolve(x));
    return n.every((x) => typeof x === 'number' && Number.isFinite(x)) ? (n as number[]) : undefined;
  };
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if ('exit' in frame) {
      open.delete(frame.exit);
      continue;
    }
    yield;
    nodes += 1;
    if (nodes > work.limits.maxObjects) throw limitError('maxObjects', work.limits.maxObjects, 'the page tree is too large');
    const { node } = frame;
    if (open.has(node)) throw damaged('page tree loop');
    const box = boxOf(node.get('MediaBox')) ?? frame.box;
    const r = reader.resolve(node.get('Rotate'));
    const rotate = typeof r === 'number' && Number.isFinite(r) ? r : frame.rotate;
    const kids = reader.resolve(node.get('Kids'));
    if (!isName(reader.resolve(node.get('Type')), 'Page') && Array.isArray(kids)) {
      open.add(node);
      stack.push({ exit: node });
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        const kid = reader.resolve(kids[i]);
        if (kid instanceof PdfDict) stack.push({ node: kid, box, rotate });
        else reader.pagesRepaired = true;
      }
      continue;
    }
    if (sizes.length >= work.limits.maxPages) throw limitError('maxPages', work.limits.maxPages, 'too many pages');
    const [x1, y1, x2, y2] = box ?? [0, 0, 612, 792];
    const turn = rotate % 90 === 0 ? (((rotate % 360) + 360) % 360) as PageSize['rotate'] : 0;
    sizes.push({ w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), rotate: turn });
  }
  return sizes;
}

// ---- metadata ----

/** The PDF/A part and conformance an XMP packet declares (any prefix bound to the pdfaid namespace). */
function pdfaClaim(xmp: string): Inspection['pdfa'] {
  const prefixes = new Set<string>();
  for (const m of xmp.matchAll(/xmlns:([A-Za-z_][\w.-]*)\s*=\s*["']http:\/\/www\.aiim\.org\/pdfa\/ns\/id\/["']/g)) prefixes.add(m[1]);
  const field = (p: string, name: string): string | undefined => {
    const esc = p.replace(/[.]/g, '\\.');
    const attr = new RegExp(`${esc}:${name}\\s*=\\s*["']\\s*([^"'<]*?)\\s*["']`).exec(xmp);
    if (attr) return attr[1];
    const el = new RegExp(`<${esc}:${name}>\\s*([^<]*?)\\s*</${esc}:${name}>`).exec(xmp);
    return el?.[1];
  };
  for (const p of prefixes) {
    const part = field(p, 'part');
    if (part === undefined) continue;
    if (!/^[1-4]$/.test(part)) return null;
    const c = field(p, 'conformance');
    if (c === undefined || c === '') return { part: Number(part) as 1 | 2 | 3 | 4, conformance: null };
    const upper = c.toUpperCase();
    if (!/^[ABUFE]$/.test(upper)) return null;
    return { part: Number(part) as 1 | 2 | 3 | 4, conformance: upper as 'A' | 'B' | 'U' | 'F' | 'E' };
  }
  return null;
}

function readInfo(reader: Reader): { fields: InfoField[]; custom: number; values: Metadata['info'] } {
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
      out.values[field] = textOf(stringBytes(reader, value, own ?? definition));
    }
  }
  for (const k of keys) if (!(INFO_FIELDS as string[]).includes(k)) out.custom += 1;
  return out;
}

/** Decoders that fail on a byte sequence the encoding does not allow: a packet so written is not well-formed. */
const STRICT = { utf8: new TextDecoder('utf-8', { fatal: true }), utf16be: new TextDecoder('utf-16be', { fatal: true }), utf16le: new TextDecoder('utf-16le', { fatal: true }) };

/** Whether the packet's bytes are valid in the encoding it is read in (as readXmp chooses it). */
function wellEncoded(bytes: Uint8Array): boolean {
  try {
    if (bytes[0] === 0xfe && bytes[1] === 0xff) STRICT.utf16be.decode(bytes.subarray(2));
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) STRICT.utf16le.decode(bytes.subarray(2));
    else STRICT.utf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The XMP packet as text (decoded as 0.1.0 decoded it), and whether its bytes are valid in their encoding. */
function readXmp(reader: Reader, catalog: PdfDict): { text: string; wellEncoded: boolean } | null {
  const { value, definition } = reader.resolveWithDefinition(catalog.get('Metadata'));
  if (!(value instanceof PdfDict) || !value.stream) return null;
  let bytes: Uint8Array;
  try {
    bytes = reader.streamData(definition, value);
  } catch (error) {
    // The metadata cannot decide whether anything is active: a stream that cannot be decoded (a cut file)
    // is reported as no XMP, and the file as repaired.
    if (!(error instanceof PdfToolsError) || error.code !== 'DAMAGED') throw error;
    reader.repaired = true;
    return null;
  }
  const ok = wellEncoded(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: textOf(bytes), wellEncoded: ok };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), wellEncoded: ok };
  return { text: new TextDecoder('utf-8').decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes), wellEncoded: ok };
}

// ---- the whole analysis ----

/** The catalog: the trailer's /Root, or else the latest catalog in force. */
function findCatalog(reader: Reader): PdfDict {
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

export function* analyse(snapshot: OptionsSnapshot, work: Work): Generator<void, Analysis, void> {
  const { bytes } = snapshot;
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
  reader.readAllTrailers();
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
  reader.buildChain();
  // Encryption, before any object stream is read.
  const encrypted = reader.openEncryption(snapshot.password);
  // 3. Object streams.
  yield* reader.readObjectStreams();

  const catalog = findCatalog(reader);
  const pageSizes = yield* readPages(reader, catalog);
  const info = readInfo(reader);
  const packet = readXmp(reader, catalog);
  const xmp = packet?.text ?? null;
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

  let version = header.version;
  const catalogVersion = reader.resolve(catalog.get('Version'));
  if (catalogVersion instanceof PdfName && /^\d\.\d$/.test(catalogVersion.name) && versionValue(catalogVersion.name) > versionValue(version)) {
    version = catalogVersion.name;
  }
  const first = reader.defs.filter((d) => !d.container && !d.hidden).reduce<Definition | undefined>((a, d) => (!a || d.offset < a.offset ? d : a), undefined);
  const linearized = first !== undefined && first.value instanceof PdfDict && first.value.has('Linearized');

  const inspection: Inspection = {
    version,
    pages: pageSizes.length,
    pageSizes,
    encrypted,
    pdfa: xmp === null ? null : pdfaClaim(xmp),
    structure: {
      revisions: reader.revisions(linearized),
      xrefStreams: reader.xrefStreams,
      objectStreams: reader.objectStreams,
      linearized,
      shadowedObjects: reader.shadowedCount(),
      hiddenObjects: reader.defs.filter((d) => d.hidden && !d.container && !d.alternateOf).length,
      repaired: reader.repaired || reader.pagesRepaired,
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
  // The e-invoice declaration is read only from a packet whose bytes are valid in its encoding (XML parsers reject
  // any other); the metadata fields above read the packet as 0.1.0 did.
  const eInvoice = yield* eInvoiceClaim(packet?.wellEncoded ? xmp : null, () => work.checkpoint());
  return { inspection, metadata: { info: info.values, xmp, eInvoice }, embeddedFiles };
}
