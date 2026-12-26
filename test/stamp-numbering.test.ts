// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The stamp's new objects take the first numbers above the file's own highest that the file neither defines nor
// refers to: a reference to an object the file does not define must not come to resolve to the stamp's font or
// contents, and the numbers stay near the file's own, where every reader (qpdf too) reads them.

import { stamp } from '../src/index.ts';
import { buildPdf, text } from './support/build.ts';
import { SOUND_REPAIR_KINDS } from './support/repair-kinds.ts';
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

/** qpdf's warnings for `bytes` (it must read the file), file name and numbers taken out; empty when qpdf is not installed. */
function qpdfWarnings(bytes: Uint8Array): string[] {
  if (!hasTool('qpdf')) return [];
  return withTempDir((dir) => {
    const file = join(dir, 'f.pdf');
    writeFileSync(file, bytes);
    const r = spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
    expect(r.status, `${r.stdout}${r.stderr}`).not.toBe(2);
    // Numbers aside: "reported number of objects (65535) is not one plus the highest object number (4)" stays one warning.
    return `${r.stdout}${r.stderr}`.split('\n').filter((l) => /WARNING/.test(l)).map((l) => l.replace(file, 'f').replace(/\d+/g, 'N'));
  });
}

/** qpdf finds every object the update defines (none read as null because its number is far above the file's). */
function qpdfFindsNew(input: Uint8Array, out: Uint8Array): void {
  if (!hasTool('qpdf')) return;
  const nums = [...text(out.subarray(input.length)).matchAll(/(?:^|\n)(\d+) 0 obj\n/g)].map((m) => Number(m[1]));
  withTempDir((dir) => {
    const file = join(dir, 'out.pdf');
    writeFileSync(file, out);
    for (const n of nums) {
      const r = spawnSync('qpdf', [`--show-object=${n}`, file], { encoding: 'utf8' });
      expect(r.status, `${n}: ${r.stderr}`).not.toBe(2);
      expect(r.stdout.trim(), `object ${n}`).not.toBe('null');
    }
  });
}

/** qpdf reads the stamped file with no warning it did not give for the input, finds every new object, and every reader extracts the stamp. */
async function stampFound(input: Uint8Array, out: Uint8Array): Promise<void> {
  const before = new Set(qpdfWarnings(input));
  for (const w of qpdfWarnings(out)) expect(before.has(w), w).toBe(true);
  qpdfFindsNew(input, out);
  for (const tool of availableReaders()) expect((await extractText(tool, out))[0], tool).toContain(T);
}

/** The /Size of the update's trailer, or of its cross-reference stream. */
const sizeOf = (input: Uint8Array, out: Uint8Array): number => Number([...text(out.subarray(input.length)).matchAll(/\/Size (\d+)/g)].at(-1)![1]);

test('a trailer /Size far above the objects does not move the numbers; /Size is kept', async () => {
  const input = new Uint8Array(Buffer.from(text(withReference('6 0 R')).replace(/\/Size \d+/, '/Size 65535'), 'latin1'));
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  // Objects 1 to 4 and a reference to 6: the new objects take 5, then 7 on, as they would with /Size 5.
  expect(Math.min(...added)).toBe(5);
  expect(added).not.toContain(6);
  expect(Math.max(...added)).toBeLessThan(40);
  expect(sizeOf(input, bytes)).toBe(65535);
  await stampFound(input, bytes);
});

test('stale in-use entries above the highest object (no object, no reference) may be taken by the update', async () => {
  // Objects 1 to 4 and 6; entries 5, 7 and 8 in use at offset 0, where %PDF- stands; /Size 9.
  const input = SOUND_REPAIR_KINDS['unused-entries-at-zero']();
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(Math.min(...added)).toBe(7);
  expect(sizeOf(input, bytes)).toBe(Math.max(9, Math.max(...added) + 1));
  await stampFound(input, bytes);
});

test('a cross-reference stream whose /Size runs far past the objects: numbers near the objects, /Size kept', async () => {
  const built = text(buildPdf({
    xref: 'stream',
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: content },
    ],
  }));
  // The stream lists its rows under /Index, so that only /Size runs past them.
  const input = new Uint8Array(Buffer.from(built.replace(/(\/Type \/XRef )\/Size (\d+)/, '$1/Size 65535 /Index [0 $2]'), 'latin1'));
  expect(text(input)).toContain('/Size 65535');
  const { bytes } = await stamp(input, { text: T });
  const added = newNumbers(input, bytes);
  expect(Math.max(...added)).toBeLessThan(40);
  expect(sizeOf(input, bytes)).toBe(65535);
  await stampFound(input, bytes);
});
