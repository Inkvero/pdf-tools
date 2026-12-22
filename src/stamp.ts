// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// stamp(): one line of text on every page, added as an incremental update after the file's own bytes (written again
// whole after them when the reading had to repair the file).

import { objectCrypt } from './crypt.ts';
import { analyse, findCatalogRef, type Reading } from './document.ts';
import { limitError } from './errors.ts';
import { bundledFont, shapeText } from './font/font.ts';
import { fontObjects } from './font/subset.ts';
import type { StampSnapshot } from './options.ts';
import { colourFor, layoutStamp, type PageGeometry } from './stamp-layout.ts';
import { closeStream, collectPages, DEFAULT_MEDIA_BOX, fontNameOf, geometryOf, hasContents, nodeVersion, openStream, pageVersion, walkContents, type StampPage } from './stamp-page.ts';
import type { ActiveKind, StampResult } from './types.ts';
import { planUpdate, writeUpdate, type NewObject } from './update.ts';
import type { Reader } from './reader.ts';
import { isName, PdfDict, PdfRef } from './values.ts';
import type { Work } from './work.ts';

/** Bytes the stamp may add per page, beyond `maxAddedBytes`. */
const PER_PAGE = 1024;
/** Objects the stamp's font takes: Type0, CIDFont, descriptor, font file, ToUnicode, CIDSet. */
const FONT_OBJECTS = 6;

const latin1 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));

/** Hands out one object number per distinct content, in order of first use. */
class Shared {
  readonly order: string[] = [];
  private readonly index = new Map<string, number>();
  add(key: string): number {
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.order.length;
      this.order.push(key);
      this.index.set(key, i);
    }
    return i;
  }
}

interface Planned {
  page: StampPage;
  geometry: PageGeometry | undefined;
  /** Indexes of the shared streams; -1 for a page without contents, which gets only the stamp. */
  open: number;
  close: number;
  stamp: number;
}

