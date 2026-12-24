// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The stamp's new objects take the first numbers above the file's own highest that the file neither defines nor
// refers to: a reference to an object the file does not define must not come to resolve to the stamp's font or
// contents, and the numbers stay near the file's own, where every reader (qpdf too) reads them.

import { stamp } from '../src/index.ts';
import { buildPdf, text } from './support/build.ts';
import { availableReaders, extractText } from './support/readers.ts';
import { expectCode, hasTool, withTempDir } from './support/tools.ts';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

/** The object numbers defined after the input's own bytes, page 3's new version aside. */
function newNumbers(input: Uint8Array, out: Uint8Array): number[] {
  const tail = text(out.subarray(input.length));
  return [...tail.matchAll(/(?:^|\n)(\d+) 0 obj\n/g)].map((m) => Number(m[1])).filter((n) => n !== 3);
}

/** qpdf --check is clean (exit 0, no warning) and every reader extracts the stamp; skipped for a tool not installed. */
async function readersAgree(out: Uint8Array): Promise<void> {
  if (hasTool('qpdf')) {
    const r = withTempDir((dir) => {
      const file = join(dir, 'out.pdf');
      writeFileSync(file, out);
      return spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/WARNING/);
  }
  for (const tool of availableReaders()) expect((await extractText(tool, out))[0], tool).toContain(T);
}

test('a referenced number the file does not define is skipped, not taken', async () => {
  const input = withReference('9 0 R');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(added.length).toBeGreaterThan(0);
  expect(Math.min(...added)).toBe(5);
  expect(added).not.toContain(9);
  // The page's own reference still leads to no object.
  expect(text(bytes)).not.toMatch(/(?:^|\n)9 0 obj/);
});

test('a reference just above the highest number is skipped; qpdf and the readers read the stamp', async () => {
  const input = withReference('5 0 R');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(Math.min(...added)).toBe(6);
  expect(added).not.toContain(5);
  await readersAgree(bytes);
});

test('a dense run of references above the highest number is passed over', async () => {
  const run20 = Array.from({ length: 20 }, (_, i) => `${5 + i} 0 R`).join(' ');
  const input = withReference('5 0 R', `/Extra [${run20}]`);
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(Math.min(...added)).toBe(25);
  await readersAgree(bytes);
});

test('a reference to 8388000 0 R leaves the numbers near the file\'s own', async () => {
  const input = withReference('5 0 R', '/Extra 8388000 0 R');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(Math.min(...added)).toBe(6);
  expect(Math.max(...added)).toBeLessThan(40);
  await readersAgree(bytes);
});

test('a reference anywhere in the file counts, not only on the page', async () => {
  const input = withReference('5 0 R', '/Extra << /Deep [ 1 2 << /Ref 6 0 R >> ] >>');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(Math.min(...added)).toBe(7);
  expect(added).not.toContain(6);
});

test('a reference inside an object stream counts', async () => {
  const input = buildPdf({
    xref: 'stream',
    objects: [
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: content },
    ],
    objectStreams: [{ num: 6, members: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Extra 8 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    ] }],
  });
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(added).not.toContain(8);
  expect(Math.min(...added)).toBeGreaterThan(6);
});

test('references packed densely above the highest number end the search at maxObjects (LIMIT_EXCEEDED)', async () => {
  // Every number from 5 to 1,004 referenced: with maxObjects 1,000 no free number is left within reach.
  const dense = Array.from({ length: 1000 }, (_, i) => `${5 + i} 0 R`).join(' ');
  const input = withReference('5 0 R', `/Extra [${dense}]`);
  const error = await expectCode(stamp(input, { text: T, limits: { maxObjects: 1000 } }), 'LIMIT_EXCEEDED');
  expect(error.details).toMatchObject({ limit: 'maxObjects', value: 1000 });
  // With the default limit the search passes the run.
  const { bytes } = await stamp(input, { text: T });
  expect(Math.min(...newNumbers(input, bytes))).toBe(1005);
});
