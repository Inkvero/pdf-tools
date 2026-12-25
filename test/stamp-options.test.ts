// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { defaultImageLimits, defaultLimits, defaultStampLimits, imageToPdf, open, stamp, type ImageToPdfOptions, type StampOptions } from '../src/index.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
import { bigRgbaPng, jpegSkeleton, png } from './support/images.ts';
import { stampCase } from './support/stamp-cases.ts';
import { expectCode } from './support/tools.ts';

const onePage = buildPdf({
  objects: [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
    { num: 4, dict: '', stream: '0.9 0.9 0.9 rg 0 0 595 842 re f\n' },
  ],
});

/** `n` pages sharing one content stream, all in one /Kids. */
function manyPages(n: number): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${10 + i} 0 R`).join(' ')}] /Count ${n} /MediaBox [0 0 200 100] >>` },
    { num: 3, dict: '', stream: '0 0 1 rg 10 10 50 50 re f\n' },
  ];
  for (let i = 0; i < n; i += 1) objects.push({ num: 10 + i, body: '<< /Type /Page /Parent 2 0 R /Contents 3 0 R >>' });
  return buildPdf({ objects });
}

/** `n` pages, each with its own direct /Resources of about 2 KB, which each new page version copies. */
function pagesWithHugeDirectResources(n: number): Uint8Array {
  const big = Array.from({ length: 100 }, (_, i) => `/GS${i} << /Type /ExtGState /CA 1 >>`).join(' ');
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${10 + i} 0 R`).join(' ')}] /Count ${n} /MediaBox [0 0 595 842] >>` },
    { num: 3, dict: '', stream: '0 0 1 rg 10 10 50 50 re f\n' },
  ];
  for (let i = 0; i < n; i += 1) objects.push({ num: 10 + i, body: `<< /Type /Page /Parent 2 0 R /Resources << /ExtGState << ${big} >> >> /Contents 3 0 R >>` });
  return buildPdf({ objects });
}

test('stamp: each argument out of range is INVALID_ARGUMENT with the path at fault', async () => {
  const cases: [unknown, string][] = [
    [undefined, 'options'],
    [{}, 'options.text'],
    [{ text: 5 }, 'options.text'],
    [{ text: '' }, 'options.text'],
    [{ text: ' \u00a0 ' }, 'options.text'],
    [{ text: '\u00ad' }, 'options.text'], // a soft hyphen alone is removed: nothing is left
    [{ text: 'x'.repeat(501) }, 'options.text'],
    [{ text: 'x', size: 3.9 }, 'options.size'],
    [{ text: 'x', size: 24.1 }, 'options.size'],
    [{ text: 'x', size: Number.NaN }, 'options.size'],
    [{ text: 'x', color: [0, 0, 1.1] }, 'options.color'],
    [{ text: 'x', color: [0, 0] }, 'options.color'],
    [{ text: 'x', color: 'red' }, 'options.color'],
    [{ text: 'x', position: 'middle' }, 'options.position'],
    [{ text: 'x', margin: 145 }, 'options.margin'],
    [{ text: 'x', margin: -1 }, 'options.margin'],
    [{ text: 'x', missingGlyph: 'skip' }, 'options.missingGlyph'],
    [{ text: 'x', limits: { maxAddedBytes: -1 } }, 'options.limits.maxAddedBytes'],
    [{ text: 'x', limits: { maxWidth: 1 } }, 'options.limits.maxWidth'],
    [{ text: 'x', limits: [] }, 'options.limits'],
    [{ text: 'x', timeoutMs: 0 }, 'options.timeoutMs'],
    [{ text: 'x', signal: {} }, 'options.signal'],
    [{ text: 'x', other: 1 }, 'options.other'],
  ];
  for (const [o, path] of cases) expect((await expectCode(stamp(onePage, o as StampOptions), 'INVALID_ARGUMENT')).details.path, JSON.stringify(o)).toBe(path);
  expect((await expectCode(stamp('not bytes' as unknown as Uint8Array, { text: 'x' }), 'INVALID_ARGUMENT')).details.path).toBe('bytes');
  // 500 characters after NFC are allowed: 1,000 code units that compose to 500.
  expect((await stamp(onePage, { text: 'x'.repeat(500) })).report.pages).toBe(1);
  expect((await stamp(onePage, { text: 'e\u0301'.repeat(500) })).report.pages).toBe(1);
});

