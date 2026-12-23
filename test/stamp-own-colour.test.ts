// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The stamp's own colour space: an ICC-based one (a grey or an RGB profile the library writes, standing for sRGB),
// given as a resource of the page. The stamp draws in it where a device colour would be wrong: in a file that claims
// PDF/A without a PDF/A output intent, and on a page whose resources give a default colour space (/DefaultGray,
// /DefaultRGB, /DefaultCMYK) that would catch the stamp's device colour. Every other page keeps the device colour.

import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { bundledFont, shapeText } from '../src/font/font.ts';
import { stamp } from '../src/index.ts';
import { readArguments } from '../src/options.ts';
import { greyProfile, rgbProfile } from '../src/stamp-icc.ts';
import { colourFor, layoutStamp, ownColour, type PageGeometry } from '../src/stamp-layout.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { stampCase } from './support/stamp-cases.ts';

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
  const contents = reading.reader.resolve(page.get('Contents'));
  const list = Array.isArray(contents) ? contents : [page.get('Contents')];
  const stream = reading.reader.resolve(list.at(-1)) as PdfDict;
  const text = Buffer.from(stream.stream!.data).toString('latin1');
  return /^\nq\n([^\n]*)\nBT\n/.exec(text)![1];
}

/** The page's /ColorSpace, resolved. */
function colourSpaces(reading: Reading, page: PdfDict): PdfDict | undefined {
  const res = reading.reader.resolve(page.get('Resources'));
  if (!(res instanceof PdfDict)) return undefined;
  const cs = reading.reader.resolve(res.get('ColorSpace'));
  return cs instanceof PdfDict ? cs : undefined;
}

/** The stamp's ICC space on a page: the reference to its profile stream. */
function ownSpaceRef(reading: Reading, page: PdfDict, name = 'IvStamp'): PdfRef {
  const value = reading.reader.resolve(colourSpaces(reading, page)?.get(name)) as PdfValue[];
  expect(value[0]).toEqual(new PdfName('ICCBased'));
  expect(value[1]).toBeInstanceOf(PdfRef);
  return value[1] as PdfRef;
}

function streamOf(reading: Reading, ref: PdfRef): { dict: PdfDict; data: Uint8Array } {
  const d = reading.reader.resolve(ref) as PdfDict;
  return { dict: d, data: d.stream!.data };
}

const u32 = (b: Uint8Array, at: number): number => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const sig = (b: Uint8Array, at: number): string => Buffer.from(b.subarray(at, at + 4)).toString('latin1');

