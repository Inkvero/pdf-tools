// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A file that claims PDF/A but has no PDF/A output intent may not use a device colour space, so the stamp draws there
// in a calibrated one (CalGray for a grey, CalRGB for any other colour), given as a resource of the page. Every other
// file keeps the device colour of before.

import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { stamp } from '../src/index.ts';
import { readArguments } from '../src/options.ts';
import { colourFor, layoutStamp, type PageGeometry } from '../src/stamp-layout.ts';
import { bundledFont, shapeText } from '../src/font/font.ts';
import { PdfDict, PdfName, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { stampCase } from './support/stamp-cases.ts';

const D65 = [0.9505, 1, 1.089];

async function readBack(bytes: Uint8Array): Promise<{ reading: Reading; pages: PageNode[] }> {
  const snapshot = readArguments(bytes, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  await drive(analyse(snapshot, work, reading), work);
  const leaves: PageNode[] = [];
  await drive(readPages(reading.reader!, reading.catalog!, undefined, leaves), work);
  return { reading: reading as Reading, pages: leaves };
}

/** The line that sets the stamp's colour, from the stamp's content stream (the last of the page's contents). */
function stampColourLine(reading: Reading, page: PdfDict): string {
  const contents = reading.reader.resolve(page.get('Contents')) as PdfValue[];
  const stream = reading.reader.resolve(contents.at(-1)) as PdfDict;
  const text = Buffer.from(stream.stream!.data).toString('latin1');
  return /^\nq\n([^\n]*)\nBT\n/.exec(text)![1];
}

/** The page's new /ColorSpace entries, resolved. */
function colourSpaces(reading: Reading, page: PdfDict): PdfDict | undefined {
  const res = reading.reader.resolve(page.get('Resources'));
  if (!(res instanceof PdfDict)) return undefined;
  const cs = reading.reader.resolve(res.get('ColorSpace'));
  return cs instanceof PdfDict ? cs : undefined;
}

const names = (v: PdfValue | undefined): string => JSON.stringify(v, (_, x: unknown) => (x instanceof PdfName ? `/${x.name}` : x));

test('colourFor: calibrated gives CalGray for a grey and CalRGB for any other colour', () => {
  expect(colourFor([0.35, 0.35, 0.35], 'calibrated')).toEqual({ space: 'calgray', v: [0.35] });
  expect(colourFor([0, 0, 0], 'calibrated')).toEqual({ space: 'calgray', v: [0] });
  expect(colourFor([1, 0, 0], 'calibrated')).toEqual({ space: 'calrgb', v: [1, 0, 0] });
  expect(colourFor([0.35, 0.35, 0.36], 'calibrated')).toEqual({ space: 'calrgb', v: [0.35, 0.35, 0.36] });
});

test('layoutStamp: a calibrated colour is set with cs and sc under the name given', () => {
  const font = bundledFont();
  const geometry: PageGeometry = { media: [0, 0, 300, 300], crop: undefined, rotate: 0, userUnit: 1 };
  const shaped = shapeText('x', font, 'replace');
  const gray = layoutStamp(geometry, shaped, font, { position: 'bottom-left', size: 7, margin: undefined, colour: { space: 'calgray', v: [0.35] }, colourSpace: 'IvStamp' }, 'IvStamp');
  expect(Buffer.from(gray.content).toString('latin1')).toMatch(/^\nq\n\/IvStamp cs 0\.35 sc\nBT\n/);
  const rgb = layoutStamp(geometry, shaped, font, { position: 'bottom-left', size: 7, margin: undefined, colour: { space: 'calrgb', v: [1, 0, 0] }, colourSpace: 'IvStamp2' }, 'IvStamp');
  expect(Buffer.from(rgb.content).toString('latin1')).toMatch(/^\nq\n\/IvStamp2 cs 1 0 0 sc\nBT\n/);
});

test('a file that claims PDF/A without an output intent: the grey stamp is drawn in CalGray', async () => {
  const input = pdfaInvoice({ title: 'No intent', pages: 2, part: '3', space: 'calibrated' });
  const { bytes, report } = await stamp(input, { text: 'Beleg' });
  expect(report.pdfaClaim).toBe(true);
  const { reading, pages } = await readBack(bytes);
  expect(pages).toHaveLength(2);
  for (const page of pages) {
    expect(stampColourLine(reading, page.node)).toBe('/IvStamp cs 0.35 sc');
    const cs = colourSpaces(reading, page.node)!;
    expect(cs).toBeInstanceOf(PdfDict);
    const value = reading.reader.resolve(cs.get('IvStamp')) as PdfValue[];
    expect(value[0]).toEqual(new PdfName('CalGray'));
    const dict = value[1] as PdfDict;
    expect(dict.get('WhitePoint')).toEqual(D65);
    expect(typeof dict.get('Gamma')).toBe('number');
  }
});

test('a file that claims PDF/A without an output intent: a non-grey stamp is drawn in CalRGB', async () => {
  const input = pdfaInvoice({ title: 'No intent', part: '3', space: 'calibrated' });
  const { bytes } = await stamp(input, { text: 'Beleg', color: [1, 0, 0] });
  const { reading, pages } = await readBack(bytes);
  expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp cs 1 0 0 sc');
  const value = reading.reader.resolve(colourSpaces(reading, pages[0].node)!.get('IvStamp')) as PdfValue[];
  expect(value[0]).toEqual(new PdfName('CalRGB'));
  const dict = value[1] as PdfDict;
  expect(dict.get('WhitePoint')).toEqual(D65);
  expect(dict.get('Gamma')).toHaveLength(3);
  expect(dict.get('Matrix')).toHaveLength(9);
});

test('an output intent that is not for PDF/A counts as none: calibrated', async () => {
  const input = pdfaInvoice({ space: 'gray', subtype: 'GTS_PDFX' });
  const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
  expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp cs 0.35 sc');
});

test('the colour space name is unused in the copied /ColorSpace, whose entries are kept', async () => {
  const input = pdfaInvoice({ part: '3', space: 'calibrated', colourSpaces: '/IvStamp /DeviceGray /CS0 [/CalGray << /WhitePoint [0.9505 1 1.089] >>]' });
  const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
  const cs = colourSpaces(reading, pages[0].node)!;
  expect(cs.get('IvStamp')).toEqual(new PdfName('DeviceGray'));
  expect(names(cs.get('CS0'))).toContain('/CalGray');
  expect((reading.reader.resolve(cs.get('IvStamp1')) as PdfValue[])[0]).toEqual(new PdfName('CalGray'));
  expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp1 cs 0.35 sc');
});

test('every other file keeps its device colour and gets no /ColorSpace of ours', async () => {
  // No PDF/A claim, no intent: DeviceRGB as before.
  const plain = stampCase('xref-table');
  const { reading: r1, pages: p1 } = await readBack((await stamp(plain, { text: 'x' })).bytes);
  expect(stampColourLine(r1, p1[0].node)).toBe('0.35 0.35 0.35 rg');
  expect(colourSpaces(r1, p1[0].node)?.get('IvStamp')).toBeUndefined();
  // A PDF/A output intent: its device space, as before.
  for (const [space, line] of [
    ['rgb', '0.35 0.35 0.35 rg'],
    ['gray', '0.35 g'],
    ['cmyk', '0 0 0 0.65 k'],
  ] as const) {
    const { reading, pages } = await readBack((await stamp(pdfaInvoice({ space }), { text: 'x' })).bytes);
    expect(stampColourLine(reading, pages[0].node), space).toBe(line);
    expect(colourSpaces(reading, pages[0].node)?.get('IvStamp'), space).toBeUndefined();
  }
  // A PDF/A intent whose profile says something else (/N 2): DeviceRGB as before, not calibrated.
  const odd = pdfaInvoice({ profileObject: { dict: '/N 2', stream: 'x' } });
  const { reading: r2, pages: p2 } = await readBack((await stamp(odd, { text: 'x' })).bytes);
  expect(stampColourLine(r2, p2[0].node)).toBe('0.35 0.35 0.35 rg');
});
