// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A /Kids entry that leads to a dictionary not typed for its place (a page without /Type /Page, a node between the
// root and a page without /Type /Pages; a missing /Type counts) is taken for a page or a node by some readers and
// skipped by others: the stamp refuses it. The root of the tree is not a /Kids entry and is not looked at.

import { stamp } from '../src/index.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { buildPdf } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';
const PAGE = '/MediaBox [0 0 300 300] /Resources 6 0 R /Contents 4 0 R';

/** Root 2 over node 8 over pages 3 and 5; the given texts stand for each one's /Type. */
function tree(types: { root?: string; node?: string; first?: string; second?: string } = {}): Uint8Array {
  const { root = '/Type /Pages', node = '/Type /Pages', first = '/Type /Page', second = '/Type /Page' } = types;
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< ${root} /Kids [8 0 R] /Count 2 >>` },
      { num: 8, body: `<< ${node} /Parent 2 0 R /Kids [3 0 R 5 0 R] /Count 2 >>` },
      { num: 3, body: `<< ${first} /Parent 8 0 R ${PAGE} >>` },
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (one) Tj ET' },
      { num: 5, body: `<< ${second} /Parent 8 0 R ${PAGE} >>` },
      { num: 6, body: '<< /Font << /F1 7 0 R >> >>' },
      { num: 7, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
  });
}

const refused = async (input: Uint8Array, page: number): Promise<void> => {
  const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
  expect(e.details).toEqual({ reason: PAGE_TREE_REASONS.untyped, page });
};

test('a page without /Type is DAMAGED, with its page number', async () => {
  await refused(tree({ second: '' }), 2);
});

test('a page of another /Type is DAMAGED', async () => {
  await refused(tree({ first: '/Type /Template' }), 1);
  await refused(tree({ first: '/Type (Page)' }), 1);
});

test('a node between the root and the pages without /Type /Pages is DAMAGED at its first page', async () => {
  await refused(tree({ node: '' }), 1);
  await refused(tree({ node: '/Type /Outlines' }), 1);
});

test('a page written directly in /Kids without /Type is DAMAGED', async () => {
  const input = buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [<< ${PAGE} >>] /Count 1 >>` },
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (one) Tj ET' },
      { num: 6, body: '<< /Font << /F1 7 0 R >> >>' },
      { num: 7, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
  });
  await refused(input, 1);
});

test('a root without /Type, with every /Kids entry typed, is stamped', async () => {
  for (const root of ['/Type /Pages', '']) {
    const input = tree({ root });
    const { bytes, report } = await stamp(input, { text: T });
    expect(report.pages, root).toBe(2);
    expect(bytes.length).toBeGreaterThan(input.length);
  }
});

test('the reason is the documented text', () => {
  expect(PAGE_TREE_REASONS.untyped).toBe('a page or page tree node without the /Type its place in the tree requires');
});
