// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { stamp } from '../src/index.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { shop } from './support/shop.ts';
import { stampCase, type StampCaseName } from './support/stamp-cases.ts';

const latin1 = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');

/** The colour operator line of each stamp stream the stamped file adds after the input's bytes. */
function stampColours(input: Uint8Array, output: Uint8Array): string[] {
  const added = latin1(output.subarray(input.length));
  return [...added.matchAll(/\nq\n([^\n]*)\nBT\n\//g)].map((m) => m[1]);
}

test('a plain file: every flag false, no active content', async () => {
  expect((await stamp(stampCase('xref-table'), { text: 'x' })).report).toMatchObject({
    signed: false,
    certifiedNoChanges: false,
    encrypted: false,
    repaired: false,
    activeContent: [],
    pdfaClaim: false,
  });
});

test('a signature field with a value is signed; /Perms /DocMDP with /P 1 is certifiedNoChanges, /P 2 or none is not', async () => {
  // The field type is inherited from the parent field, the value is on its kid.
  expect((await stamp(stampCase('signed-field'), { text: 'x' })).report).toMatchObject({ signed: true, certifiedNoChanges: false });
  // A signature field without a value, and a text field with one, are not signatures.
  expect((await stamp(stampCase('unsigned-signature-field'), { text: 'x' })).report).toMatchObject({ signed: false, certifiedNoChanges: false });
  expect((await stamp(stampCase('certified-p1'), { text: 'x' })).report).toMatchObject({ signed: true, certifiedNoChanges: true });
  expect((await stamp(stampCase('certified-p2'), { text: 'x' })).report).toMatchObject({ signed: true, certifiedNoChanges: false });
  expect((await stamp(stampCase('certified-no-p'), { text: 'x' })).report).toMatchObject({ signed: true, certifiedNoChanges: false });
});

test('the signed revision is kept byte for byte, and a certified file with no changes allowed is still stamped', async () => {
  for (const name of ['signed-field', 'certified-p1', 'certified-p2'] as const satisfies readonly StampCaseName[]) {
    const input = stampCase(name);
    const { bytes, report } = await stamp(input, { text: 'Stamped' });
    expect(Buffer.compare(bytes.subarray(0, input.length), input), name).toBe(0);
    expect(bytes.length, name).toBeGreaterThan(input.length);
    expect(report.pages, name).toBe(2);
  }
});

test('activeContent lists the kinds with a count above 0, in the order of ActiveKind; repaired comes from the reading', async () => {
  expect((await stamp(stampCase('javascript-and-uri'), { text: 'x' })).report.activeContent).toEqual(['javascript', 'uri']);
  expect((await stamp(stampCase('missing-endobj'), { text: 'x' })).report.repaired).toBe(true);
  expect((await stamp(stampCase('xref-table'), { text: 'x' })).report.repaired).toBe(false);
});

test('a link whose address is not an ordinary web or mail link is listed as uri and uriOther, in that order', async () => {
  const input = shop({
    page: '/Annots [20 0 R 21 0 R]',
    objects: [
      { num: 20, body: '<< /Type /Annot /Subtype /Link /Rect [72 500 200 520] /Border [0 0 0] /A << /S /URI /URI (file:///shared/report.txt) >> >>' },
      { num: 21, body: '<< /Type /Annot /Subtype /Link /Rect [72 460 200 480] /Border [0 0 0] /A << /S /JavaScript /JS (app.alert\\(1\\);) >> >>' },
    ],
  });
  expect((await stamp(input, { text: 'x' })).report.activeContent).toEqual(['javascript', 'uri', 'uriOther']);
});

test('the stamp is drawn in the colour space of the PDF/A output intent: gray, RGB, CMYK; RGB without one', async () => {
  const cases = [
    ['rgb', /^[\d.]+ [\d.]+ [\d.]+ rg$/],
    ['gray', /^[\d.]+ g$/],
    ['cmyk', /^[\d.]+ [\d.]+ [\d.]+ [\d.]+ k$/],
  ] as const;
  for (const [space, operator] of cases) {
    const input = pdfaInvoice({ title: `Intent ${space}`, space });
    const { bytes, report } = await stamp(input, { text: 'Beleg' });
    expect(report.pdfaClaim, space).toBe(true);
    const colours = stampColours(input, bytes);
    expect(colours.length, space).toBeGreaterThan(0);
    for (const c of colours) expect(c, space).toMatch(operator);
  }
  // The default grey in each space.
  expect(stampColours(stampCase('xref-table'), (await stamp(stampCase('xref-table'), { text: 'x' })).bytes)).toEqual(['0.35 0.35 0.35 rg']);
  const gray = pdfaInvoice({ space: 'gray' });
  expect(stampColours(gray, (await stamp(gray, { text: 'x' })).bytes)).toEqual(['0.35 g']);
  const cmyk = pdfaInvoice({ space: 'cmyk' });
  expect(stampColours(cmyk, (await stamp(cmyk, { text: 'x' })).bytes)).toEqual(['0 0 0 0.65 k']);
  // An output intent that is not for PDF/A does not decide: as with none, a calibrated grey (stamp-calibrated).
  const other = pdfaInvoice({ space: 'gray', subtype: 'GTS_PDFX' });
  expect(stampColours(other, (await stamp(other, { text: 'x' })).bytes)).toEqual(['/IvStamp cs 0.35 sc']);
});
