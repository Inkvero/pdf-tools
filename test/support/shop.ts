// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A made-up shop's invoice, built in code, for the tests of what a merge accepts: every part of it can be given
// extra entries or left out. Objects: 1 the catalog, 2 the page tree, 3 the font; page `i` (counted from 0) is
// object 100 + 2i and its content 101 + 2i. Numbers 10 to 99 are free for a test's own objects.

import { buildPdf, type BuildOptions, type ObjectStream, type PdfObject } from './build.ts';

export interface ShopOptions {
  /** How many pages. Default 1. */
  pages?: number;
  /** Extra entries of the catalog. */
  catalog?: string;
  /** Extra entries of the page tree. */
  tree?: string;
  /** Extra entries of the first page. */
  page?: string;
  /** Extra entries of the first page's resources (which hold the font as /F1). */
  resources?: string;
  /** The first page's whole /Resources entry instead (`''` leaves it out). */
  ownResources?: string;
  /** The first page's media box; `''` leaves it out. Default A4 portrait. */
  mediaBox?: string;
  /** The first page's content. */
  content?: string;
  /** The first page's content object as written, instead of `content`. */
  contentObject?: PdfObject;
  objects?: PdfObject[];
  objectStreams?: ObjectStream[];
  xref?: BuildOptions['xref'];
  trailer?: string;
  encrypt?: BuildOptions['encrypt'];
}

export const pageNum = (i: number): number => 100 + 2 * i;

export function shop(o: ShopOptions = {}): Uint8Array {
  const pages = o.pages ?? 1;
  const objects: PdfObject[] = [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${o.catalog ?? ''} >>` },
    { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${pageNum(i)} 0 R`).join(' ')}] /Count ${pages} ${o.tree ?? ''} >>` },
    { num: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
  ];
  for (let i = 0; i < pages; i += 1) {
    const first = i === 0;
    const box = first && o.mediaBox !== undefined ? o.mediaBox : '/MediaBox [0 0 595.28 841.89]';
    const resources = first && o.ownResources !== undefined ? o.ownResources : `/Resources << /Font << /F1 3 0 R >> ${first ? (o.resources ?? '') : ''} >>`;
    objects.push({ num: pageNum(i), body: `<< /Type /Page /Parent 2 0 R ${box} ${resources} /Contents ${pageNum(i) + 1} 0 R ${first ? (o.page ?? '') : ''} >>` });
    if (first && o.contentObject) objects.push({ ...o.contentObject, num: pageNum(i) + 1 });
    else objects.push({ num: pageNum(i) + 1, dict: '', stream: first && o.content !== undefined ? o.content : `BT /F1 12 Tf 72 760 Td (Example Shop, invoice page ${i + 1}) Tj ET\n` });
  }
  objects.push(...(o.objects ?? []));
  objects.sort((a, b) => a.num - b.num);
  return buildPdf({ objects, objectStreams: o.objectStreams, xref: o.xref ?? (o.objectStreams?.length ? 'stream' : 'table'), trailer: o.trailer, encrypt: o.encrypt });
}

/** A business letter of one page, the input before and after the one under test. */
export const LETTER: Uint8Array = shop({ content: 'BT /F1 12 Tf 72 760 Td (Dear customer, thank you for your order.) Tj ET\n' });
