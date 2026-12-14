// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `readPageImage` with a stencil mask painted under a clip: the mask follows the same rule as the picture. A clip
// that cuts the mask (away, or in part) or that is set under a turned matrix is refused; a clip that holds the
// whole mask changes nothing. Every file is built here.

import { readPageImage } from '../src/index.ts';
import { buildPdf, type PdfObject } from './support/build.ts';

const IMAGE_DATA = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 4, 0, 4, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0xff, 0xd9]);
// A 16 x 16 stencil without a filter: two bytes a row.
const MASK_DATA = new Uint8Array(32).fill(0xaa);

const PICTURE = 'q 100 0 0 100 0 0 cm /Im0 Do Q\n';

function file(content: string, opts: { withMask?: boolean; maskLength?: number | string; extra?: PdfObject[] } = {}): Uint8Array {
  const withMask = opts.withMask ?? true;
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    {
      num: 3,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /Im0 4 0 R${withMask ? ' /Mk0 6 0 R' : ''} >> >> /Contents 5 0 R >>`,
    },
    {
      num: 4,
      dict: '/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode',
      stream: IMAGE_DATA,
    },
    { num: 5, dict: '', stream: content },
  ];
  if (withMask) {
    objects.push({
      num: 6,
      dict: '/Type /XObject /Subtype /Image /ImageMask true /Width 16 /Height 16 /BitsPerComponent 1',
      stream: MASK_DATA,
      ...(opts.maskLength !== undefined ? { length: opts.maskLength } : {}),
    });
  }
  objects.push(...(opts.extra ?? []));
  return buildPdf({ objects });
}

const paintMask = (clip: string): string => `${PICTURE}q ${clip}100 0 0 100 0 0 cm /Mk0 Do Q\n`;
const paintImage = (clip: string): string => `q ${clip}100 0 0 100 0 0 cm /Im0 Do Q\n`;

const refusal = { ok: false, pageIndex: 0, reason: 'NOT_WHOLE_PAGE', detail: 'clip' };

describe('readPageImage: a stencil mask under a clip', () => {
  const cases: [string, string][] = [
    ['a clip that lies outside the mask', '200 0 10 10 re W n '],
    ['a clip that holds only part of the mask', '0 0 50 100 re W n '],
    ['a clip that is 0.001 pt short of the mask', '0 0 99.999 100 re W n '],
  ];

  for (const [what, clip] of cases) {
    it(`the picture is refused under ${what}, and so is the mask`, async () => {
      expect(await readPageImage(file(paintImage(clip), { withMask: false }))).toEqual(refusal);
      expect(await readPageImage(file(paintMask(clip)))).toEqual(refusal);
    });
  }

  it('the mask is refused under a clip set under a turned matrix', async () => {
    const clip = '0 1 -1 0 0 0 cm 0 0 100 100 re W n 0 -1 1 0 0 0 cm ';
    const forImage = await readPageImage(file(paintImage(clip), { withMask: false }));
    expect(forImage).toEqual(refusal);
    const forMask = await readPageImage(file(paintMask(clip)));
    expect(forMask).toEqual(forImage);
  });

  it('the mask is refused under a clip written with a number out of bounds', async () => {
    const clip = '-50000 -50000 100001 100000 re W n ';
    expect(await readPageImage(file(paintImage(clip), { withMask: false }))).toEqual(refusal);
    expect(await readPageImage(file(paintMask(clip)))).toEqual(refusal);
  });

  it('the mask is read under a clip that holds all of it', async () => {
    const result = await readPageImage(file(paintMask('-10 -10 120 120 re W n ')));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mask).not.toBeNull();
  });

  it('the mask is read under a clip equal to it', async () => {
    const result = await readPageImage(file(paintMask('0 0 100 100 re W n ')));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mask).not.toBeNull();
  });

  it('a page without a mask is read as before', async () => {
    const result = await readPageImage(file(PICTURE, { withMask: false }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mask).toBeNull();
  });

  it('a mask whose /Length is an object holding a real number is refused as not a single reading', async () => {
    const bytes = file(paintMask(''), { maskLength: '7 0 R', extra: [{ num: 7, body: '32.0' }] });
    expect(await readPageImage(bytes)).toEqual({ ok: false, pageIndex: 0, reason: 'NOT_SINGLE_READING' });
  });
});
