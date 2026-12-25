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

describe('a /Parent chain is followed for at most 255 links', () => {
  // The page's /Parent leads into a chain of `links` nodes outside the tree; the last holds the listing node's values
  // and `extra`. The page is `links` links from the chain's end.
  const chain = (links: number, extra: string): Uint8Array => {
    const objects: PdfObject[] = [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> >>' },
      { num: 3, body: '<< /Type /Page /Parent 100 0 R /Contents 6 0 R >>' },
      FONT,
      TEXT_STREAM,
    ];
    for (let i = 0; i < links; i += 1) {
      objects.push({ num: 100 + i, body: i < links - 1 ? `<< /Type /Pages /Parent ${101 + i} 0 R >>` : `<< /Type /Pages /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> ${extra} >>` });
    }
    return buildPdf({ objects });
  };
  const parentRefused = async (name: string, input: Uint8Array): Promise<void> => {
    const e = await expectCode(stamp(input, TEXT), 'DAMAGED');
    expect(e.details, name).toEqual({ reason: PAGE_TREE_REASONS.parent, page: 1 });
  };

  it('within 255 links the values are compared: a differing one refused, equal ones stamped', async () => {
    for (const links of [254, 255]) {
      await parentRefused(`${links}, /Rotate 90 at the end`, chain(links, '/Rotate 90'));
      expect((await stamp(chain(links, ''), TEXT)).report.pages, `${links}, equal`).toBe(1);
    }
  });

  it('past 255 links with a key not yet found, the page is refused, whatever the values further up', async () => {
    for (const links of [256, 300]) await parentRefused(`${links}, /Rotate 90 at the end`, chain(links, '/Rotate 90'));
    // Equal values on both paths too: it is the length that refuses, not a difference.
    await parentRefused('256, equal', chain(256, ''));
  });

  it('a long chain whose first nodes give all four keys is compared within the cap', async () => {
    // The first node of the chain holds the four values; the chain goes on for 300 more links.
    const all = '/MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /CropBox [0 0 300 200] /Rotate 0';
    const objects: PdfObject[] = [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 ${all} >>` },
      { num: 3, body: '<< /Type /Page /Parent 100 0 R /Contents 6 0 R >>' },
      FONT,
      TEXT_STREAM,
    ];
    for (let i = 0; i < 301; i += 1) objects.push({ num: 100 + i, body: i === 0 ? `<< /Type /Pages /Parent 101 0 R ${all} >>` : i < 300 ? `<< /Type /Pages /Parent ${101 + i} 0 R >>` : '<< /Type /Pages >>' });
    expect((await stamp(buildPdf({ objects }), TEXT)).report.pages).toBe(1);
  });

  it('an honest tree 255 links deep is stamped; 256 links deep, with its values on the root, refused', async () => {
    // Node k holds node k + 1, the last node the page; every /Parent names the node that lists it.
    const deep = (links: number): Uint8Array => {
      const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 100 0 R >>' }, FONT, TEXT_STREAM];
      for (let k = 0; k < links; k += 1) {
        const num = 100 + k;
        const kid = k < links - 1 ? num + 1 : 3;
        objects.push({ num, body: `<< /Type /Pages /Kids [${kid} 0 R] /Count 1${k === 0 ? ' /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >>' : ` /Parent ${num - 1} 0 R`} >>` });
      }
      objects.push({ num: 3, body: `<< /Type /Page /Parent ${100 + links - 1} 0 R /Contents 6 0 R >>` });
      return buildPdf({ objects });
    };
    expect((await stamp(deep(255), TEXT)).report.pages).toBe(1);
    await parentRefused('256 deep', deep(256));
  });
});
