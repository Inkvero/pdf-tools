// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Where a page's inline image ends (refused as page contents that readers read differently), and a stray Q. Readers find the end of an inline image's data in different ways:
// pdf.js at the filter's end mark (ASCIIHex, ASCII85) or else at the first EI followed by white space and an operator;
// poppler and MuPDF after the bytes that the width and height give (unfiltered data). Where these disagree, readers
// count the q and Q after the image differently, and no wrapping is right for all of them: such a page is DAMAGED.
// Every other inline image is stamped as before. A stray Q (more Q than q) is stamped: the wrapping's extra q turns
// it into a restore of the page's initial state in every reader.

import { stamp } from '../src/index.ts';
import { READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { buildPdf } from './support/build.ts';
import { availableReaders, darkPixels, extractText, render } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

/** One 595 by 842 page with `content`, and `colourSpaces` as its /ColorSpace resources. */
function onePage(content: string, colourSpaces = ''): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${colourSpaces ? `/ColorSpace << ${colourSpaces} >>` : ''} >> /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: content },
    ],
  });
}

const refused = async (content: string, colourSpaces = ''): Promise<void> => {
  const e = await expectCode(stamp(onePage(content, colourSpaces), { text: 'Received 2026-12-23' }), 'DAMAGED');
  expect(e.details, content).toEqual({ reason: READ_DIFFERENTLY });
};
const stamped = async (content: string, colourSpaces = ''): Promise<void> => {
  const { report } = await stamp(onePage(content, colourSpaces), { text: 'Received 2026-12-23' });
  expect(report.pages, content).toBe(1);
};

describe('an inline image whose end the readers find in different places', () => {
  it('is refused when an EI without white space before it ends the data for the readers', async () => {
    // A 1 by 1 grey image of one byte, followed directly by EI: every reader ends it there, the q after it counts.
    await refused('1 0 0 1 2000 2000 cm BI /W 1 /H 1 /BPC 8 /CS /G ID \x80EI q 0 g BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI\n');
    await refused('0 0 1 rg 10 150 30 30 re f 0.5 0 0 0.5 150 0 cm BI /W 1 /H 1 /BPC 8 /CS /G ID \x80EI q 0 g BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI\n0 1 0 rg 10 10 30 30 re f\n');
  });

  it('is refused when the width and height give another length than the EI', async () => {
    // 4 bytes by the width, and " EI " already after the first.
    await refused('q BI /W 4 /H 1 /BPC 8 /CS /G ID \x00 EI \x00 EI Q\n');
    // 1 byte by the width, 3 before the EI (NUL would be white space after the byte: these are not).
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G ID \x01\x02\x03 EI Q\n');
    // Long keys, a colour space of three components, and one of the page's resources.
    await refused('q BI /Width 2 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceRGB ID \x01\x02\x03 EI Q\n');
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /Cs1 ID \x01 EI Q\n', '/Cs1 /DeviceRGB');
    // An image mask: one bit a pixel.
    await refused('q BI /W 17 /H 1 /IM true ID \x01 EI Q\n');
  });

  it('is refused when the filter ends the data elsewhere than the EI', async () => {
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F /AHx ID 80>00 EI Q\n');
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F [/ASCIIHexDecode] ID 8 EI 0> EI Q\n');
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F /A85 ID ;)~>x EI Q\n');
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F /ASCII85Decode ID ;) EI ~> EI Q\n');
    // A JPEG ends at its EOI marker for pdf.js.
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID \xff\xd8\xff\xd9xx EI Q\n');
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID \xff\xd8 EI Q\n');
  });

  it('is refused when the data holds EI and white space before the end, or the EI is followed by no operator', async () => {
    // A filter without an end mark the walk knows: only the EI counts.
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G /F /Fl ID xyEI\nab EI Q\n');
    // After the EI, a word that is no operator: pdf.js reads on to a later EI.
    await refused('q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI foo Q\n');
  });

  it('is stamped as before when the ends agree', async () => {
    await stamped('q 40 0 0 40 400 300 cm BI /W 2 /H 2 /CS /G /BPC 8 ID \x00\xff\xff\x00 EI Q\n');
    await stamped('q BI /W 2 /H 1 /BPC 8 /CS /RGB ID \x01\x02\x03\x04\x05\x06\n EI Q\n');
    await stamped('q BI /W 1 /H 1 /BPC 8 /CS /Cs1 ID \x01\x02\x03 EI Q\n', '/Cs1 /DeviceRGB');
    await stamped('q BI /W 9 /H 2 /IM true ID \x00\x00\x00\x00 EI Q\n');
    await stamped('q BI /W 1 /H 1 /BPC 8 /CS /G /F /AHx ID 80> EI Q\n');
    await stamped('q BI /W 1 /H 1 /BPC 8 /CS /G /F [/A85] ID ;)~>\n EI Q\n');
    await stamped('q BI /W 1 /H 1 /BPC 8 /CS /G /F /Fl ID xy EI Q\n');
    await stamped('q BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID \xff\xd8\x01\xff\xd9\n EI Q\n');
    // The EI at the end of the contents, and EI followed by an operand.
    await stamped('q 1 0 0 1 0 0 cm Q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI');
    await stamped('BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI 0 g');
    // A colour space whose components cannot be known: the length is not checked, the EI is.
    await stamped('q BI /W 1 /H 1 /BPC 8 /CS /Missing ID \x01\x02 EI Q\n');
  });
});

describe('a stray Q', () => {
  it('is stamped, and every reader then draws the page as MuPDF, which obeys it, does', async () => {
    // A Q with no q before it, after a change of colour and scale. pdf.js and poppler ignore it and draw the square
    // red and twice as large; MuPDF obeys it and draws it black at its size. Stamped, the wrapping's extra q makes it
    // a restore, so every reader draws it as MuPDF does.
    const input = onePage('1 0 0 rg 2 0 0 2 0 0 cm Q 100 150 100 100 re f\n');
    const { bytes } = await stamp(input, { text: 'Received 2026-12-23' });
    for (const tool of availableReaders()) {
      for (const page of await extractText(tool, bytes)) expect(page, tool).toContain('Received');
      if (tool === 'pdfjs') continue;
      // The square as drawn in the initial state: black, at 100 to 200 by 150 to 250 points (from the bottom).
      const square = [100 + 5, 842 - 250 + 5, 200 - 5, 842 - 150 - 5] as const;
      expect(darkPixels(await render(tool, input, 0), ...square), `${tool} before`).toBe(tool === 'mutool' ? 90 * 90 : 0);
      expect(darkPixels(await render(tool, bytes, 0), ...square), `${tool} after`).toBe(90 * 90);
    }
  });
});
