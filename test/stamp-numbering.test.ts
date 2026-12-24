// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The stamp's new objects take numbers above every number the file defines or refers to: a reference to an object
// the file does not define must not come to resolve to the stamp's font or contents.

import { stamp } from '../src/index.ts';
import { buildPdf, text } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';
const content = 'BT /F1 12 Tf 72 720 Td (Page one) Tj ET';

/** One page whose resources name a font `fontRef` the file may not define; `extra` goes into the catalog. */
function withReference(fontRef: string, extra = ''): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${extra} >>` },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontRef} >> >> /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: content },
    ],
  });
}

/** The object numbers defined after the input's own bytes. */
function newNumbers(input: Uint8Array, out: Uint8Array): number[] {
  const tail = text(out.subarray(input.length));
  return [...tail.matchAll(/(?:^|\n)(\d+) 0 obj\n/g)].map((m) => Number(m[1]));
}

test('the new objects are numbered above a referenced object the file does not define', async () => {
  const input = withReference('9 0 R');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes).filter((n) => n !== 3);
  expect(added.length).toBeGreaterThan(0);
  expect(Math.min(...added)).toBe(10);
  // The page's own reference still leads to no object.
  expect(text(bytes)).not.toMatch(/(?:^|\n)9 0 obj/);
});

test('a reference anywhere in the file counts, not only on the page', async () => {
  const input = withReference('5 0 R', '/Extra << /Deep [ 1 2 << /Ref 40 0 R >> ] >>');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes).filter((n) => n !== 3);
  expect(Math.min(...added)).toBe(41);
});

test('a reference inside an object stream counts', async () => {
  const input = buildPdf({
    xref: 'stream',
    objects: [
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: content },
    ],
    objectStreams: [{ num: 6, members: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Extra 77 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    ] }],
  });
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes).filter((n) => n !== 3);
  expect(Math.min(...added)).toBeGreaterThanOrEqual(78);
});

test('new numbers more than maxObjects above the file\'s own, or past 8,388,607, are LIMIT_EXCEEDED (maxObjects)', async () => {
  // 200,000 above the highest number defined: within the default maxObjects (250,000).
  const near = withReference('5 0 R', '/Extra 200000 0 R');
  const { bytes } = await stamp(near, { text: T });
  expect(Math.min(...newNumbers(near, bytes).filter((n) => n !== 3))).toBe(200001);
  // 300,000 above: past it.
  const far = withReference('5 0 R', '/Extra 300000 0 R');
  const error = await expectCode(stamp(far, { text: T }), 'LIMIT_EXCEEDED');
  expect(error.details).toMatchObject({ limit: 'maxObjects', value: 250000 });
  // A lower maxObjects lowers the bound with it.
  await expectCode(stamp(near, { text: T, limits: { maxObjects: 100000 } }), 'LIMIT_EXCEEDED');
  // Past the largest object number readers accept, whatever the limit.
  const past = withReference('5 0 R', '/Extra 8388600 0 R');
  await expectCode(stamp(past, { text: T, limits: { maxObjects: 9000000 } }), 'LIMIT_EXCEEDED');
});