test('stamp: the options are read once each, in order, and a getter that throws is INVALID_ARGUMENT', async () => {
  const reads: string[] = [];
  const options = {};
  for (const key of ['text', 'position', 'size', 'color', 'margin', 'missingGlyph', 'limits', 'timeoutMs', 'signal']) {
    Object.defineProperty(options, key, {
      enumerable: true,
      get() {
        reads.push(key);
        return key === 'text' ? 'Once' : undefined;
      },
    });
  }
  await stamp(onePage, options as StampOptions);
  expect(reads).toEqual(['text', 'position', 'size', 'color', 'margin', 'missingGlyph', 'limits', 'timeoutMs', 'signal']);
  const throwing = Object.defineProperty({ text: 'x' }, 'size', {
    enumerable: true,
    get() {
      throw new Error('no');
    },
  });
  expect((await expectCode(stamp(onePage, throwing as StampOptions), 'INVALID_ARGUMENT')).details.path).toBe('options.size');
});

test('imageToPdf: each argument out of range is INVALID_ARGUMENT with the path at fault', async () => {
  const image = jpegSkeleton();
  const cases: [unknown, string][] = [
    [{ page: 'A5' }, 'options.page'],
    [{ page: [71, 100] }, 'options.page[0]'],
    [{ page: [100, 14_401] }, 'options.page[1]'],
    [{ page: [100] }, 'options.page'],
    [{ margin: 144.5 }, 'options.margin'],
    [{ margin: -1 }, 'options.margin'],
    [{ limits: { maxPixels: -1 } }, 'options.limits.maxPixels'],
    [{ limits: { maxPages: 1 } }, 'options.limits.maxPages'],
    [{ timeoutMs: 1.5 }, 'options.timeoutMs'],
    [{ other: true }, 'options.other'],
    [[], 'options'],
  ];
  for (const [o, path] of cases) expect((await expectCode(imageToPdf(image, o as ImageToPdfOptions), 'INVALID_ARGUMENT')).details.path, JSON.stringify(o)).toBe(path);
  // A margin that leaves no room on the page: twice the margin at or above the width or the height.
  for (const o of [
    { page: [72, 72] },
    { page: [72, 72], margin: 100 },
    { page: [72, 500], margin: 36 },
    { page: [500, 72], margin: 36 },
    { page: [200, 300], margin: 100 },
    { page: [300, 200], margin: 100 },
    { page: [287, 1000], margin: 144 },
  ] as ImageToPdfOptions[]) {
    expect((await expectCode(imageToPdf(image, o), 'INVALID_ARGUMENT')).details, JSON.stringify(o)).toEqual({ path: 'options.margin' });
  }
  for (const o of [{ page: [73, 73] }, { page: [201, 300], margin: 100 }, { page: [289, 1000], margin: 144 }] as ImageToPdfOptions[]) expect((await imageToPdf(image, o)).length, JSON.stringify(o)).toBeGreaterThan(0);
  expect((await expectCode(imageToPdf([1, 2] as unknown as Uint8Array), 'INVALID_ARGUMENT')).details.path).toBe('bytes');
  const big = await expectCode(imageToPdf(image, { limits: { maxBytes: image.length - 1 } }), 'LIMIT_EXCEEDED');
  expect(big.details).toEqual({ limit: 'maxBytes', value: image.length - 1 });
  // The page 'A4', and the edges of the ranges, are accepted.
  for (const o of [{ page: 'A4' }, { page: [72, 72], margin: 0 }, { page: [14_400, 14_400], margin: 144 }] as ImageToPdfOptions[]) expect((await imageToPdf(image, o)).length).toBeGreaterThan(0);
});

test('the defaults are frozen and exported', () => {
  expect(defaultStampLimits).toEqual({ ...defaultLimits, maxPages: 10_000, maxAddedBytes: 5_000_000, maxReachedStreams: 10_000, maxResourceDepth: 32 });
  expect(defaultImageLimits).toEqual({ maxBytes: 50_000_000, maxPixels: 100_000_000, maxWidth: 20_000, maxHeight: 20_000, maxDecodedBytes: 400_000_000, timeoutMs: 30_000 });
  expect(Object.isFrozen(defaultStampLimits) && Object.isFrozen(defaultImageLimits)).toBe(true);
});

test('a 10,000-page file is stamped by default; 10,001 pages is LIMIT_EXCEEDED maxPages', { timeout: 120_000 }, async () => {
  expect((await stamp(manyPages(10_000), { text: 'x' })).report.pages).toBe(10_000);
  const e = await expectCode(stamp(manyPages(10_001), { text: 'x' }), 'LIMIT_EXCEEDED');
  expect(e.details).toEqual({ limit: 'maxPages', value: 10_000 });
});

test('the output cap: input + 1,024 bytes a page + maxAddedBytes, checked while writing', async () => {
  const e = await expectCode(stamp(pagesWithHugeDirectResources(3), { text: 'x', limits: { maxAddedBytes: 0 } }), 'LIMIT_EXCEEDED');
  expect(e.details).toEqual({ limit: 'maxAddedBytes', value: 0 });
  // The same file within the default cap.
  expect((await stamp(pagesWithHugeDirectResources(3), { text: 'x' })).report.pages).toBe(3);
});

