// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The stamp writes a new version of each page: its own entries, the inherited /MediaBox and /CropBox, and its
// resources, copied shallowly with the direct dictionaries and arrays they hold. A number written there as a real with
// a whole value (`/F 2.0`, `/LC 1.0`, `[/Indexed /DeviceRGB 1.0 <...>]`) is written as a real again: poppler, and
// MuPDF for some keys, read a key that wants an integer as absent when it is written as a real, so writing `2` for
// `2.0` would change how they show the page. Each case gives the same pixels outside the stamp before and after. A
// `/Rotate` written as a real is refused instead (test/stamp-rotate.test.ts): the stamp is placed for one rotation.

import { stamp } from '../src/index.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { buildPdf, text, type PdfObject } from './support/build.ts';
import { availableReaders, extractText, render } from './support/readers.ts';
import { expectCode, hasTool, qpdfTransform } from './support/tools.ts';

/** A 200 by 300 page with `page` entries, under a node with `node` entries, and further objects. */
function file(page: string, node = '', objects: PdfObject[] = []): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 ${node}>>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R ${page} /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: '0 0 1 rg 30 200 40 40 re f\n' },
      ...objects,
    ],
  });
}

/** Pixels that differ, above the bottom 40 rows (where the stamp is), between two drawings of a page. */
function changedAboveStamp(a: { width: number; height: number; rgba: Uint8Array }, b: { width: number; height: number; rgba: Uint8Array }): number {
  if (a.width !== b.width || a.height !== b.height) return Number.POSITIVE_INFINITY;
  let n = 0;
  for (let i = 0; i < a.width * (a.height - 40) * 4; i += 4) if (a.rgba[i] !== b.rgba[i] || a.rgba[i + 1] !== b.rgba[i + 1] || a.rgba[i + 2] !== b.rgba[i + 2]) n += 1;
  return n;
}

/** Pure blue pixels (the page's square), or infinity when the two drawings differ in size. */
function blueSquare(a: { width: number; height: number; rgba: Uint8Array }, b: { width: number; height: number; rgba: Uint8Array }): [number, number] {
  if (a.width !== b.width || a.height !== b.height) return [a.width * 10_000 + a.height, b.width * 10_000 + b.height];
  const blue = (img: { rgba: Uint8Array }): number => {
    let n = 0;
    for (let i = 0; i < img.rgba.length; i += 4) if (img.rgba[i] < 50 && img.rgba[i + 1] < 50 && img.rgba[i + 2] > 200) n += 1;
    return n;
  };
  return [blue(a), blue(b)];
}

/**
 * Stamps `input`, checks the update holds `written`, and that every reader shows the page as before outside the stamp:
 * the same pixels above the bottom 40 rows, or, with `rotated` (a rotation some reader reads as none, so that the stamp
 * is drawn on another side of the page for it), the same size and the same blue square.
 */
async function keeps(name: string, input: Uint8Array, written: string[], rotated = false): Promise<void> {
  const { bytes } = await stamp(input, { text: 'Received' });
  const update = text(bytes.subarray(input.length));
  for (const w of written) expect(update, `${name}: ${w}`).toContain(w);
  for (const tool of availableReaders()) {
    expect((await extractText(tool, bytes)).join(' '), `${name}: ${tool}`).toContain('Received');
    if (tool === 'pdfjs') continue;
    const before = await render(tool, input, 0);
    const after = await render(tool, bytes, 0);
    if (rotated) {
      const [a, b] = blueSquare(before, after);
      expect(b, `${name}: ${tool}`).toBe(a);
      expect(a, `${name}: ${tool}`).toBeGreaterThan(1000);
    } else expect(changedAboveStamp(before, after), `${name}: ${tool}`).toBe(0);
  }
}

describe('numbers written as reals in what the stamp copies are written as reals again', () => {
  it('an annotation flag in a direct annotation', async () => {
    for (const flag of ['2.0', '6.0', '32.0']) {
      const annotation = `/Annots [<< /Type /Annot /Subtype /Square /Rect [24 150 169 250] /F ${flag} /AP << /N 20 0 R >> >>]`;
      const input = file(`/MediaBox [0 0 200 300] ${annotation}`, '', [{ num: 20, dict: '/Type /XObject /Subtype /Form /BBox [0 0 145 100]', stream: '0 0 1 rg 0 0 145 100 re f' }]);
      await keeps(`/F ${flag}`, input, [`/F ${flag}`]);
    }
  });

  it('line caps and joins in a direct graphics state', async () => {
    const input = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << /ExtGState << /G1 << /LW 16 /LC 1.0 /LJ 1.0 >> >> >> /Contents 4 0 R >>' },
        { num: 4, dict: '', stream: '/G1 gs 0 0 0 RG 40 150 m 160 150 l 160 260 l S\n' },
      ],
    });
    await keeps('ExtGState', input, ['/LC 1.0', '/LJ 1.0']);
  });

  it('but a page rotation written as a real, on the page or inherited, is refused', async () => {
    for (const rotate of ['90.0', '90.', '-90.0', '450.0']) {
      for (const input of [file(`/MediaBox [0 0 200 300] /Rotate ${rotate}`), file('/MediaBox [0 0 200 300]', `/Rotate ${rotate} `)]) {
        const e = await expectCode(stamp(input, { text: 'Received' }), 'DAMAGED');
        expect(e.details, rotate).toEqual({ reason: PAGE_TREE_REASONS.rotate, page: 1 });
      }
    }
  });

  it('a member of an array: the high value of an indexed colour space, and a box', async () => {
    const drawn = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200.0 300] /Resources << /ColorSpace << /Cs1 [/Indexed /DeviceRGB 1.0 <FF000000FF00>] >> >> /Contents 4 0 R >>' },
        { num: 4, dict: '', stream: '/Cs1 cs 1 sc 30 150 100 100 re f\n' },
      ],
    });
    await keeps('indexed', drawn, ['/DeviceRGB 1.0', '[0 0 200.0 300]']);
  });

  it('and whole numbers written as integers stay integers', async () => {
    const input = file('/MediaBox [0 0 200 300] /Rotate 90 /Annots [<< /Type /Annot /Subtype /Square /Rect [24 150 169 250] /F 2 >>]');
    await keeps('integers', input, ['/Rotate 90', '/F 2'], true);
    const update = text((await stamp(input, { text: 'Received' })).bytes.subarray(input.length));
    expect(update).not.toContain('90.0');
    expect(update).not.toContain('2.0');
  });

  it.runIf(hasTool('qpdf'))('in an encrypted file, whose copies are made anew', async () => {
    const annotation = '/Annots [<< /Type /Annot /Subtype /Square /Rect [24 150 169 250] /F 2.0 /C [0 0 1.0] /Contents (a note) >>]';
    const plainFile = file(`/MediaBox [0 0 200.0 300] ${annotation} /Resources << /ExtGState << /G1 << /LC 1.0 >> >> >>`);
    const input = qpdfTransform(plainFile, ['--encrypt', '', 'owner', '128', '--use-aes=y', '--', '--object-streams=disable']);
    const { bytes, report } = await stamp(input, { text: 'Received' });
    expect(report.encrypted).toBe(true);
    const decrypted = text(qpdfTransform(bytes, ['--decrypt', '--object-streams=disable']));
    for (const w of ['/MediaBox [ 0 0 200.0 300 ]', '/F 2.0', '/LC 1.0', '[ 0 0 1.0 ]']) expect(decrypted, w).toContain(w);
  });
});
