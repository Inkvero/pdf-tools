// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `readPageImage` with a stencil mask on a page that has a crop box: the mask is held to what a reader shows
// (the crop box), as the picture is. A mask in the band between the media box and the crop box, or reaching
// across the crop box edge, is refused. The orientation of a mask (mirrored or turned half a turn) is neither
// checked nor reported. Every file is built here.

import { readPageImage } from '../src/index.ts';
import { buildPdf } from './support/build.ts';

const IMAGE_DATA = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 4, 0, 4, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0xff, 0xd9]);
// A 16 x 16 stencil without a filter, two bytes a row: the right half of every row painted.
const MASK_DATA = new Uint8Array(32).fill(0);
for (let i = 0; i < 32; i += 2) MASK_DATA[i] = 0xff;

function file(content: string, box: { media: string; crop?: string } = { media: '0 0 100 100', crop: '1 0 100 100' }): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      {
        num: 3,
        body: `<< /Type /Page /Parent 2 0 R /MediaBox [${box.media}]${box.crop ? ` /CropBox [${box.crop}]` : ''} /Resources << /XObject << /Im0 4 0 R /Mk0 6 0 R >> >> /Contents 5 0 R >>`,
      },
      {
        num: 4,
        dict: '/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode',
        stream: IMAGE_DATA,
      },
      { num: 5, dict: '', stream: content },
      { num: 6, dict: '/Type /XObject /Subtype /Image /ImageMask true /Width 16 /Height 16 /BitsPerComponent 1', stream: MASK_DATA },
    ],
  });
}

// The picture fills the crop box (x from 1 to 100).
const PICTURE = 'q 99 0 0 100 1 0 cm /Im0 Do Q\n';
const paint = (mask: string, clip = ''): string => `${PICTURE}q ${clip}${mask} cm /Mk0 Do Q\n`;
const refused = { ok: false, pageIndex: 0, reason: 'OTHER_CONTENT', detail: 'images' };

describe('readPageImage: a stencil mask and the crop box', () => {
  it('a mask wholly in the band outside the crop box is refused', async () => {
    expect(await readPageImage(file(paint('1 0 0 100 0 0')))).toEqual(refused);
  });

  it('the same mask under a clip that holds it is refused', async () => {
    expect(await readPageImage(file(paint('1 0 0 100 0 0', '0 0 1 100 re W n ')))).toEqual(refused);
    expect(await readPageImage(file(paint('1 0 0 100 0 0', '0 0 100 100 re W n ')))).toEqual(refused);
  });

  it('a mask reaching across the crop box edge is refused', async () => {
    expect(await readPageImage(file(paint('10 0 0 100 0.5 0')))).toEqual(refused);
  });

  it('a mask exactly at the crop box is read', async () => {
    const result = await readPageImage(file(paint('99 0 0 100 1 0')));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mask).not.toBeNull();
  });

  it('a mask inside the crop box is read', async () => {
    const result = await readPageImage(file(paint('50 0 0 100 40 0')));
    expect(result.ok).toBe(true);
  });

  it('a full-page mask on a page without a crop box is read', async () => {
    const bytes = file(`q 100 0 0 100 0 0 cm /Im0 Do Q\nq 100 0 0 100 0 0 cm /Mk0 Do Q\n`, { media: '0 0 100 100' });
    const result = await readPageImage(bytes);
    expect(result.ok).toBe(true);
  });
});

describe('readPageImage: the orientation of a mask is not reported', () => {
  const upright = 'q 100 0 0 100 0 0 cm /Im0 Do Q\nq 100 0 0 100 0 0 cm /Mk0 Do Q\n';
  const turned = 'q 100 0 0 100 0 0 cm /Im0 Do Q\nq -100 0 0 -100 100 100 cm /Mk0 Do Q\n';
  const mirrored = 'q 100 0 0 100 0 0 cm /Im0 Do Q\nq -100 0 0 100 100 0 cm /Mk0 Do Q\n';
  const box = { media: '0 0 100 100' };

  it('an upright mask, one turned half a turn and a mirrored one give the same result', async () => {
    const a = await readPageImage(file(upright, box));
    const b = await readPageImage(file(turned, box));
    const c = await readPageImage(file(mirrored, box));
    expect(a.ok).toBe(true);
    if (a.ok) expect(a.mask).not.toBeNull();
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});