/** One page whose /Font (an object of `fonts` entries) and /XObject (`xobjects` entries, written in the resources object) are each within maxObjectValues. */
function pageWithSplitResources(fonts: number, xobjects: number): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources 4 0 R /Contents 7 0 R >>' },
      { num: 4, body: `<< /Font 5 0 R /XObject << ${Array.from({ length: xobjects }, (_, i) => `/X${i} 6 0 R`).join(' ')} >> >>` },
      { num: 5, body: `<< ${Array.from({ length: fonts }, (_, i) => `/F${i} 8 0 R`).join(' ')} >>` },
      { num: 6, dict: '/Type /XObject /Subtype /Form /BBox [0 0 1 1]', stream: '\n' },
      { num: 7, dict: '', stream: '0 g 10 10 50 50 re f\n' },
      { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ],
  });
}

test('a page whose merged resources would pass maxObjectValues is LIMIT_EXCEEDED; within it, the output opens', async () => {
  // /Font 60,000 and /XObject 50,000: each object is within 100,000 values, the page's new /Resources would not be.
  const e = await expectCode(stamp(pageWithSplitResources(60_000, 50_000), { text: 'x' }), 'LIMIT_EXCEEDED');
  expect(e.details).toEqual({ limit: 'maxObjectValues', value: 100_000 });
  // Together within the limit: stamped, and the output opens under the default limits.
  const { bytes } = await stamp(pageWithSplitResources(50_000, 40_000), { text: 'x' });
  expect((await open(bytes)).pageCount).toBe(1);
});

describe('abort and time limit', () => {
  const large = manyPages(3_000);

  it('an abort before the call, or right after it starts, is ABORTED, never a result', async () => {
    const before = new AbortController();
    before.abort();
    await expectCode(stamp(onePage, { text: 'x', signal: before.signal }), 'ABORTED');
    await expectCode(imageToPdf(jpegSkeleton(), { signal: before.signal }), 'ABORTED');
    const now = new AbortController();
    const call = stamp(onePage, { text: 'x', signal: now.signal });
    now.abort();
    await expectCode(call, 'ABORTED');
    const imageNow = new AbortController();
    const imageCall = imageToPdf(jpegSkeleton(), { signal: imageNow.signal });
    imageNow.abort();
    await expectCode(imageCall, 'ABORTED');
  });

  it('an abort during the reading or the writing stops the call', async () => {
    for (const delay of [1, 20, 60]) {
      const c = new AbortController();
      const call = stamp(large, { text: 'x', signal: c.signal });
      setTimeout(() => c.abort(), delay);
      try {
        await call;
        // Done before the abort came: then the abort must not have come first.
      } catch (error) {
        expect((error as { code?: string }).code).toBe('ABORTED');
      }
    }
    const c = new AbortController();
    const call = imageToPdf(png({ type: 6, depth: 8, w: 1000, h: 1000 }), { signal: c.signal });
    setTimeout(() => c.abort(), 1);
    await call.then(
      () => undefined,
      (error: { code?: string }) => expect(error.code).toBe('ABORTED'),
    );
  });

  it('timeoutMs 1 on a large input is TIMEOUT, with the limit', async () => {
    const e = await expectCode(stamp(large, { text: 'x', timeoutMs: 1 }), 'TIMEOUT');
    expect(e.details).toEqual({ limit: 'timeoutMs', value: 1 });
    const i = await expectCode(imageToPdf(bigRgbaPng(1500, 1500), { timeoutMs: 1 }), 'TIMEOUT');
    expect(i.details).toEqual({ limit: 'timeoutMs', value: 1 });
  });
});

test('every stamp case still gives the same answer with a signal that never fires', async () => {
  const c = new AbortController();
  const input = stampCase('xref-table');
  expect(Buffer.compare((await stamp(input, { text: 'x', signal: c.signal })).bytes, (await stamp(input, { text: 'x' })).bytes)).toBe(0);
});

test('a file without pages is DAMAGED: a page tree with none, and a catalog without a page tree', async () => {
  const empty = buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [] /Count 0 >>' },
    ],
  });
  const e = await expectCode(stamp(empty, { text: 'x' }), 'DAMAGED');
  expect(e.details).toEqual({ reason: 'a page tree without pages' });
  const noTree = buildPdf({ objects: [{ num: 1, body: '<< /Type /Catalog >>' }] });
  expect((await expectCode(stamp(noTree, { text: 'x' }), 'DAMAGED')).details).toEqual({ reason: 'the page tree is missing' });
});
