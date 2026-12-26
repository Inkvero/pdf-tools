// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// stamp(): a short text (one to three lines) on every page, added as an incremental update after the file's own bytes (a file
// whose last cross-reference section is not sound is DAMAGED).

import { objectCrypt } from './crypt.ts';
import { analyse, findCatalogRef, type Reading } from './document.ts';
import { damaged, limitError } from './errors.ts';
import { bundledFont, shapeText } from './font/font.ts';
import { fontObjects } from './font/subset.ts';
import type { StampSnapshot } from './options.ts';
import { greyProfile, rgbProfile } from './stamp-icc.ts';
import { colourFor, isOwn, layoutStamp, ownColour, type ColourOp, type PageGeometry } from './stamp-layout.ts';
import { stampFacts } from './stamp-report.ts';
import { checkObjectValues, closeStream, collectPages, colourSpaceNameOf, DEFAULT_MEDIA_BOX, defaultCatches, fontNameOf, geometryOf, hasContents, newReachMemo, nodeVersion, openStream, pageVersion, walkContents, walkReached, type StampPage } from './stamp-page.ts';
import type { StampResult } from './types.ts';
import { checkUpdatable, planUpdate, writeUpdate, type NewObject } from './update.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from './values.ts';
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
  /** Whether the stamp is drawn in its own colour space on this page (see `pageColour`). */
  own: boolean;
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
  const { intent, ...facts } = yield* stampFacts(reader, catalog, analysis, work);

  const font = bundledFont();
  const shaped = shapeText(snapshot.text, font, snapshot.missingGlyph);
  const colour = colourFor(snapshot.color, intent);
  const own = ownColour(snapshot.color);
  /**
   * The stamp's colour on a page: in its own colour space where the file needs one (a PDF/A claim without an output
   * intent), or where the page's resources give a default colour space that would catch the device colour; else the
   * device colour.
   */
  const pageColour = (page: StampPage): ColourOp => (isOwn(colour) || !defaultCatches(reader, page, colour.space) ? colour : own);
  const pages = yield* collectPages(reader, catalog, work);
  // A page tree without pages: nothing to stamp, and a file with only the stamp's font added would say otherwise.
  if (pages.length === 0) throw damaged('a page tree without pages');

  // First pass: what each page needs, with equal streams shared.
  const opens = new Shared();
  const closes = new Shared();
  const stamps = new Shared();
  const planned: Planned[] = [];
  const gids = new Set<number>();
  let lines = 1;
  let truncated = false;
  // The streams the pages reach through their resources: each walked once in the call.
  const reachMemo = newReachMemo();
  for (const [i, page] of pages.entries()) {
    work.checkpoint();
    yield;
    const found = geometryOf(reader, page);
    const geometry = found ?? { media: [...DEFAULT_MEDIA_BOX] as [number, number, number, number], crop: undefined, rotate: 0, userUnit: 1 };
    const meter = { bytes: 0, streams: 0 };
    const wrap = yield* walkContents(reader, page, i + 1, work, meter);
    yield* walkReached(reader, page, i + 1, work, reachMemo, meter, snapshot.limits);
    const fontName = yield* fontNameOf(reader, page);
    const drawn = pageColour(page);
    const spaceName = isOwn(drawn) ? yield* colourSpaceNameOf(reader, page) : undefined;
    const layout = layoutStamp(geometry, shaped, font, { position: snapshot.position, size: snapshot.size, margin: snapshot.margin, colour: drawn, colourSpace: spaceName }, fontName);
    for (const g of layout.gids) gids.add(g);
    lines = Math.max(lines, layout.lines);
    truncated ||= layout.truncated;
    planned.push({
      page,
      own: isOwn(drawn),
      geometry: found,
      open: hasContents(page) ? opens.add(openStream(wrap)) : -1,
      close: hasContents(page) ? closes.add(closeStream(wrap)) : -1,
      stamp: stamps.add(Buffer.from(layout.content).toString('latin1')),
    });
  }

  // Numbers: the font's objects, then the open, close and stamp streams.
  // The stamp's own colour space, when a page draws in it: one ICC profile stream, shared by those pages.
  const usesOwn = planned.some((p) => p.own);
  const count = FONT_OBJECTS + opens.order.length + closes.order.length + stamps.order.length + (usesOwn ? 1 : 0);
  const catalogRef = findCatalogRef(reader);
  yield* checkUpdatable(reader, catalogRef);
  const plan = yield* planUpdate(reader, catalogRef, count, snapshot.limits.maxObjects);
  const used = new Map<number, number>();
  const cpOf = new Map<number, number>();
  for (const [cp, gid] of font.cmap) if (gids.has(gid) && !cpOf.has(gid)) cpOf.set(gid, cp);
  shaped.gids.forEach((g, i) => cpOf.set(g, shaped.codePoints[i]));
  for (const g of [...gids].sort((a, b) => a - b)) used.set(g, cpOf.get(g) ?? 0xfffd);
  const { objects: fontParts, type0 } = fontObjects(font, used, plan.numbers.slice(0, FONT_OBJECTS));
  const objects: NewObject[] = [...fontParts];
  let at = FONT_OBJECTS;
  const take = (): number => plan.numbers[at++];
  const streamRefs = (keys: string[]): PdfRef[] =>
    keys.map((k) => {
      const num = take();
      objects.push({ num, gen: 0, value: { dict: new PdfDict([]), data: latin1(k) } });
      return new PdfRef(num, 0);
    });
  const openRefs = streamRefs(opens.order);
  const closeRefs = streamRefs(closes.order);
  const stampRefs = streamRefs(stamps.order);
  let ownSpace: PdfValue[] | undefined;
  if (usesOwn) {
    const grey = own.space === 'iccgray';
    const num = take();
    objects.push({ num, gen: 0, value: { dict: new PdfDict([['N', grey ? 1 : 3]]), data: grey ? greyProfile() : rgbProfile() } });
    ownSpace = [new PdfName('ICCBased'), new PdfRef(num, 0)];
  }

  // Second pass: the page versions; a page written in its parent's /Kids goes into a version of the parent.
  const nodes = new Map<number, { parent: StampPage; kids: Map<number, PdfDict> }>();
  for (const p of planned) {
    work.checkpoint();
    yield;
    const { dict } = yield* pageVersion(reader, p.page, { open: openRefs[p.open] ?? stampRefs[p.stamp], close: closeRefs[p.close] ?? stampRefs[p.stamp], stamp: stampRefs[p.stamp], font: type0, colourSpace: p.own ? ownSpace : undefined }, p.geometry);
    yield* checkObjectValues(dict, work);
    if (p.page.direct) {
      let entry = nodes.get(p.page.direct.parent);
      if (!entry) nodes.set(p.page.direct.parent, (entry = { parent: p.page, kids: new Map() }));
      entry.kids.set(p.page.direct.index, dict);
    } else objects.push({ num: p.page.num, gen: p.page.gen, value: dict });
  }
  for (const [num, { parent, kids }] of nodes) {
    const value = yield* nodeVersion(reader, parent.node.up!, kids);
    yield* checkObjectValues(value, work);
    objects.push({ num, gen: parent.gen, value });
  }

  // The output may be the input plus 1,024 bytes a page plus maxAddedBytes. The writing stops as soon as it would add more.
  const allowed = snapshot.limits.maxAddedBytes + PER_PAGE * pages.length;
  const cap = { bytes: allowed, error: () => limitError('maxAddedBytes', snapshot.limits.maxAddedBytes, 'the stamp would add more bytes than allowed') };
  // New objects of an encrypted file are encrypted with its own key and methods.
  const bytes = yield* writeUpdate(reader, plan, objects, reader.security ? objectCrypt(reader.security) : undefined, work, cap);

  return {
    bytes,
    // The pages as open() counts them: a page object reached through two /Kids counts twice (and is stamped once).
    report: { pages: analysis.inspection.pages, lines, truncated, replaced: shaped.replaced, ...facts },
  };
}
