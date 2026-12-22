// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { analyse, type Reading } from '../src/document.ts';
import { DEFAULT_IMAGE_LIMITS, DEFAULT_LIMITS, readArguments } from '../src/options.ts';
import { imageToPdf, inspect } from '../src/index.ts';
import { readJpeg } from '../src/jpeg.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { adobeSegment, decodedUpright, exifSegment, jpeg, jpegSkeleton, orientationEntry, segment, tiff } from './support/images.ts';
import { availableReaders, render } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

const A4W = 595.28;
const A4H = 841.89;

const latin1 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));

/** The file as this library reads it: the reading must need no repair. */
async function readBack(pdf: Uint8Array): Promise<Reading> {
  const snapshot = readArguments(pdf, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  expect(analysis.inspection.structure.repaired).toBe(false);
  return reading as Reading;
}

const nameOf = (v: PdfValue | undefined): string | undefined => (v instanceof PdfName ? v.name : undefined);

/** The page's media box, the image's dictionary and stored data, and the box the content's matrix fills. */
async function pageOf(pdf: Uint8Array): Promise<{ mediaBox: PdfValue; image: PdfDict; data: Uint8Array; matrix: number[]; placed: { x: number; y: number; w: number; h: number } }> {
  const { reader } = await readBack(pdf);
  const page = reader.resolve(new PdfRef(3, 0)) as PdfDict;
  const content = reader.resolve(page.get('Contents')) as PdfDict;
  const text = Buffer.from(content.stream!.data).toString('latin1');
  const m = /^q ((?:-?[\d.]+ ){6})cm \/Im0 Do Q\n$/.exec(text);
  expect(m, text).not.toBeNull();
  const matrix = m![1].trim().split(' ').map(Number);
  const [a, b, c, d, e, f] = matrix;
  const xs = [e, a + e, c + e, a + c + e];
  const ys = [f, b + f, d + f, b + d + f];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const image = reader.resolve(new PdfRef(5, 0)) as PdfDict;
  return { mediaBox: page.get('MediaBox')!, image, data: image.stream!.data, matrix, placed: { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y } };
}

const expectBox = (got: { x: number; y: number; w: number; h: number }, want: { x: number; y: number; w: number; h: number }): void => {
  for (const k of ['x', 'y', 'w', 'h'] as const) expect(got[k], k).toBeCloseTo(want[k], 3);
};

async function orientationOf(file: Uint8Array): Promise<number> {
  const work = new Work({ ...DEFAULT_LIMITS, timeoutMs: 30_000 }, undefined);
  return (await drive(readJpeg(file, DEFAULT_IMAGE_LIMITS, work), work)).orientation;
}

const withExif = (order: 'II' | 'MM', value: number): Uint8Array => jpegSkeleton({ before: [exifSegment(tiff(order, [{ tag: 0x0100, type: 3, count: 1, value: 64 }, orientationEntry(value)]))] });

test('A4 portrait by default, one page, the image scaled down to fit, never up, centred, at the top', async () => {
  const big = await pageOf(await imageToPdf(jpegSkeleton({ width: 4000, height: 3000 })));
  expect(big.mediaBox).toEqual([0, 0, A4W, A4H]);
  const w = A4W - 72;
  expectBox(big.placed, { x: 36, y: A4H - 36 - (w * 3000) / 4000, w, h: (w * 3000) / 4000 });
  // 1 pixel is 1 point; not enlarged.
  const small = await pageOf(await imageToPdf(jpegSkeleton({ width: 100, height: 50 })));
  expectBox(small.placed, { x: (A4W - 100) / 2, y: A4H - 36 - 50, w: 100, h: 50 });
  // A tall image is fitted to the height.
  const tall = await pageOf(await imageToPdf(jpegSkeleton({ width: 1000, height: 4000 })));
  const h = A4H - 72;
  expectBox(tall.placed, { x: (A4W - (h * 1000) / 4000) / 2, y: 36, w: (h * 1000) / 4000, h });
  // A page and margin of one's own.
  const own = await pageOf(await imageToPdf(jpegSkeleton({ width: 400, height: 300 }), { page: [300, 200], margin: 0 }));
  expect(own.mediaBox).toEqual([0, 0, 300, 200]);
  expectBox(own.placed, { x: (300 - (200 * 400) / 300) / 2, y: 0, w: (200 * 400) / 300, h: 200 });
});

test('a turned orientation is laid out in its shown size', async () => {
  const file = jpegSkeleton({ width: 400, height: 100, before: [exifSegment(tiff('II', [orientationEntry(6)]))] });
  expectBox((await pageOf(await imageToPdf(file))).placed, { x: (A4W - 100) / 2, y: A4H - 36 - 400, w: 100, h: 400 });
});

test('the JPEG is passed through byte for byte up to its end, as DCTDecode; bytes after it are dropped', async () => {
  const file = jpegSkeleton();
  const p = await pageOf(await imageToPdf(concat(file, latin1('<html>trailing</html>'))));
  expect(Buffer.compare(p.data, file)).toBe(0);
  expect(nameOf(p.image.get('Filter'))).toBe('DCTDecode');
  expect(p.image.get('Width')).toBe(64);
  expect(p.image.get('Height')).toBe(48);
  expect(p.image.get('BitsPerComponent')).toBe(8);
});

test('kinds: gray is DeviceGray; CMYK with Adobe is DeviceCMYK with an inverted Decode; Adobe transform 0 RGB has ColorTransform 0', async () => {
  const gray = await pageOf(await imageToPdf(jpegSkeleton({ components: 1 })));
  expect(nameOf(gray.image.get('ColorSpace'))).toBe('DeviceGray');
  const rgb = await pageOf(await imageToPdf(jpegSkeleton()));
  expect(nameOf(rgb.image.get('ColorSpace'))).toBe('DeviceRGB');
  expect(rgb.image.has('DecodeParms')).toBe(false);
  const cmyk = await pageOf(await imageToPdf(jpegSkeleton({ components: 4, before: [adobeSegment(2)] })));
  expect(nameOf(cmyk.image.get('ColorSpace'))).toBe('DeviceCMYK');
  expect(cmyk.image.get('Decode')).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
  const plainCmyk = await pageOf(await imageToPdf(jpegSkeleton({ components: 4 })));
  expect(plainCmyk.image.has('Decode')).toBe(false);
  const adobeRgb = await pageOf(await imageToPdf(jpegSkeleton({ before: [adobeSegment(0)] })));
  expect((adobeRgb.image.get('DecodeParms') as PdfDict).get('ColorTransform')).toBe(0);
  // Only the first Adobe segment counts.
  const twice = await pageOf(await imageToPdf(jpegSkeleton({ before: [adobeSegment(1), adobeSegment(0)] })));
  expect(twice.image.has('DecodeParms')).toBe(false);
});

test('progressive JPEGs with several scans are accepted', async () => {
  const p = await pageOf(await imageToPdf(jpegSkeleton({ sof: 0xc2 })));
  expect(nameOf(p.image.get('Filter'))).toBe('DCTDecode');
});

test('EXIF variants give the right orientation', async () => {
  expect(await orientationOf(withExif('MM', 6))).toBe(6);
  expect(await orientationOf(withExif('II', 8))).toBe(8);
  for (let o = 1; o <= 8; o += 1) expect(await orientationOf(withExif('II', o))).toBe(o);
  // Only in IFD1 (the thumbnail's): not the photo's.
  expect(await orientationOf(jpegSkeleton({ before: [exifSegment(tiff('II', [{ tag: 0x0100, type: 3, count: 1, value: 64 }], [orientationEntry(6)]))] }))).toBe(1);
  // Two EXIF segments: the first counts. An XMP APP1 before them is not EXIF.
  const xmp = segment(0xe1, [...latin1('http://ns.adobe.com/xap/1.0/\0<x/>')]);
  expect(await orientationOf(jpegSkeleton({ before: [xmp, exifSegment(tiff('II', [orientationEntry(3)])), exifSegment(tiff('II', [orientationEntry(6)]))] }))).toBe(3);
  // Values outside 1 to 8, a wrong type, a block cut short, a directory that announces too many entries: 1.
  expect(await orientationOf(withExif('II', 0))).toBe(1);
  expect(await orientationOf(withExif('II', 9))).toBe(1);
  expect(await orientationOf(jpegSkeleton({ before: [exifSegment(tiff('II', [{ tag: 0x0112, type: 4, count: 1, value: 6 }]))] }))).toBe(1);
  expect(await orientationOf(jpegSkeleton({ before: [exifSegment(tiff('II', [orientationEntry(6)]).slice(0, 16))] }))).toBe(1);
  const many = tiff('II', [orientationEntry(6)]);
  many[8] = 0x01;
  many[9] = 0x01; // 257 entries
  expect(await orientationOf(jpegSkeleton({ before: [exifSegment(many)] }))).toBe(1);
  expect(await orientationOf(jpegSkeleton({ before: [exifSegment([...latin1('XX*\0')])] }))).toBe(1);
  expect(await orientationOf(jpegSkeleton())).toBe(1);
});

test('refused: arithmetic coding, 12 bits, lossless, 2 components, no scan, no end, a frame header of the wrong length, not an image', async () => {
  const kind = [jpegSkeleton({ sof: 0xc9 }), jpegSkeleton({ sof: 0xc1 }), jpegSkeleton({ sof: 0xc3 }), jpegSkeleton({ precision: 12 }), jpegSkeleton({ components: 2 })];
  for (const bad of kind) expect((await expectCode(imageToPdf(bad), 'IMAGE_INVALID')).details.reason).toBe('jpeg-kind');
  const markers = [
    jpegSkeleton({ noSos: true }),
    jpegSkeleton({ noEoi: true }),
    jpegSkeleton({ sofLength: 8 + 3 * 3 + 1 }),
    jpegSkeleton({ width: 0 }),
    jpegSkeleton({ before: [[0xff, 0xe0, 0x7f, 0xff]] }), // a length beyond the file
    concat(jpegSkeleton({ noEoi: true }), new Uint8Array([0xff, 0xd8])),
  ];
  for (const bad of markers) expect((await expectCode(imageToPdf(bad), 'IMAGE_INVALID')).details.reason).toBe('jpeg-markers');
  for (const bad of [latin1('GIF89a'), new Uint8Array(0), latin1('%PDF-1.7\n')]) expect((await expectCode(imageToPdf(bad), 'IMAGE_INVALID')).details.reason).toBe('format');
});

test('the caps are checked from the frame header, before any other work', async () => {
  const wide = await expectCode(imageToPdf(jpegSkeleton({ width: 20_001, height: 10, sofOnly: true })), 'LIMIT_EXCEEDED');
  expect(wide.details).toEqual({ limit: 'maxWidth', value: 20_000 });
  const high = await expectCode(imageToPdf(jpegSkeleton({ width: 10, height: 20_001, sofOnly: true })), 'LIMIT_EXCEEDED');
  expect(high.details).toEqual({ limit: 'maxHeight', value: 20_000 });
  const many = await expectCode(imageToPdf(jpegSkeleton({ width: 10_000, height: 10_001, sofOnly: true })), 'LIMIT_EXCEEDED');
  expect(many.details).toEqual({ limit: 'maxPixels', value: 100_000_000 });
  const own = await expectCode(imageToPdf(jpegSkeleton({ width: 101, height: 10 }), { limits: { maxWidth: 100 } }), 'LIMIT_EXCEEDED');
  expect(own.details).toEqual({ limit: 'maxWidth', value: 100 });
});

test('the same input gives the same bytes; no /Info, no /ID, no date', async () => {
  const file = jpegSkeleton({ before: [exifSegment(tiff('MM', [orientationEntry(5)]))] });
  const one = await imageToPdf(file);
  expect(Buffer.compare(one, await imageToPdf(file))).toBe(0);
  const text = Buffer.from(one).toString('latin1');
  expect(text.startsWith('%PDF-1.7\n')).toBe(true);
  expect(text).not.toMatch(/\/Info|\/ID|\/CreationDate|\/ModDate|\/Producer/);
  const info = await inspect(one);
  expect(info.pages).toBe(1);
  expect(info.structure.repaired).toBe(false);
});

/** The mean difference per channel between the box a reader drew the image in and the image shown upright. */
function meanDifference(page: { width: number; height: number; rgba: Uint8Array }, box: { x: number; y: number; w: number; h: number }, upright: { width: number; height: number; rgb: Uint8Array }): number {
  let sum = 0;
  let count = 0;
  const top = A4H - box.y - box.h;
  // Two pixels in from each edge of the box, where the page's white does not run into the image.
  for (let py = Math.ceil(top) + 2; py < Math.floor(top + box.h) - 2; py += 1) {
    for (let px = Math.ceil(box.x) + 2; px < Math.floor(box.x + box.w) - 2; px += 1) {
      const u = Math.min(upright.width - 1, Math.floor(((px + 0.5 - box.x) / box.w) * upright.width));
      const v = Math.min(upright.height - 1, Math.floor(((py + 0.5 - top) / box.h) * upright.height));
      for (let c = 0; c < 3; c += 1) sum += Math.abs(page.rgba[4 * (py * page.width + px) + c] - upright.rgb[3 * (v * upright.width + u) + c]);
      count += 3;
    }
  }
  return sum / count;
}

test('every orientation 1 to 8 is drawn upright, within a mean of 2 levels of the image decoded on its own', { timeout: 120_000 }, async () => {
  const tools = availableReaders().filter((t) => t !== 'pdfjs');
  for (const kind of ['baseline', 'progressive'] as const) {
    for (const o of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
      const file = await jpeg(kind, o);
      const pdf = await imageToPdf(file);
      const { placed } = await pageOf(pdf);
      const upright = await decodedUpright(file);
      expect(placed.w / placed.h).toBeCloseTo(upright.width / upright.height, 3);
      for (const tool of tools) expect(meanDifference(await render(tool, pdf, 0), placed, upright), `${kind} ${o} ${tool}`).toBeLessThanOrEqual(2);
    }
  }
});
