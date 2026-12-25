// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page whose /Contents, or an entry of its /Contents array, is a reference to an object the file does not define, a
// reference to null, or any other value that is not a stream, is DAMAGED ('a page that readers read differently'):
// readers differ on whether they draw such a page at all (poppler draws nothing of it once a stream is added beside
// the entry), and the stamp's wrapping would keep the entry. A page without /Contents, with a direct null there, or
// with an empty array, has no entry that fails and is stamped.

import { stamp } from '../src/index.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const TEXT = { text: 'Received 2026-12-25' };
const FONT = { num: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' };
const TEXT_STREAM = { num: 6, dict: '', stream: 'BT /F1 18 Tf 72 150 Td (Page) Tj ET\n' };

/** Two pages, the second with `contents` as its /Contents, and `extra` objects. */
function twoPages(contents: string | undefined, extra: PdfObject[] = []): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>' },
      { num: 4, body: `<< /Type /Page /Parent 2 0 R${contents === undefined ? '' : ` /Contents ${contents}`} >>` },
      FONT,
      TEXT_STREAM,
      ...extra,
    ],
  });
}

const refused = async (name: string, input: Uint8Array): Promise<void> => {
  const e = await expectCode(stamp(input, TEXT), 'DAMAGED');
  expect(e.details, name).toEqual({ reason: PAGE_TREE_REASONS.irregular, page: 2 });
};

describe('a page whose /Contents leads to something that is not a stream', () => {
  it.each([
    // As two generated inputs found it: a reference to a number the file does not define, and one to a null object.
    ['a reference to an object the file does not define', '8 0 R', []],
    ['a reference to a null object', '7 0 R', [{ num: 7, body: 'null' }]],
    ['a reference to a dictionary', '7 0 R', [{ num: 7, body: '<< /Length 0 >>' }]],
    ['a number', '12', []],
    ['a name', '/Contents', []],
    ['a direct dictionary', '<< /Length 0 >>', []],
    ['an array holding a reference to nothing', '[6 0 R 8 0 R]', []],
    ['an array holding a null', '[6 0 R null]', []],
    ['an array holding a reference to a null object', '[7 0 R 6 0 R]', [{ num: 7, body: 'null' }]],
    ['an array holding a number', '[6 0 R 0]', []],
    ['an array by reference holding a reference to nothing', '7 0 R', [{ num: 7, body: '[6 0 R 8 0 R]' }]],
  ] as [string, string, PdfObject[]][])('%s is refused, with the page', async (name, contents, extra) => {
    await refused(name, twoPages(contents, extra));
  });

  it.each([
    ['no /Contents', undefined, []],
    ['a direct null, read as no /Contents', 'null', []],
    ['an empty array', '[]', []],
    ['a reference to an empty array', '7 0 R', [{ num: 7, body: '[]' }]],
    ['an array of streams', '[6 0 R 6 0 R]', []],
    ['an array by reference of streams', '7 0 R', [{ num: 7, body: '[6 0 R]' }]],
  ] as [string, string | undefined, PdfObject[]][])('%s is stamped', async (_name, contents, extra) => {
    expect((await stamp(twoPages(contents, extra), TEXT)).report.pages).toBe(2);
  });
});

describe('a page whose /Parent finds an inherited value the listing node lacks, or lacks one it finds', () => {
  // As a generated input found it: a /CropBox on the node listing the page only, the page's /Parent naming another.
  const tree = (listing: string, parent: string): Uint8Array =>
    buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> ${listing} >>` },
        { num: 3, body: '<< /Type /Page /Parent 9 0 R /Contents 6 0 R >>' },
        FONT,
        TEXT_STREAM,
        { num: 9, body: `<< /Type /Pages /Kids [] /Count 0 /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> ${parent} >>` },
      ],
    });

  it.each(['CropBox [10 10 290 190]', 'Rotate 90'])('/%s on one path only is refused, on both alike stamped', async (entry) => {
    for (const input of [tree(`/${entry}`, ''), tree('', `/${entry}`)]) {
      const e = await expectCode(stamp(input, TEXT), 'DAMAGED');
      expect(e.details).toEqual({ reason: PAGE_TREE_REASONS.parent, page: 1 });
    }
    expect((await stamp(tree(`/${entry}`, `/${entry}`), TEXT)).report.pages).toBe(1);
  });
});