export function* stampSteps(snapshot: StampSnapshot, work: Work): Generator<void, StampResult, void> {
  // The reading is open()'s, under the stamp's limits; an encrypted file without its password is ENCRYPTED there.
  const reading: Partial<Reading> = {};
  const analysis = yield* analyse({ bytes: snapshot.bytes, limits: snapshot.limits, signal: snapshot.signal, password: undefined }, work, reading);
  const { reader, catalog } = reading as Reading;
  const { inspection } = analysis;
  const repaired = inspection.structure.repaired;

  const font = bundledFont();
  const shaped = shapeText(snapshot.text, font, snapshot.missingGlyph);
  const colour = colourFor(snapshot.color, intentSpace(reader, catalog));
  const pages = yield* collectPages(reader, catalog, work);

  // First pass: what each page needs, with equal streams shared.
  const opens = new Shared();
  const closes = new Shared();
  const stamps = new Shared();
  const planned: Planned[] = [];
  const gids = new Set<number>();
  let lines = 1;
  let truncated = false;
  for (const page of pages) {
    work.checkpoint();
    yield;
    const found = geometryOf(reader, page);
    const geometry = found ?? { media: [...DEFAULT_MEDIA_BOX] as [number, number, number, number], crop: undefined, rotate: 0, userUnit: 1 };
    const wrap = yield* walkContents(reader, page, work);
    const fontName = fontNameOf(reader, page);
    const layout = layoutStamp(geometry, shaped, font, { position: snapshot.position, size: snapshot.size, margin: snapshot.margin, colour }, fontName);
    for (const g of layout.gids) gids.add(g);
    lines = Math.max(lines, layout.lines);
    truncated ||= layout.truncated;
    planned.push({
      page,
      geometry: found,
      open: hasContents(page) ? opens.add(openStream(wrap)) : -1,
      close: hasContents(page) ? closes.add(closeStream(wrap)) : -1,
      stamp: stamps.add(Buffer.from(layout.content).toString('latin1')),
    });
  }

  // Numbers: the font's objects, then the open, close and stamp streams.
  const count = FONT_OBJECTS + opens.order.length + closes.order.length + stamps.order.length;
  const plan = planUpdate(reader, findCatalogRef(reader), count, repaired);
  const used = new Map<number, number>();
  const cpOf = new Map<number, number>();
  for (const [cp, gid] of font.cmap) if (gids.has(gid) && !cpOf.has(gid)) cpOf.set(gid, cp);
  shaped.gids.forEach((g, i) => cpOf.set(g, shaped.codePoints[i]));
  for (const g of [...gids].sort((a, b) => a - b)) used.set(g, cpOf.get(g) ?? 0xfffd);
  const { objects: fontParts, type0 } = fontObjects(font, used, plan.firstNew);
  const objects: NewObject[] = [...fontParts];
  let next = plan.firstNew + FONT_OBJECTS;
  const streamRefs = (keys: string[]): PdfRef[] =>
    keys.map((k) => {
      const ref = new PdfRef(next, 0);
      objects.push({ num: next, gen: 0, value: { dict: new PdfDict([]), data: latin1(k) } });
      next += 1;
      return ref;
    });
  const openRefs = streamRefs(opens.order);
  const closeRefs = streamRefs(closes.order);
  const stampRefs = streamRefs(stamps.order);

  // Second pass: the page versions; a page written in its parent's /Kids goes into a version of the parent.
  const nodes = new Map<number, { parent: StampPage; kids: Map<number, PdfDict> }>();
  for (const p of planned) {
    work.checkpoint();
    yield;
    const { dict } = pageVersion(reader, p.page, { open: openRefs[p.open] ?? stampRefs[p.stamp], close: closeRefs[p.close] ?? stampRefs[p.stamp], stamp: stampRefs[p.stamp], font: type0 }, p.geometry);
    if (p.page.direct) {
      let entry = nodes.get(p.page.direct.parent);
      if (!entry) nodes.set(p.page.direct.parent, (entry = { parent: p.page, kids: new Map() }));
      entry.kids.set(p.page.direct.index, dict);
    } else objects.push({ num: p.page.num, gen: p.page.gen, value: dict });
  }
  for (const [num, { parent, kids }] of nodes) objects.push({ num, gen: parent.gen, value: nodeVersion(reader, parent.node.up!, kids) });

  // New objects of an encrypted file are encrypted with its own key and methods.
  const bytes = yield* writeUpdate(reader, plan, objects, reader.security ? objectCrypt(reader.security) : undefined, work);
  // The output may be the input plus 1,024 bytes a page plus maxAddedBytes; a file written again whole (one the
  // reading repaired) may be twice the input plus the same.
  const allowed = snapshot.limits.maxAddedBytes + PER_PAGE * pages.length + (repaired || plan.form === 'full' ? snapshot.bytes.length : 0);
  if (bytes.length - snapshot.bytes.length > allowed) throw limitError('maxAddedBytes', snapshot.limits.maxAddedBytes, 'the stamp would add more bytes than allowed');

  const activeContent = (Object.keys(inspection.active) as ActiveKind[]).filter((k) => inspection.active[k] > 0);
  return {
    bytes,
    report: {
      pages: pages.length,
      lines,
      truncated,
      replaced: shaped.replaced,
      repaired,
      encrypted: inspection.encrypted !== null,
      signed: false,
      certifiedNoChanges: false,
      activeContent,
      pdfaClaim: inspection.pdfa !== null,
    },
  };
}

/** Output intents looked at: more than any file has. */
const MAX_INTENTS = 64;

/**
 * The colour space of the file's PDF/A output intent (`/S /GTS_PDFA1` in the catalog's `/OutputIntents`), from its
 * profile's `/N`: 1 gray, 3 RGB, 4 CMYK. Undefined when there is none or it says something else: the stamp is then
 * drawn in DeviceRGB.
 */
export function intentSpace(reader: Reader, catalog: PdfDict): 'gray' | 'rgb' | 'cmyk' | undefined {
  const list = reader.resolve(catalog.get('OutputIntents'));
  if (!Array.isArray(list)) return undefined;
  for (const item of list.slice(0, MAX_INTENTS)) {
    const intent = reader.resolve(item);
    if (!(intent instanceof PdfDict) || !isName(reader.resolve(intent.get('S')), 'GTS_PDFA1')) continue;
    const profile = reader.resolve(intent.get('DestOutputProfile'));
    const n = profile instanceof PdfDict ? reader.resolve(profile.get('N')) : undefined;
    return n === 1 ? 'gray' : n === 3 ? 'rgb' : n === 4 ? 'cmyk' : undefined;
  }
  return undefined;
}
