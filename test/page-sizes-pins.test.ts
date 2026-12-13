// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The page sizes `inspect` reports, pinned for page trees of unusual shapes: inherited and replaced boxes and
// rotations, values that are not usable, kids given directly, a node that is a page by its shape only. The walk
// over the page tree is shared with `readPageImage`; what `inspect` reports must stay as it was.

import { inspect } from '../src/index.ts';
import { buildPdf } from './support/build.ts';

const tree = (objects: { num: number; body: string }[]): Uint8Array => buildPdf({ objects: [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }, ...objects] });

const CASES: { name: string; objects: { num: number; body: string }[]; sizes: { w: number; h: number; rotate: number }[]; repaired?: boolean }[] = [
  {
    name: 'boxes and rotations inherited through two levels and replaced on the way',
    objects: [
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 6 0 R 7 0 R] /Count 4 /MediaBox [0 0 300 400] /Rotate 90 >>' },
      { num: 3, body: '<< /Type /Pages /Parent 2 0 R /Kids [4 0 R 5 0 R] /Count 2 /MediaBox [10 20 110 220] >>' },
      { num: 4, body: '<< /Type /Page /Parent 3 0 R >>' },
      { num: 5, body: '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 50 60] /Rotate 180 >>' },
      { num: 6, body: '<< /Type /Page /Parent 2 0 R /Rotate 0 >>' },
      { num: 7, body: '<< /Type /Page /Parent 2 0 R /MediaBox [400 300 0 0] /Rotate -90 >>' },
    ],
    sizes: [
      { w: 100, h: 200, rotate: 90 },
      { w: 50, h: 60, rotate: 180 },
      { w: 300, h: 400, rotate: 0 },
      { w: 400, h: 300, rotate: 270 },
    ],
  },
  {
    name: 'values that are not usable fall back to what is inherited, or to the defaults',
    objects: [
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R] /Count 5 /MediaBox [0 0 300 400] /Rotate 90 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 50] /Rotate /Ninety >>' },
      { num: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 /a 50] /Rotate 45 >>' },
      { num: 5, body: '<< /Type /Page /Parent 2 0 R /MediaBox [1 2 31 42 99] /Rotate 450 >>' },
      { num: 6, body: '<< /Type /Page /Parent 2 0 R /MediaBox 8 0 R /Rotate 9 0 R >>' },
      { num: 7, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10.5 20.25] /Rotate 90.0 >>' },
      { num: 8, body: '[0 0 70 80]' },
      { num: 9, body: '270' },
    ],
    sizes: [
      { w: 300, h: 400, rotate: 90 },
      { w: 300, h: 400, rotate: 0 },
      { w: 30, h: 40, rotate: 90 },
      { w: 70, h: 80, rotate: 270 },
      { w: 10.5, h: 20.25, rotate: 90 },
    ],
  },
  {
    name: 'no box anywhere is US Letter',
    objects: [
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
    ],
    sizes: [{ w: 612, h: 792, rotate: 0 }],
  },
  {
    name: 'a kid written directly, a node without /Type, and a node that has no /Kids',
    objects: [
      { num: 2, body: '<< /Type /Pages /Kids [<< /Type /Page /MediaBox [0 0 11 12] >> 3 0 R 4 0 R] /Count 3 /MediaBox [0 0 21 22] >>' },
      { num: 3, body: '<< /Kids [<< /MediaBox [0 0 31 32] >>] >>' },
      { num: 4, body: '<< /Type /Pages /Parent 2 0 R /Rotate 180 >>' },
    ],
    sizes: [
      { w: 11, h: 12, rotate: 0 },
      { w: 31, h: 32, rotate: 0 },
      { w: 21, h: 22, rotate: 180 },
    ],
  },
  {
    name: 'a kid that is not a dictionary is left out, and the file counts as repaired',
    objects: [
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 5 4 0 R] /Count 2 /MediaBox [0 0 21 22] >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
      { num: 4, body: '(not a page)' },
    ],
    sizes: [{ w: 21, h: 22, rotate: 0 }],
    repaired: true,
  },
  {
    name: 'a page that has /Kids is still one page',
    objects: [
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 21 22] >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /Kids [4 0 R] >>' },
      { num: 4, body: '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 1 1] >>' },
    ],
    sizes: [{ w: 21, h: 22, rotate: 0 }],
  },
];

describe('the page sizes inspect reports', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const result = await inspect(tree(c.objects));
      expect(result.pageSizes).toEqual(c.sizes);
      expect(result.pages).toBe(c.sizes.length);
      expect(result.structure.repaired).toBe(c.repaired ?? false);
    });
  }

  it('fails for a page tree that loops, and for one with more pages than the limit', async () => {
    const loop = tree([
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>' },
    ]);
    await expect(inspect(loop)).rejects.toMatchObject({ code: 'DAMAGED', details: { reason: 'page tree loop' } });
    const two = tree([
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
    ]);
    expect((await inspect(two)).pages).toBe(2);
    await expect(inspect(two, { limits: { maxPages: 1 } })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', details: { limit: 'maxPages', value: 1 } });
  });
});
