// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Documents for the merge tests, built in code: business letters and a made-up shop's invoices, with a picture
// (the shop's logo) that several of them share, and fonts of their own. Also helpers that read a merged file back
// with this library's own reader.

import { findCatalog, readPages, readStructure, type PageNode } from '../../src/document.ts';
import { DEFAULT_LIMITS } from '../../src/options.ts';
import type { Reader } from '../../src/reader.ts';
import { isName, PdfDict, type PdfValue } from '../../src/values.ts';
import { drive, Work } from '../../src/work.ts';
import { buildPdf, flate, type PdfObject } from './build.ts';

export interface LetterOptions {
  /** How many pages. */
  pages: number;
  /** The heading written on each page, with the page number after it. */
  title: string;
  /** A picture of 4 by 2 RGB pixels (24 bytes), drawn on the first page: letters given the same bytes share it. */
  picture?: Uint8Array;
  /** The bytes of an embedded font program: letters given other bytes have other fonts. Helvetica when absent. */
  fontProgram?: Uint8Array;
  /** Extra entries for the first page. */
  firstPage?: string;
  /** Further objects (numbers from 40 on). */
  objects?: PdfObject[];
}

/** The picture of a made-up shop's logo: 4 by 2 RGB pixels, from a seed. */
export function logo(seed: number): Uint8Array {
  const out = new Uint8Array(24);
  let x = seed >>> 0;
  for (let i = 0; i < out.length; i += 1) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/**
 * A letter: 1 catalog, 2 page tree, 3 resources (shared by every page), 4 font, 5 its descriptor and 6 its program
 * (when embedded), 7 the picture and 8 its decode parameters (indirect, as some producers write them); the pages from
 * 10 on, each followed by its content stream.
 */
export function letter(o: LetterOptions): Uint8Array {
  const objects: PdfObject[] = [];
  const kids: string[] = [];
  for (let p = 0; p < o.pages; p += 1) {
    const page = 10 + p * 2;
    kids.push(`${page} 0 R`);
    const draw = p === 0 && o.picture ? 'q 120 0 0 60 400 740 cm /Logo Do Q\n' : '';
    const content = `${draw}BT /F1 14 Tf 72 760 Td (${o.title} - page ${p + 1}) Tj ET\nBT /F1 11 Tf 72 730 Td (Thank you for your order.) Tj ET\n`;
    objects.push({ num: page, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources 3 0 R /Contents ${page + 1} 0 R ${p === 0 ? (o.firstPage ?? '') : ''} >>` });
    objects.push({ num: page + 1, dict: '', stream: content });
  }
  objects.push({ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' });
  objects.push({ num: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${o.pages} >>` });
  objects.push({ num: 3, body: `<< /Font << /F1 4 0 R >>${o.picture ? ' /XObject << /Logo 7 0 R >>' : ''} /ProcSet [/PDF /Text /ImageC] >>` });
  if (o.fontProgram) {
    objects.push({ num: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /ShopSans /FirstChar 32 /LastChar 32 /Widths [250] /FontDescriptor 5 0 R >>' });
    objects.push({ num: 5, body: '<< /Type /FontDescriptor /FontName /ShopSans /Flags 32 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 /FontFile3 6 0 R >>' });
    objects.push({ num: 6, dict: '/Subtype /Type1C', stream: o.fontProgram });
  } else {
    objects.push({ num: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' });
  }
  if (o.picture) {
    objects.push({ num: 7, dict: '/Type /XObject /Subtype /Image /Width 4 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms 8 0 R', stream: flate(o.picture) });
    objects.push({ num: 8, body: '<< /Predictor 1 /Colors 3 /Columns 4 /BitsPerComponent 8 >>' });
  }
  objects.push(...(o.objects ?? []));
  objects.sort((a, b) => a.num - b.num);
  return buildPdf({ objects });
}

/** A merged file as this library reads it: the reader, the catalog and the pages as the walk reaches them. */
export interface ReadBack {
  reader: Reader;
  catalog: PdfDict;
  pages: PageNode[];
  /** Every object in force, by number. */
  objects: Map<number, PdfValue>;
}

export async function readBack(bytes: Uint8Array): Promise<ReadBack> {
  const work = new Work({ ...DEFAULT_LIMITS, maxBytes: 1_000_000_000 }, undefined);
  return drive(
    (function* () {
      const { reader } = yield* readStructure(bytes, work);
      yield* reader.readObjectStreams();
      const catalog = findCatalog(reader);
      const pages: PageNode[] = [];
      yield* readPages(reader, catalog, 0, pages);
      const objects = new Map<number, PdfValue>();
      for (const d of reader.defs) if (reader.inForce(d.num) === d) objects.set(d.num, d.value);
      return { reader, catalog, pages, objects };
    })(),
    work,
  );
}

/** The objects in force that are streams with these entries (for example `Subtype` `Image`). */
export function streamsWith(back: ReadBack, key: string, name: string): PdfDict[] {
  const out: PdfDict[] = [];
  for (const v of back.objects.values()) {
    if (!(v instanceof PdfDict) || !v.stream) continue;
    if (isName(v.get(key), name)) out.push(v);
  }
  return out;
}
