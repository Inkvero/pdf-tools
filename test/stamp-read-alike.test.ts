// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page's contents are stamped only when every reader splits them into the same operators: pdf.js, poppler and
// MuPDF lex some words, numbers and stream boundaries differently, and then count the page's q and Q differently, so
// that no wrapping is right for all of them. Each such form is refused, DAMAGED, "page contents that readers read
// differently". Each form readers read alike is stamped, and the stamp is drawn by every reader.

import { stamp } from '../src/index.ts';
import { READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
import { availableReaders, darkPixels, extractText, render } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

/** One 595 by 842 page whose /Contents holds `streams`, with `resources` and further `objects`. */
function page(streams: string[], resources = '', objects: PdfObject[] = []): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents [${streams.map((_, i) => `${10 + i} 0 R`).join(' ')}] >>` },
      ...streams.map((stream, i) => ({ num: 10 + i, dict: '', stream })),
      ...objects,
    ],
  });
}

const refused = async (name: string, streams: string[]): Promise<void> => {
  const e = await expectCode(stamp(page(streams), { text: 'x' }), 'DAMAGED');
  expect(e.details, name).toEqual({ reason: READ_DIFFERENTLY });
};

describe('page contents that readers read differently are refused', () => {
  it('a number written against letters, a word pdf.js splits at an operator, a number of another form', async () => {
    // pdf.js and poppler read "0q" as 0 and q, MuPDF as one unknown word.
    for (const word of ['0q', '1Q', '.5BT', '2ET']) await refused(word, [`q 1 0 0 rg ${word} Q\n`]);
    // pdf.js ends a word where it is a known operator and goes on as a new one: "qq" is q q to it, one word to the others.
    for (const word of ['qq', 'QQ', 'qQ', 'nq', 'fQ', 'ETq', 'BTq', 'reQ', '\x80q']) await refused(JSON.stringify(word), [`q 1 0 0 rg ${word} Q\n`]);
    // Numbers pdf.js stops at or reads otherwise: no digit, a second sign, a second point.
    for (const word of ['-q', '+', '.', '--5', '1.2.3', '+-1']) await refused(word, [`q ${word} Q\n`]);
    // A word longer than 128 bytes: pdf.js stops there.
    await refused('long word', [`q ${'a'.repeat(129)} Q\n`]);
  });

  it('a ) outside a string: pdf.js stops reading the page there', async () => {
    await refused(')', ['q 1 0 0 rg ) 10 10 50 50 re f Q\n']);
  });

  it('a comment, string, hex string, inline image or word left open at the end of a stream that is not the last', async () => {
    await refused('comment', ['q % a comment', ' Q 1 0 0 rg\n']);
    await refused('string', ['q BT /F1 1 Tf (ab', 'c) Tj ET Q\n']);
    await refused('hex string', ['q BT /F1 1 Tf <61', '62> Tj ET Q\n']);
    await refused('inline image', ['q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80', ' EI Q\n']);
    await refused('word', ['q 1 0 0 rg B', 'T ET Q\n']);
    await refused('word, empty stream, word', ['q', '', 'Q\n']);
  });

  it('ID followed by a delimiter instead of white space', async () => {
    await refused('ID(', ['q BI /W 1 /H 1 /BPC 8 /CS /G ID(\x80 EI Q\n']);
  });
});

describe('page contents that readers read alike are stamped, and the stamp is drawn by every reader', () => {
  const cases: [string, Uint8Array][] = [
    ['q and Q with operands', page(['q 2 0 0 2 0 0 cm 1 q 0 0 1 rg 10 10 50 50 re f 1 Q Q\n'])],
    ['q and Q inside BX and EX, with an unknown operator', page(['BX q 0 0 1 rg xyz 10 10 50 50 re f Q EX\n'])],
    ['q and Q inside an array and a dictionary', page(['q [ q Q Q ] pop << /A q /B Q >> pop 0 0 1 rg 10 10 50 50 re f Q\n'])],
    ['names that read like operators', page(['q /q /Q /BT /ET pop pop pop pop 0 0 1 rg 10 10 50 50 re f Q\n'])],
    ['strings with nested parentheses, escapes and operators in them', page(['q BT /F1 12 Tf 100 700 Td (a \\) Q (b q) c) Tj <5120> Tj ET Q\n'], '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>')],
    ['NUL between words', page(['q\x000 0 1 rg\x0010 10 50 50 re f\x00Q\n'])],
    ['>, ], } and >> with nothing open', page(['q > ] } >> 0 0 1 rg 10 10 50 50 re f Q\n'])],
    ['an array and a dictionary across a stream boundary', page(['q [ 1 2', ' 3 ] pop << /A', ' 1 >> pop 0 0 1 rg 10 10 50 50 re f Q\n'])],
    ['words that end at a stream boundary with white space after it', page(['q 0 0 1 rg', ' 10 10 50 50 re f', '\nQ\n'])],
    ['a comment that ends in its stream, and one at the end of the last stream', page(['q % first\n0 0 1 rg 10 10 50 50 re f', '\nQ % last'])],
    ['text rendering mode 3, a clip and a transform left on', page(['3 Tr 2 0 0 2 100 100 cm 0 0 10 10 re W n 0 0 1 rg 0 0 10 10 re f\n'])],
    ['an unbalanced q inside a form', page(['q /Fm1 Do Q 0 0 1 rg 10 10 50 50 re f\n'], '/XObject << /Fm1 20 0 R >>', [{ num: 20, dict: '/Type /XObject /Subtype /Form /BBox [0 0 595 842]', stream: 'q q 3 0 0 3 0 0 cm 0 0 0 0 re W n 0 1 0 rg 0 0 20 20 re f' }])],
    ['an open text object, marked content and a stray Q', page(['/Span BMC 1 0 0 rg 2 0 0 2 0 0 cm Q BT /F1 1 Tf\n'], '/Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>')],
  ];
  it.each(cases)('%s', async (_name, input) => {
    const { bytes } = await stamp(input, { text: 'MMMMMMMMMM', size: 12 });
    for (const tool of availableReaders()) {
      // Unknown operators and stray delimiters: MuPDF reads past them, and says so in its exit status.
      expect((await extractText(tool, bytes, true)).join(' '), tool).toContain('MMMMMMMMMM');
      if (tool === 'pdfjs') continue;
      // The stamp's line: 24 points from the left, its baseline 12 points above the bottom of the 842-point page.
      expect(darkPixels(await render(tool, bytes, 0, true), 24, 842 - 12 - 10, 24 + 90, 842 - 12), tool).toBeGreaterThan(50);
    }
  });
});
