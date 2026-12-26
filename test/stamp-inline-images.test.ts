// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page whose own content streams hold an inline image is refused: DAMAGED, "page contents with an inline image",
// with the page's number. Readers end an inline image's data by rules of their own (a length from the width and
// height, a filter's end mark, the first EI with or without white space after it, a look-ahead over what follows), so
// the q and Q after it may be counted differently and no wrapping is right for all of them. A reader starts an inline
// image only at the word BI, and pdf.js reads one inside an array or a dictionary too, and splits words such as "qBI";
// so the bytes BI in any word or name, at any nesting, outside strings, hex strings and comments, are refused. An
// inline image in a form or a Type 3 glyph the page reaches is refused too, as every stream reached through the
// resources is held to the page's rules; in an appearance stream it is stamped. A stray Q (more Q than q) is stamped:
// the wrapping's extra q turns it into a restore of the page's initial state in every reader.

import { stamp } from '../src/index.ts';
import { INLINE_IMAGE, REACHED_READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { buildPdf, flate, type PdfObject } from './support/build.ts';
import { availableReaders, darkPixels, extractText, render } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

/** One 595 by 842 page whose /Contents holds `streams`, with `resources` and further `objects`. */
function page(streams: (string | Uint8Array)[], resources = '', objects: PdfObject[] = [], pageExtra = ''): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents [${streams.map((_, i) => `${10 + i} 0 R`).join(' ')}] ${pageExtra}>>` },
      ...streams.map((stream, i) => (typeof stream === 'string' ? { num: 10 + i, dict: '', stream } : { num: 10 + i, dict: '/Filter /FlateDecode', stream })),
      ...objects,
    ],
  });
}

const refused = async (name: string, input: Uint8Array, at = 1): Promise<void> => {
  const e = await expectCode(stamp(input, { text: 'Received 2026-12-23' }), 'DAMAGED');
  expect(e.details, name).toEqual({ reason: INLINE_IMAGE, page: at });
};

/** Stamped, and the stamp's text found by every reader. */
const stamped = async (name: string, input: Uint8Array): Promise<Uint8Array> => {
  const { bytes, report } = await stamp(input, { text: 'MMMMMMMMMM', size: 12 });
  expect(report.pages, name).toBe(1);
  for (const tool of availableReaders()) expect((await extractText(tool, bytes, true)).join(' '), `${name}: ${tool}`).toContain('MMMMMMMMMM');
  return bytes;
};

const IMAGE = 'BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI';

describe('a page whose own contents hold an inline image is refused', () => {
  it('BI as an operator, ended or not, with every kind of filter', async () => {
    await refused('ended', page([`q 40 0 0 40 400 300 cm ${IMAGE} Q\n`]));
    await refused('at the end of the contents', page([`q Q ${IMAGE}`]));
    await refused('unended', page(['q BI /W 2 /H 2 /CS /G /BPC 8 ID \x00\xff\xff\x00']));
    await refused('a dictionary without ID', page(['q BI /W 1 /H 1\n']));
    for (const f of ['/AHx', '/A85', '/Fl', '/LZW', '/RL', '/CCF', '/DCT', '[/AHx /Fl]', '/ASCIIHexDecode', '/FlateDecode', '/JBIG2Decode', '/Unknown']) {
      await refused(f, page([`q BI /W 1 /H 1 /BPC 8 /CS /G /F ${f} ID \x80\x81 EI Q\n`]));
    }
    // In a compressed stream, and in the second of two streams.
    await refused('flate', page([flate(`q ${IMAGE} Q\n`)]));
    await refused('second stream', page(['q 1 0 0 rg\n', `${IMAGE}\nQ\n`]));
  });

  it('the forms that some reader ends elsewhere than another', async () => {
    // pdf.js runs the first image on to the second EI when "[", a tab or a comment with a byte outside ASCII follows.
    for (const after of ['\n[] 0 d', '\n\t', '\n%\xe9\n']) {
      await refused(JSON.stringify(after), page([`0 0 1 rg 20 60 100 100 re f q 1 0 0 1 5000 5000 cm q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI${after} Q Q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI\n`]));
    }
    // poppler ends filtered data at the first EI, with no white space needed after it.
    await refused('EI in filtered data', page([`q BI /W 1 /H 1 /BPC 8 /CS /G /F /Fl ID ${Buffer.from(flate('\x80')).toString('latin1')}EIq 1 0 0 1 5000 5000 cm q EI\nQ\n`]));
  });

  it('BI inside an array or a dictionary, at any nesting', async () => {
    await refused('array', page([`q [ ${IMAGE} ] pop Q\n`]));
    await refused('dictionary value', page(['q << /A BI >> pop Q\n']));
    await refused('deep', page(['q [ [ << /K [ << /L BI >> ] >> ] ] pop Q\n']));
    await refused('TJ array', page(['q BT [ (a) BI (b) ] TJ ET Q\n']));
  });

  it('the bytes BI inside a longer word, at any nesting, and in a name', async () => {
    for (const word of ['qBI', '1BI', 'BIq', '\xffBI', 'xBIy', 'BII']) {
      await refused(JSON.stringify(word), page([`q ${word} Q\n`]));
      await refused(`[${JSON.stringify(word)}]`, page([`q [ ${word} ] pop Q\n`]));
      await refused(`<<${JSON.stringify(word)}>>`, page([`q << /A ${word} >> pop Q\n`]));
    }
    // Names count too: pdf.js's lexer reads a name to its end, but nothing is left to chance.
    await refused('/BI', page(['q /BI gs Q\n']));
    await refused('/XBIY', page(['q [ /XBIY ] pop Q\n']));
    // Past the longest word that is kept (128 bytes), and as its last two bytes.
    await refused('long word', page([`q [ ${'a'.repeat(300)}BI${'b'.repeat(10)} ] pop Q\n`]));
    await refused('long word end', page([`q [ ${'a'.repeat(127)}BI ] pop Q\n`]));
  });

  it('a B and an I on the two sides of a join of two streams', async () => {
    await refused('B | I', page(['q 1 0 0 rg B', `I /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI Q\n`]));
    await refused('B | empty | I', page(['q [ B', '', 'I ] pop Q\n']));
  });

  it('with the number of the page that holds it', async () => {
    const input = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 595 842] >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 10 0 R >>' },
        { num: 4, body: '<< /Type /Page /Parent 2 0 R /Contents 10 0 R >>' },
        { num: 5, body: '<< /Type /Page /Parent 2 0 R /Contents 11 0 R >>' },
        { num: 10, dict: '', stream: '0 0 1 rg 10 10 50 50 re f\n' },
        { num: 11, dict: '', stream: `q ${IMAGE} Q\n` },
      ],
    });
    await refused('third page', input, 3);
  });

  it('a large inline dictionary is refused at its BI, without keeping its words', async () => {
    const words = '/W 1 '.repeat(400_000);
    await refused('large dictionary', page([flate(`q BI ${words}/H 1 /BPC 8 /CS /G ID \x80 EI Q\n`)]));
  });
});

describe('BI that no reader reads as an operator is stamped', () => {
  it('in a string, a hex string or a comment', async () => {
    await stamped('string', page(['q BT (BI) Tj (a BI b \\(BI\\)) Tj ET Q 0 0 1 rg 10 10 50 50 re f\n']));
    await stamped('hex string', page(['q BT <42 49> Tj <4249> Tj ET Q 0 0 1 rg 10 10 50 50 re f\n']));
    await stamped('comment', page([`q % ${IMAGE}\n0 0 1 rg 10 10 50 50 re f Q\n`]));
    // A B and an I apart.
    await stamped('B, I', page(['q 0 0 1 rg 10 10 50 50 re B /I pop Q\n']));
  });
});

describe('an inline image in a stream of its own', () => {
  const ended = `q 40 0 0 40 0 0 cm ${IMAGE} Q`;
  const unended = 'q 40 0 0 40 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G ID \x80';
  // Review B's forms: pdf.js runs the first image on to the second EI; poppler ends filtered data at a bare EI.
  const runOn = 'q 1 0 0 1 5000 5000 cm q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI\n[] 0 d Q Q BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI\n';
  const bareEi = `q BI /W 1 /H 1 /BPC 8 /CS /G /F /Fl ID ${Buffer.from(flate('\x80')).toString('latin1')}EIq 1 0 0 1 5000 5000 cm q EI\n`;
  const kinds: [string, string][] = [['ended', ended], ['unended', unended], ['run on', runOn], ['bare EI', bareEi]];

  // A form or a Type 3 glyph the page reaches is held to the page's rules, the inline-image rule included.
  it.each(kinds)('a form: %s', async (name, content) => {
    const form: PdfObject = { num: 20, dict: '/Type /XObject /Subtype /Form /BBox [0 0 595 842]', stream: content };
    const e = await expectCode(stamp(page(['q /Fm1 Do Q 0 0 1 rg 300 300 50 50 re f\n'], '/XObject << /Fm1 20 0 R >>', [form]), { text: 'Received 2026-12-23' }), 'DAMAGED');
    expect(e.details, name).toEqual({ reason: REACHED_READ_DIFFERENTLY, page: 1 });
  });

  it.each(kinds)('a Type 3 glyph: %s', async (name, content) => {
    const font = '/Font << /T3 << /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 21 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >> >>';
    const e = await expectCode(stamp(page(['q BT /T3 50 Tf 300 300 Td (a) Tj ET Q\n'], font, [{ num: 21, dict: '', stream: `1000 0 0 0 1000 1000 d1 ${content}` }]), { text: 'Received 2026-12-23' }), 'DAMAGED');
    expect(e.details, name).toEqual({ reason: REACHED_READ_DIFFERENTLY, page: 1 });
  });

  // An appearance stream is not reached through the resources: it is drawn after the page, in a state of its own.
  it.each(kinds)('an appearance stream: %s', async (name, content) => {
    const annotation = '/Annots [<< /Type /Annot /Subtype /Square /Rect [300 300 350 350] /AP << /N 22 0 R >> >>]';
    await stamped(name, page(['0 0 1 rg 10 10 50 50 re f\n'], '', [{ num: 22, dict: '/Type /XObject /Subtype /Form /BBox [0 0 50 50]', stream: content }], annotation));
  });
});

describe('a stray Q', () => {
  it('is stamped, and every reader then draws the page as MuPDF, which obeys it, does', async () => {
    // A Q with no q before it, after a change of colour and scale. pdf.js and poppler ignore it and draw the square
    // red and twice as large; MuPDF obeys it and draws it black at its size. Stamped, the wrapping's extra q makes it
    // a restore, so every reader draws it as MuPDF does.
    const input = page(['1 0 0 rg 2 0 0 2 0 0 cm Q 100 150 100 100 re f\n']);
    const { bytes } = await stamp(input, { text: 'Received 2026-12-23' });
    for (const tool of availableReaders()) {
      for (const p of await extractText(tool, bytes)) expect(p, tool).toContain('Received');
      if (tool === 'pdfjs') continue;
      // The square as drawn in the initial state: black, at 100 to 200 by 150 to 250 points (from the bottom).
      const square = [100 + 5, 842 - 250 + 5, 200 - 5, 842 - 150 - 5] as const;
      expect(darkPixels(await render(tool, input, 0), ...square), `${tool} before`).toBe(tool === 'mutool' ? 90 * 90 : 0);
      expect(darkPixels(await render(tool, bytes, 0), ...square), `${tool} after`).toBe(90 * 90);
    }
  });
});
