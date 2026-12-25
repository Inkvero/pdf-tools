// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { deflateSync } from 'node:zlib';
import { analyse, type Reading } from '../src/document.ts';
import { imageToPdf } from '../src/index.ts';
import { readArguments } from '../src/options.ts';
import { PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { chunk, decodedAsStored, idatOf, meanDifference, orient, png, PNG_SIGNATURE, untilIend, type PngOptions } from './support/images.ts';
import { availableReaders, render } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

const latin1 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));

async function readBack(pdf: Uint8Array): Promise<Reading> {
  const snapshot = readArguments(pdf, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  expect(analysis.inspection.structure.repaired).toBe(false);
  return reading as Reading;
}

/** The image's dictionary and stored data, its soft mask's, and the box the content's matrix fills. */
async function imageOf(pdf: Uint8Array): Promise<{ image: PdfDict; data: Uint8Array; smask: PdfDict | undefined; placed: { x: number; y: number; w: number; h: number } }> {
  const { reader } = await readBack(pdf);
  const page = reader.resolve(new PdfRef(3, 0)) as PdfDict;
  const content = reader.resolve(page.get('Contents')) as PdfDict;
  const [a, b, c, d, e, f] = /^q ((?:-?[\d.]+ ){6})cm/.exec(Buffer.from(content.stream!.data).toString('latin1'))![1].trim().split(' ').map(Number);
  const xs = [e, a + e, c + e, a + c + e];
  const ys = [f, b + f, d + f, b + d + f];
  const image = reader.resolve(new PdfRef(5, 0)) as PdfDict;
  const smask = image.has('SMask') ? (reader.resolve(image.get('SMask')) as PdfDict) : undefined;
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { image, data: image.stream!.data, smask, placed: { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y } };
}

const nameOf = (v: PdfValue | undefined): string | undefined => (v instanceof PdfName ? v.name : undefined);

const KINDS = [
  [0, [1, 2, 4, 8, 16]],
  [2, [8, 16]],
  [3, [1, 2, 4, 8]],
  [4, [8, 16]],
  [6, [8, 16]],
] as const;

/** A page on which an image of `w` by `h` pixels lands on whole points, so that each reader draws it pixel for pixel. */
const pageFor = (w: number, h: number): [number, number] => [w + 72, h + 72];

/** Draws `file` through imageToPdf in each reader and returns the largest mean difference from `file` decoded by sharp. */
async function worstDifference(file: Uint8Array, w: number, h: number, orientation: 1 | 6 = 1): Promise<number> {
  const page = orientation === 6 ? pageFor(h, w) : pageFor(w, h);
  const pdf = await imageToPdf(file, { page });
  const { placed } = await imageOf(pdf);
  const upright = orient(await decodedAsStored(file), orientation);
  let worst = 0;
  for (const tool of availableReaders().filter((t) => t !== 'pdfjs')) worst = Math.max(worst, meanDifference(await render(tool, pdf, 0), page[1], placed, upright));
  return worst;
}

test('every colour type and depth, interlaced or not, is drawn as the image decoded on its own', { timeout: 300_000 }, async () => {
  for (const [type, depths] of KINDS) {
    for (const depth of depths) {
      for (const interlace of [false, true]) {
        for (const trns of type === 4 || type === 6 ? [false] : [false, true]) {
          // Large enough that Poppler's drawing of an image one device pixel wider than it lands (which moves a
          // 37-pixel image's mean by up to 3.7 levels) stays well under the bar.
          const o: PngOptions = { type, depth, interlace, trns, w: 111, h: 69 };
          expect(await worstDifference(png(o), o.w, o.h), JSON.stringify(o)).toBeLessThanOrEqual(2);
        }
      }
    }
  }
});

test('passed through when not interlaced and without alpha: the IDAT bytes as FlateDecode with predictor 15', async () => {
  const src = png({ type: 2, depth: 8, w: 50, h: 40 });
  const { image, data, smask } = await imageOf(await imageToPdf(src));
  expect(Buffer.compare(data, idatOf(src))).toBe(0);
  expect(nameOf(image.get('Filter'))).toBe('FlateDecode');
  const parms = image.get('DecodeParms') as PdfDict;
  expect(Object.fromEntries(parms.entries)).toEqual({ Predictor: 15, Colors: 3, BitsPerComponent: 8, Columns: 50 });
  expect(nameOf(image.get('ColorSpace'))).toBe('DeviceRGB');
  expect(smask).toBeUndefined();
  for (const [type, depth, colors] of [[0, 1, 1], [0, 16, 1], [2, 16, 3], [3, 4, 1]] as const) {
    const s = png({ type, depth, w: 9, h: 5 });
    const p = await imageOf(await imageToPdf(s));
    expect(Buffer.compare(p.data, idatOf(s)), `${type} ${depth}`).toBe(0);
    expect(Object.fromEntries((p.image.get('DecodeParms') as PdfDict).entries)).toEqual({ Predictor: 15, Colors: colors, BitsPerComponent: depth, Columns: 9 });
  }
});

test('a palette is /Indexed; a grey or RGB tRNS is a colour key /Mask; a palette tRNS and alpha are decoded with an /SMask', async () => {
  const indexed = await imageOf(await imageToPdf(png({ type: 3, depth: 8, w: 8, h: 4 })));
  const cs = indexed.image.get('ColorSpace') as PdfValue[];
  expect(nameOf(cs[0])).toBe('Indexed');
  expect(nameOf(cs[1])).toBe('DeviceRGB');
  expect(cs[2]).toBe(63);
  expect((cs[3] as PdfString).bytes()).toHaveLength(64 * 3);
  const grayKey = await imageOf(await imageToPdf(png({ type: 0, depth: 8, w: 8, h: 4, trns: true })));
  expect(grayKey.image.get('Mask')).toEqual([51, 51]); // 0.2 x 255, the first pixel's grey
  const rgbKey = await imageOf(await imageToPdf(png({ type: 2, depth: 16, w: 8, h: 4, trns: true })));
  expect((rgbKey.image.get('Mask') as number[]).length).toBe(6);
  for (const o of [{ type: 3, depth: 4, trns: true }, { type: 4, depth: 8 }, { type: 6, depth: 16 }] as const) {
    const p = await imageOf(await imageToPdf(png({ ...o, w: 8, h: 4 })));
    expect(p.image.has('DecodeParms'), JSON.stringify(o)).toBe(false);
    expect(p.smask, JSON.stringify(o)).toBeInstanceOf(PdfDict);
    expect(nameOf(p.smask!.get('ColorSpace'))).toBe('DeviceGray');
    expect(p.smask!.get('BitsPerComponent')).toBe(o.type === 3 ? 8 : o.depth);
    expect(p.smask!.get('Width')).toBe(8);
  }
});

test('IDAT split into many chunks, some empty, and bytes after IEND', async () => {
  const src = png({ type: 2, depth: 8, w: 30, h: 30, idatChunks: [0, 1, 0, 7, 'rest'], afterIend: latin1('junk') });
  const pdf = await imageToPdf(src);
  expect(Buffer.compare((await imageOf(pdf)).data, idatOf(src))).toBe(0);
  expect(Buffer.compare(pdf, await imageToPdf(untilIend(src)))).toBe(0);
  expect(await worstDifference(src, 30, 30)).toBeLessThanOrEqual(2);
});

test('an eXIf orientation turns the image', async () => {
  const src = png({ type: 6, depth: 8, w: 40, h: 20, orientation: 6 });
  const { placed } = await imageOf(await imageToPdf(src));
  expect(placed.w).toBeCloseTo(20, 3);
  expect(placed.h).toBeCloseTo(40, 3);
  expect(await worstDifference(src, 40, 20, 6)).toBeLessThanOrEqual(2);
});

/** The parts of a valid PNG, to build broken ones from. */
const ihdr = (w: number, h: number, depth: number, type: number, interlace = 0): number[] => chunk('IHDR', [0, 0, 0, w, 0, 0, 0, h, depth, type, 0, 0, interlace]);
const idat = (rows: number[]): number[] => chunk('IDAT', deflateSync(new Uint8Array(rows)));
const iend = chunk('IEND', []);
const file = (...parts: number[][]): Uint8Array => new Uint8Array([...PNG_SIGNATURE, ...parts.flat()]);
const grayRows = (h: number, w: number, filter = 0): number[] => Array.from({ length: h }, () => [filter, ...new Array<number>(w).fill(128)]).flat();

const PNG_REFUSALS: [string, Uint8Array, string][] = [
  ['bad CRC', file(chunk('IHDR', [0, 0, 0, 4, 0, 0, 0, 4, 8, 0, 0, 0, 0], true), idat(grayRows(4, 4)), iend), 'png-crc'],
  ['bad CRC in a skipped chunk', file(ihdr(4, 4, 8, 0), chunk('tEXt', [...latin1('a\0b')], true), idat(grayRows(4, 4)), iend), 'png-crc'],
  ['unknown critical chunk', file(ihdr(4, 4, 8, 0), chunk('ABCD', [1]), idat(grayRows(4, 4)), iend), 'png-chunks'],
  ['IHDR not first', file(chunk('tEXt', [...latin1('a\0b')]), ihdr(4, 4, 8, 0), idat(grayRows(4, 4)), iend), 'png-chunks'],
  ['missing IEND', file(ihdr(4, 4, 8, 0), idat(grayRows(4, 4))), 'png-chunks'],
  ['no IDAT', file(ihdr(4, 4, 8, 0), iend), 'png-chunks'],
  ['IDAT not in one run', file(ihdr(4, 4, 8, 0), idat(grayRows(2, 4)), chunk('tEXt', [...latin1('a\0b')]), idat(grayRows(2, 4)), iend), 'png-chunks'],
  ['palette without PLTE', file(ihdr(4, 4, 8, 3), idat(grayRows(4, 4)), iend), 'png-chunks'],
  ['PLTE in grey', file(ihdr(4, 4, 8, 0), chunk('PLTE', [1, 2, 3]), idat(grayRows(4, 4)), iend), 'png-chunks'],
  ['tRNS with an alpha channel', file(ihdr(4, 4, 8, 6), chunk('tRNS', [0, 0]), idat(grayRows(4, 16)), iend), 'png-chunks'],
  ['a chunk running past the end', file(ihdr(4, 4, 8, 0), [0, 0, 1, 0, ...latin1('IDAT'), 1, 2, 3]), 'png-chunks'],
  ['bad filter byte', file(ihdr(4, 4, 8, 0), idat(grayRows(4, 4, 5)), iend), 'png-data'],
  ['short data', file(ihdr(4, 4, 8, 0), idat(grayRows(3, 4)), iend), 'png-data'],
  ['long data', file(ihdr(4, 4, 8, 0), idat(grayRows(5, 4)), iend), 'png-data'],
  ['not zlib', file(ihdr(4, 4, 8, 0), chunk('IDAT', [1, 2, 3, 4, 5]), iend), 'png-data'],
  ['bad filter byte, decoded path', file(ihdr(4, 4, 8, 4), idat(grayRows(4, 8, 7)), iend), 'png-data'],
  ['depth and type not a pair', file(ihdr(4, 4, 4, 2), idat(grayRows(4, 6)), iend), 'png-kind'],
  ['16-bit palette', file(ihdr(4, 4, 16, 3), idat(grayRows(4, 8)), iend), 'png-kind'],
  ['unknown interlace method', file(ihdr(4, 4, 8, 0, 2), idat(grayRows(4, 4)), iend), 'png-kind'],
  ['zero width', file(ihdr(0, 4, 8, 0), idat(grayRows(4, 0)), iend), 'png-chunks'],
];

test('refused: each broken or unaccepted PNG, with its reason', async () => {
  for (const [what, bad, reason] of PNG_REFUSALS) expect((await expectCode(imageToPdf(bad), 'IMAGE_INVALID')).details.reason, what).toBe(reason);
  expect((await expectCode(imageToPdf(png({ type: 0, depth: 8, w: 4, h: 4, badFilter: true })), 'IMAGE_INVALID')).details.reason).toBe('png-data');
  expect((await expectCode(imageToPdf(png({ type: 6, depth: 8, w: 4, h: 4, rows: 3 })), 'IMAGE_INVALID')).details.reason).toBe('png-data');
});

test('the decoded size is checked before inflating: maxDecodedBytes', async () => {
  // 10,000 x (1 + 80,000) = 800,010,000 bytes > 400,000,000.
  const e = await expectCode(imageToPdf(png({ type: 6, depth: 16, w: 10_000, h: 10_000, ihdrOnly: true })), 'LIMIT_EXCEEDED');
  expect(e.details).toEqual({ limit: 'maxDecodedBytes', value: 400_000_000 });
  // Interlaced: summed over the passes.
  const small = png({ type: 0, depth: 8, w: 16, h: 16, interlace: true });
  expect((await expectCode(imageToPdf(small, { limits: { maxDecodedBytes: 16 * 17 } }), 'LIMIT_EXCEEDED')).details.limit).toBe('maxDecodedBytes');
  expect((await expectCode(imageToPdf(png({ type: 0, depth: 8, w: 20_001, h: 1, ihdrOnly: true })), 'LIMIT_EXCEEDED')).details.limit).toBe('maxWidth');
  expect((await expectCode(imageToPdf(png({ type: 0, depth: 8, w: 10_001, h: 10_000, ihdrOnly: true })), 'LIMIT_EXCEEDED')).details.limit).toBe('maxPixels');
});

test('a zlib bomb in IDAT stops at the expected size', async () => {
  // 10 by 10 grey decodes to 110 bytes; this IDAT inflates to 50 MB.
  const big = new Uint8Array(deflateSync(new Uint8Array(50_000_000)));
  const src = file(ihdr(10, 10, 8, 0), chunk('IDAT', big), iend);
  const started = performance.now();
  expect((await expectCode(imageToPdf(src), 'IMAGE_INVALID')).details.reason).toBe('png-data');
  expect(performance.now() - started).toBeLessThan(1000);
  // The same through the decoded path.
  const alpha = file(ihdr(10, 10, 8, 4), chunk('IDAT', big), iend);
  expect((await expectCode(imageToPdf(alpha), 'IMAGE_INVALID')).details.reason).toBe('png-data');
});

test('the same input gives the same bytes', async () => {
  for (const o of [{ type: 2, depth: 8 }, { type: 6, depth: 8 }, { type: 3, depth: 2, interlace: true, trns: true }] as const) {
    const src = png({ ...o, w: 21, h: 13 });
    expect(Buffer.compare(await imageToPdf(src), await imageToPdf(src)), JSON.stringify(o)).toBe(0);
  }
});

test('a tRNS colour key above the bit depth has its high bits masked off, as PNG decoders do', async () => {
  // 40 by 40 RGB, 8 bits, every pixel red, key (0x0100, 0, 0): masked, the key is black and no pixel matches.
  const rgbRows = Array.from({ length: 40 }, () => [0, ...Array.from({ length: 40 }, () => [255, 0, 0]).flat()]).flat();
  const rgb = file(ihdr(40, 40, 8, 2), chunk('tRNS', [1, 0, 0, 0, 0, 0]), idat(rgbRows), iend);
  expect((await imageOf(await imageToPdf(rgb))).image.get('Mask')).toEqual([0, 0, 0, 0, 0, 0]);
  expect(await worstDifference(rgb, 40, 40)).toBeLessThanOrEqual(2);
  // 40 by 40 grey, 4 bits, every pixel black, key 16: masked, the key is 0 and every pixel matches.
  const greyRows = Array.from({ length: 40 }, () => [0, ...new Array<number>(20).fill(0)]).flat();
  const grey = file(ihdr(40, 40, 4, 0), chunk('tRNS', [0, 16]), idat(greyRows), iend);
  expect((await imageOf(await imageToPdf(grey))).image.get('Mask')).toEqual([0, 0]);
  expect(await worstDifference(grey, 40, 40)).toBeLessThanOrEqual(2);
});
