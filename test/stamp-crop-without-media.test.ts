// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page without a usable /MediaBox is drawn at the size every reader defaults to (612 by 792), and the stamp writes
// that box on the page. Beside a usable /CropBox, readers do not agree on the page's size (some take the crop box,
// some the default), and the box the stamp writes would bring in a crop box some readers ignored: such a page is
// refused.

import { stamp } from '../src/index.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { buildPdf } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';

/** Two pages (3 and 5) under node 2; `node`, `first` and `second` go into the node and the pages. */
function twoPages(node: string, first: string, second = '/MediaBox [0 0 300 300]'): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 ${node} >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R ${first} /Resources 6 0 R /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (one) Tj ET' },
      { num: 5, body: `<< /Type /Page /Parent 2 0 R ${second} /Resources 6 0 R /Contents 4 0 R >>` },
      { num: 6, body: '<< /Font << /F1 7 0 R >> >>' },
      { num: 7, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
  });
}

const refused = async (input: Uint8Array, page: number): Promise<void> => {
  const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
  expect(e.details).toEqual({ reason: PAGE_TREE_REASONS.cropWithoutMedia, page });
};

test('a page with a /CropBox and no /MediaBox is DAMAGED, with its page number', async () => {
  await refused(twoPages('', '/MediaBox [0 0 300 300]', '/CropBox [0 0 200 200]'), 2);
});

test('a /CropBox inherited from a node, with no /MediaBox anywhere, is DAMAGED', async () => {
  await refused(twoPages('/CropBox [0 0 200 200]', ''), 1);
});

test('a /MediaBox that is not usable (no area, not four numbers) beside a /CropBox is DAMAGED', async () => {
  await refused(twoPages('', '/MediaBox [0 0 0 0] /CropBox [0 0 200 200]'), 1);
  await refused(twoPages('', '/MediaBox [0 0 300] /CropBox [0 0 200 200]'), 1);
});

test('without a usable /CropBox, a page without a /MediaBox is stamped at the default size', async () => {
  for (const crop of ['', '/CropBox [0 0 0 0]', '/CropBox null']) {
    const input = twoPages('', crop);
    const { bytes, report } = await stamp(input, { text: T });
    expect(report.pages, crop).toBe(2);
    expect(bytes.length).toBeGreaterThan(input.length);
  }
});

test('a /CropBox beside a usable /MediaBox, own or inherited, is stamped', async () => {
  const { report } = await stamp(twoPages('/MediaBox [0 0 300 300]', '/CropBox [0 0 200 200]', ''), { text: T });
  expect(report.pages).toBe(2);
});

test('the reason is the documented text', () => {
  expect(PAGE_TREE_REASONS.cropWithoutMedia).toBe('a page with a /CropBox but no usable /MediaBox');
});