describe('the profiles', () => {
  for (const [name, make, space, tags] of [
    ['grey', greyProfile, 'GRAY', ['desc', 'cprt', 'wtpt', 'kTRC']],
    ['RGB', rgbProfile, 'RGB ', ['desc', 'cprt', 'wtpt', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC']],
  ] as const) {
    it(`${name}: a version 2.1 display profile with the tags it needs, its size as written, the same bytes each time`, () => {
      const p = make();
      expect(u32(p, 0)).toBe(p.length);
      expect([...p.subarray(8, 12)]).toEqual([2, 0x10, 0, 0]);
      expect(sig(p, 12)).toBe('mntr');
      expect(sig(p, 16)).toBe(space);
      expect(sig(p, 20)).toBe('XYZ ');
      expect(sig(p, 36)).toBe('acsp');
      const count = u32(p, 128);
      const found: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const at = 132 + 12 * i;
        found.push(sig(p, at));
        const offset = u32(p, at + 4);
        const size = u32(p, at + 8);
        expect(offset % 4, sig(p, at)).toBe(0);
        expect(offset + size, sig(p, at)).toBeLessThanOrEqual(p.length);
      }
      expect(found).toEqual([...tags]);
      expect(Buffer.from(make()).equals(Buffer.from(p))).toBe(true);
    });
  }

  it("the curve is sRGB's, sampled at 256 points", () => {
    const p = greyProfile();
    const at = u32(p, 132 + 12 * 3 + 4);
    expect(sig(p, at)).toBe('curv');
    expect(u32(p, at + 8)).toBe(256);
    const point = (i: number): number => (p[at + 12 + 2 * i] << 8) | p[at + 13 + 2 * i];
    expect(point(0)).toBe(0);
    expect(point(255)).toBe(65535);
    // 0.35 encoded is about 0.1003 linear; the nearest sample, 89/255, about 0.1000.
    expect(point(89) / 65535).toBeCloseTo(((89 / 255 + 0.055) / 1.055) ** 2.4, 4);
  });
});

test('colourFor: calibrated gives the own grey for a grey and the own RGB for any other colour', () => {
  expect(colourFor([0.35, 0.35, 0.35], 'calibrated')).toEqual({ space: 'iccgray', v: [0.35] });
  expect(colourFor([0, 0, 0], 'calibrated')).toEqual({ space: 'iccgray', v: [0] });
  expect(colourFor([1, 0, 0], 'calibrated')).toEqual({ space: 'iccrgb', v: [1, 0, 0] });
  expect(ownColour([0.35, 0.35, 0.36])).toEqual({ space: 'iccrgb', v: [0.35, 0.35, 0.36] });
});

test('layoutStamp: a colour in the own space is set with cs and sc under the name given', () => {
  const font = bundledFont();
  const geometry: PageGeometry = { media: [0, 0, 300, 300], crop: undefined, rotate: 0, userUnit: 1 };
  const shaped = shapeText('x', font, 'replace');
  const gray = layoutStamp(geometry, shaped, font, { position: 'bottom-left', size: 7, margin: undefined, colour: { space: 'iccgray', v: [0.35] }, colourSpace: 'IvStamp' }, 'IvStamp');
  expect(Buffer.from(gray.content).toString('latin1')).toMatch(/^\nq\n\/IvStamp cs 0\.35 sc\nBT\n/);
  const rgb = layoutStamp(geometry, shaped, font, { position: 'bottom-left', size: 7, margin: undefined, colour: { space: 'iccrgb', v: [1, 0, 0] }, colourSpace: 'IvStamp2' }, 'IvStamp');
  expect(Buffer.from(rgb.content).toString('latin1')).toMatch(/^\nq\n\/IvStamp2 cs 1 0 0 sc\nBT\n/);
});

describe('a file that claims PDF/A without an output intent', () => {
  it('draws a grey stamp in the grey profile, embedded once and shared by the pages', async () => {
    const input = pdfaInvoice({ title: 'No intent', pages: 2, part: '3', space: 'calibrated' });
    const { bytes, report } = await stamp(input, { text: 'Beleg' });
    expect(report.pdfaClaim).toBe(true);
    const { reading, pages } = await readBack(bytes);
    expect(pages).toHaveLength(2);
    const refs = pages.map((p) => ownSpaceRef(reading, p.node));
    expect(refs[1]).toEqual(refs[0]);
    for (const page of pages) expect(stampColourLine(reading, page.node)).toBe('/IvStamp cs 0.35 sc');
    const { dict, data } = streamOf(reading, refs[0]);
    expect(dict.get('N')).toBe(1);
    expect(Buffer.from(data).equals(Buffer.from(greyProfile()))).toBe(true);
    expect(Buffer.from(bytes).toString('latin1').match(/\/ICCBased/g)?.length).toBe(2);
  });

  it('draws any other colour in the RGB profile', async () => {
    const input = pdfaInvoice({ title: 'No intent', part: '3', space: 'calibrated' });
    const { bytes } = await stamp(input, { text: 'Beleg', color: [1, 0, 0] });
    const { reading, pages } = await readBack(bytes);
    expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp cs 1 0 0 sc');
    const { dict, data } = streamOf(reading, ownSpaceRef(reading, pages[0].node));
    expect(dict.get('N')).toBe(3);
    expect(Buffer.from(data).equals(Buffer.from(rgbProfile()))).toBe(true);
  });

  it('counts an output intent that is not for PDF/A as none', async () => {
    const input = pdfaInvoice({ space: 'gray', subtype: 'GTS_PDFX' });
    const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
    expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp cs 0.35 sc');
  });

  it("takes a name the page's /ColorSpace does not use, and keeps its entries", async () => {
    const input = pdfaInvoice({ part: '3', space: 'calibrated', colourSpaces: '/IvStamp /DeviceGray /CS0 [/CalGray << /WhitePoint [0.9505 1 1.089] >>]' });
    const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
    const cs = colourSpaces(reading, pages[0].node)!;
    expect(cs.get('IvStamp')).toEqual(new PdfName('DeviceGray'));
    expect((cs.get('CS0') as PdfValue[])[0]).toEqual(new PdfName('CalGray'));
    expect((cs.get('CalG') as PdfValue[])[0]).toEqual(new PdfName('CalGray'));
    ownSpaceRef(reading, pages[0].node, 'IvStamp1');
    expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp1 cs 0.35 sc');
  });
});

describe('a page whose resources give a default colour space', () => {
  const CAL_RGB = '[/CalRGB << /WhitePoint [0.9505 1 1.089] >>]';

  it('that catches the stamp: only that page draws in the own space', async () => {
    // No PDF/A claim: the stamp is DeviceRGB; page 1 has /DefaultRGB, page 2 none.
    const input = pdfaInvoice({ part: null, pages: 2, space: 'calibrated', colourSpaces: `/DefaultRGB ${CAL_RGB}` });
    const { bytes } = await stamp(input, { text: 'x' });
    const { reading, pages } = await readBack(bytes);
    expect(stampColourLine(reading, pages[0].node)).toBe('/IvStamp cs 0.35 sc');
    expect(streamOf(reading, ownSpaceRef(reading, pages[0].node)).dict.get('N')).toBe(1);
    expect(colourSpaces(reading, pages[0].node)?.get('DefaultRGB')).toBeDefined();
    expect(stampColourLine(reading, pages[1].node)).toBe('0.35 0.35 0.35 rg');
    expect(colourSpaces(reading, pages[1].node)?.get('IvStamp')).toBeUndefined();
    // A non-grey colour: the RGB profile.
    const red = await readBack((await stamp(input, { text: 'x', color: [1, 0, 0] })).bytes);
    expect(stampColourLine(red.reading, red.pages[0].node)).toBe('/IvStamp cs 1 0 0 sc');
    expect(streamOf(red.reading, ownSpaceRef(red.reading, red.pages[0].node)).dict.get('N')).toBe(3);
  });

  it('for the space of a grey or CMYK output intent', async () => {
    const gray = await readBack((await stamp(pdfaInvoice({ space: 'gray', resources: '/ColorSpace << /DefaultGray [/CalGray << /WhitePoint [0.9505 1 1.089] >>] >> ' }), { text: 'x' })).bytes);
    expect(stampColourLine(gray.reading, gray.pages[0].node)).toBe('/IvStamp cs 0.35 sc');
    const cmyk = await readBack((await stamp(pdfaInvoice({ space: 'cmyk', resources: '/ColorSpace << /DefaultCMYK 60 0 R >>', objects: [{ num: 60, body: '[/ICCBased 7 0 R]' }] }), { text: 'x' })).bytes);
    expect(stampColourLine(cmyk.reading, cmyk.pages[0].node)).toBe('/IvStamp cs 0.35 sc');
  });

  it('that does not catch the stamp, or is null: the device colour, and the same bytes as without it', async () => {
    // /DefaultGray does not catch an RGB stamp; /DefaultRGB does not catch a grey one.
    const rgb = await readBack((await stamp(pdfaInvoice({ part: null, space: 'calibrated', colourSpaces: '/DefaultGray /DeviceGray' }), { text: 'x' })).bytes);
    expect(stampColourLine(rgb.reading, rgb.pages[0].node)).toBe('0.35 0.35 0.35 rg');
    const gray = await readBack((await stamp(pdfaInvoice({ space: 'gray', resources: `/ColorSpace << /DefaultRGB ${CAL_RGB} >> ` }), { text: 'x' })).bytes);
    expect(stampColourLine(gray.reading, gray.pages[0].node)).toBe('0.35 g');
    const nulled = await readBack((await stamp(pdfaInvoice({ part: null, space: 'calibrated', colourSpaces: '/DefaultRGB null' }), { text: 'x' })).bytes);
    expect(stampColourLine(nulled.reading, nulled.pages[0].node)).toBe('0.35 0.35 0.35 rg');
  });
});

test('every other file keeps its device colour and gets no colour space of ours', async () => {
  const plain = stampCase('xref-table');
  const { bytes } = await stamp(plain, { text: 'x' });
  const { reading: r1, pages: p1 } = await readBack(bytes);
  expect(stampColourLine(r1, p1[0].node)).toBe('0.35 0.35 0.35 rg');
  expect(Buffer.from(bytes).toString('latin1')).not.toContain('/ICCBased');
  for (const [space, line] of [
    ['rgb', '0.35 0.35 0.35 rg'],
    ['gray', '0.35 g'],
    ['cmyk', '0 0 0 0.65 k'],
  ] as const) {
    const { reading, pages } = await readBack((await stamp(pdfaInvoice({ space }), { text: 'x' })).bytes);
    expect(stampColourLine(reading, pages[0].node), space).toBe(line);
    expect(colourSpaces(reading, pages[0].node)?.get('IvStamp'), space).toBeUndefined();
  }
  // A PDF/A intent whose profile says something else (/N 2): DeviceRGB as before.
  const odd = pdfaInvoice({ profileObject: { dict: '/N 2', stream: 'x' } });
  const { reading: r2, pages: p2 } = await readBack((await stamp(odd, { text: 'x' })).bytes);
  expect(stampColourLine(r2, p2[0].node)).toBe('0.35 0.35 0.35 rg');
});
