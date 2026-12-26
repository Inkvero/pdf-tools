// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page, or a node of the page tree above it, whose object is of syntax readers read differently (a key that is not
// a name, a byte some readers end the object at) would be written again as this reading reads it, which some readers
// never did: the stamp refuses it, as it refuses such resources.

import { stamp } from '../src/index.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { buildPdf, latin1, text } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';
const PAGE = '/Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources 6 0 R /Pad 0';

/** Two pages (objects 3 and 5) under the root node 2. */
function twoPages(): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 /Pad 0 >>' },
      { num: 3, body: `<< ${PAGE} /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (one) Tj ET' },
      { num: 5, body: `<< ${PAGE} /Contents 7 0 R >>` },
      { num: 6, body: '<< /Font << /F1 8 0 R >> >>' },
      { num: 7, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (two) Tj ET' },
      { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
  });
}

/** `bytes` with the first `/Pad 0` after `after` replaced by `to`, of the same length (so the offsets hold). */
function patch(bytes: Uint8Array, after: string, to: string): Uint8Array {
  const t = text(bytes);
  const at = t.indexOf('/Pad 0', t.indexOf(after));
  if (t.indexOf(after) < 0 || at < 0 || to.length !== 6) throw new Error('bad patch');
  return latin1(t.slice(0, at) + to + t.slice(at + 6));
}

const refused = async (input: Uint8Array, page: number): Promise<void> => {
  const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
  expect(e.details).toEqual({ reason: PAGE_TREE_REASONS.irregular, page });
};

test('a page with a key that is not a name is DAMAGED, with its page number', async () => {
  await refused(patch(twoPages(), '5 0 obj', '(k) 10'), 2);
});

test('a page with a byte above 127 before a key is DAMAGED', async () => {
  await refused(patch(twoPages(), '3 0 obj', '\xa2/P 0 '), 1);
});

test('a page tree node of syntax readers read differently is DAMAGED at its first page', async () => {
  await refused(patch(twoPages(), '2 0 obj', '(k) 10'), 1);
});

test('a page written directly in the /Kids of such a node is DAMAGED', async () => {
  const input = buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [<< ${PAGE} /Contents 4 0 R >>] /Count 1 (k) 1 >>` },
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (one) Tj ET' },
      { num: 6, body: '<< /Font << /F1 8 0 R >> >>' },
      { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
  });
  await refused(input, 1);
});

test('a regular page held in an object stream of syntax readers read differently is DAMAGED', async () => {
  const input = (extra: string | undefined): Uint8Array => buildPdf({
    xref: 'stream',
    objects: [
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 200 Td (one) Tj ET' },
      { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
    objectStreams: [{ num: 9, ...(extra ? { extra } : {}), members: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< ${PAGE} /Contents 4 0 R >>` },
      { num: 6, body: '<< /Font << /F1 8 0 R >> >>' },
    ] }],
  });
  // The page's own syntax is read alike; only the object stream's dictionary has a key that is not a name.
  await refused(input('(k) 1'), 1);
  const { report } = await stamp(input(undefined), { text: T });
  expect(report.pages).toBe(1);
});

test('the same file with every object read alike is stamped', async () => {
  const input = twoPages();
  const { bytes, report } = await stamp(input, { text: T });
  expect(report.pages).toBe(2);
  expect(bytes.length).toBeGreaterThan(input.length);
});

test('the reason is the documented text', () => {
  expect(PAGE_TREE_REASONS.irregular).toBe('a page that readers read differently');
});
