// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Objects written so that a strict parser would pass over them while other readers (pdf.js, qpdf) read
// them: object headers that are not plain integers, and objects with syntax pdf-lib's parser refuses. Each
// must be counted, or the file refused; never a clean report.

import { inspect, PdfToolsError, type Inspection } from '../src/index.ts';
import { buildPdf, rawPdf, text, latin1 } from './support/build.ts';
import { core, coreEntries, GLITCHES, HEADER_FORMS, INVALID_FORMS, inSequence, inStream, launch } from './support/forms.ts';
import { expectActive } from './support/kinds.ts';
import { expectCode } from './support/tools.ts';
import { mismatchFile, streamFile } from './support/streams.ts';
import { hiddenFile, hiddenNameFile } from './support/hidden.ts';

/** Expects the launch action to be counted, the reference to it to count as unresolved, or the file refused as DAMAGED. */
async function countedOrRefused(bytes: Uint8Array): Promise<Inspection | undefined> {
  try {
    const r = await inspect(bytes);
    expect(r.active.launch + r.active.unresolved).toBeGreaterThanOrEqual(1);
    return r;
  } catch (error) {
    expect(error).toBeInstanceOf(PdfToolsError);
    expect((error as PdfToolsError).code).toBe('DAMAGED');
    return undefined;
  }
}

describe('object headers that are integers written unusually', () => {
  for (const f of HEADER_FORMS) {
    // A comment between the tokens of a header: a reader may take another number, so it also counts unresolved.
    const commented = /\d\s*%/.test(f.header) ? { unresolved: 1 } : {};
    it(`in the sequence of objects: ${f.name}`, async () => {
      expectActive(await inspect(inSequence(f.header, launch, f.marker)), { launch: 1, ...commented });
    });
    it(`inside unused stream data, at a cross-reference offset: ${f.name}`, async () => {
      expectActive(await inspect(inStream(f.header, launch, f.marker)), { launch: 1, ...commented });
    });
  }
  it('also where nothing points at them (header scan): read when whitespace separates the tokens, unresolved when a comment does', async () => {
    for (const f of HEADER_FORMS) {
      const r = await inspect(inStream(f.header, launch, f.marker, false));
      if (/\d\s*%/.test(f.header)) expect(r.active.launch + r.active.unresolved, f.name).toBeGreaterThanOrEqual(1);
      else expect(r.active.launch, f.name).toBe(1);
    }
  });
});

describe('headers that are not valid object numbers', () => {
  for (const header of INVALID_FORMS) {
    it(`refuses ${JSON.stringify(header)} in the sequence and in stream data`, async () => {
      await expectCode(inspect(inSequence(header)), 'DAMAGED');
      await expectCode(inspect(inStream(header)), 'DAMAGED');
      await expectCode(inspect(inStream(header, launch, undefined, false)), 'DAMAGED');
    });
  }
});

describe('objects pdf-lib cannot parse but other readers may', () => {
  for (const g of GLITCHES) {
    it(`${g.name}: counted or refused, wherever it is`, async () => {
      for (const bytes of [inSequence('4 0 obj', g.body), inStream('4 0 obj', g.body), inStream('4 0 obj', g.body, undefined, false)]) {
        const r = await countedOrRefused(bytes);
        if (g.tolerated) expect(r?.active.launch).toBe(1);
      }
    });
  }
});

describe('cross-reference entries that do not lead to their object', () => {
  it('an entry pointing at no object header: read from what the scan finds, repaired', async () => {
    const data = 'just some data here';
    const bytes = rawPdf(`${core}4 0 obj\n${launch}\nendobj\n5 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`, { ...coreEntries, 5: '5 0 obj', 4: 'some data' });
    const r = await inspect(bytes);
    expectActive(r, { launch: 1 });
    expect(r.structure.repaired).toBe(true);
  });

  it('an entry pointing at no object, the object missing: the reference counts as unresolved', async () => {
    const data = 'just some data here';
    const bytes = rawPdf(`${core}5 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`, { ...coreEntries, 5: '5 0 obj', 4: 'some data' });
    // Once for the action that refers to nothing, once for the entry that claims object 4 exists.
    expectActive(await inspect(bytes), { unresolved: 2 });
  });

  it('an entry pointing at another object: that object is read under both numbers', async () => {
    const bytes = rawPdf(`${core}4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '3 0 obj' });
    const r = await inspect(bytes);
    expectActive(r, { launch: 1 });
    expect(r.structure.repaired).toBe(true);
  });

  it('free entries and entries with leading whitespace are fine', async () => {
    const bytes = rawPdf(`${core}\n\n  4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '\n  4 0 obj', 6: null });
    expectActive(await inspect(bytes), { launch: 1 });
  });
});

describe('hybrid-reference files (/XRefStm)', () => {
  it('reads the table and the cross-reference stream it names', async () => {
    // A cross-reference stream for the objects in object stream 20, and a classic table for the rest whose
    // trailer names the stream with /XRefStm, as some writers produce for older readers.
    const base = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /OpenAction 9 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
      ],
      objectStreams: [{ num: 20, members: [{ num: 9, body: '<< /S /JavaScript /JS (x) >>' }] }],
      xref: 'stream',
    });
    const t = text(base);
    const xrefStream = t.lastIndexOf('obj\n<< /Type /XRef');
    const streamOffset = t.lastIndexOf('\n', xrefStream - 1) + 1;
    const body = t.slice(0, t.lastIndexOf('startxref'));
    const at = (marker: string) => String(t.indexOf(marker)).padStart(10, '0');
    const table =
      'xref\n0 4\n0000000000 65535 f \n' +
      `${at('1 0 obj')} 00000 n \n${at('2 0 obj')} 00000 n \n${at('3 0 obj')} 00000 n \n` +
      `20 1\n${at('20 0 obj')} 00000 n \n`;
    const bytes = latin1(`${body}${table}trailer\n<< /Size 22 /Root 1 0 R /XRefStm ${streamOffset} >>\nstartxref\n${body.length}\n%%EOF\n`);
    const result = await inspect(bytes);
    expectActive(result, { javascript: 1, openAction: 1 });
    expect(result.pages).toBe(1);
    expect(result.structure.repaired).toBe(false);
  });
});

describe('object streams and cross-reference streams written loosely', () => {
  const both = { javascript: 1, openAction: 1 };

  it('the test file reads normally when written properly', async () => {
    expectActive(await inspect(streamFile()), both);
  });

  it('an object stream typed /XRef, which the cross-reference stream points into', async () => {
    expectActive(await inspect(streamFile({ objStmType: '/Type /XRef', objStmExtra: '/W [1 1 1] /Size 0' })), both);
    expectActive(await inspect(streamFile({ objStmType: '/Type /XRef', objStmExtra: '/W [1 0 0] /Index []' })), both);
  });

  it('an object stream typed /XRef that nothing points into, read for its /N and /First', async () => {
    expectActive(await inspect(streamFile({ objStmType: '/Type /XRef', objStmExtra: '/W [1 1 1] /Size 0', pointsIn: false, catalog: '' })), { javascript: 1 });
  });

  it('an object stream with another type or none', async () => {
    expectActive(await inspect(streamFile({ objStmType: '/Type /Foo' })), both);
    expectActive(await inspect(streamFile({ objStmType: '' })), both);
  });

  it('a cross-reference stream without /Type', async () => {
    expectActive(await inspect(streamFile({ xrefTyped: false })), both);
  });

  it('a cross-reference stream without /Type and an untyped object stream with /N and /First by reference', async () => {
    expectActive(await inspect(streamFile({ xrefTyped: false, objStmType: '', structural: 'indirect' })), both);
    expectActive(await inspect(streamFile({ xrefTyped: false, objStmType: '', structural: 'indirect', pointsIn: false })), both);
  });

  it('an object stream whose /Length is a reference and whose data holds the word endstream', async () => {
    const member = '<</Type/Action/S/JavaScript/JS(endstream)>>';
    expectActive(await inspect(streamFile({ compress: false, indirectLength: true, member })), both);
  });
});

describe('more loosely written object streams', () => {
  it('an object stream typed /XRef without /W', async () => {
    expectActive(await inspect(streamFile({ objStmType: '/Type /XRef' })), { javascript: 1, openAction: 1 });
  });

  it('a /Length by reference that is shorter than the data, with no endstream there: read to endstream', async () => {
    expectActive(await inspect(streamFile({ compress: false, indirectLength: true, lengthValue: 10 })), { javascript: 1, openAction: 1 });
  });
});

describe('nothing reachable is skipped silently', () => {
  it('an open action that refers to an object that does not exist counts as unresolved', async () => {
    expectActive(await inspect(rawPdf(core.replace('/Pages 2 0 R', '/Pages 2 0 R /OpenAction 5 0 R'), coreEntries)), { unresolved: 2 });
  });

  it('an annotation action that refers to an object that does not exist counts as unresolved', async () => {
    expectActive(await inspect(rawPdf(core, coreEntries)), { unresolved: 1 }); // /A 4 0 R, and no object 4
  });

  it('a compressed-object entry whose object stream does not hold that index is DAMAGED', async () => {
    await expectCode(inspect(streamFile({ index: 3 })), 'DAMAGED');
  });

  it('a startxref that points at nothing readable: read from what the scan finds, nothing lost', async () => {
    const t = text(rawPdf(`${core}4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '4 0 obj' }));
    const r = await inspect(latin1(t.replace(/startxref\s+\d+/, 'startxref\n12')));
    expectActive(r, { launch: 1 });
    expect(r.structure.repaired).toBe(true);
  });

  it('a /Prev or /XRefStm that points at nothing readable: read, repaired, nothing lost', async () => {
    const plain = (extra: string) => rawPdf(`${core}4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '4 0 obj' }, `/Root 1 0 R ${extra}`);
    for (const extra of ['/Prev 12', '/XRefStm 12']) {
      const r = await inspect(plain(extra));
      expectActive(r, { launch: 1 });
      expect(r.structure.repaired).toBe(true);
    }
  });
});

describe('an object stream member whose header number differs from its cross-reference entry', () => {
  // pdf.js takes the member at the index the entry names, whatever number the stream's header gives it.
  it('is read as the entry number too: an action type', async () => {
    expectActive(await inspect(mismatchFile('/Launch', '/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 5 5] /A << /S 7 0 R /F (calc.exe) >> >>]')), { launch: 1 });
  });

  it('is read as the entry number too: an annotation subtype', async () => {
    expectActive(await inspect(mismatchFile('/Screen', '/Annots [<< /Type /Annot /Subtype 7 0 R /Rect [0 0 5 5] >>]')), { media: 1 });
  });

  it('is read as the entry number too: an embedded file', async () => {
    const bytes = mismatchFile('<< /F 10 0 R >>', '/Annots [<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 5 5] /FS << /Type /Filespec /F (a.txt) /EF 7 0 R >> >>]', '<< /Type /EmbeddedFile /Length 1 >>\nstream\nx\nendstream');
    expect((await inspect(bytes)).active.embeddedFile).toBeGreaterThanOrEqual(1);
  });
});

describe('the review files: a header with no space before obj', () => {
  const objects = (header: string, extraPage = false) =>
    '1 0 obj << /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] >> >> endobj\n' +
    `2 0 obj << /Type /Pages /Kids [3 0 R${extraPage ? ' 5 0 R' : ''}] /Count ${extraPage ? 2 : 1} >> endobj\n` +
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [5 0 R] >> endobj\n` +
    `${header} << /FT /Btn /T (b) /Type /Annot /Subtype /Widget /Rect [0 0 9 9] /P 3 0 R /AA << /U << /S /JavaScript /JS (x) >> >> >> endobj\n`;
  for (const header of ['5 0obj', '5 00obj', '5 +0obj', '5 0.obj', '5 -0obj']) {
    it(`${header}: the widget's script counts`, async () => {
      const bytes = rawPdf(objects(header), { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 5: header });
      expectActive(await inspect(bytes), { javascript: 1, additionalActions: 1 });
    });
  }

  it('a page with such a header is counted', async () => {
    const pageObjects =
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >> endobj\n' +
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n5 0obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n';
    expect((await inspect(rawPdf(pageObjects, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 5: '5 0obj' }))).pages).toBe(2);
  });

  it('an entry that leads to an object no rule here reads, and that is defined nowhere else, counts as unresolved', async () => {
    // `5 0 OBJ` is read by no reader; the entry still claims object 5 exists.
    const bytes = rawPdf(objects('5 0 OBJ'), { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 5: '5 0 OBJ' });
    expect((await inspect(bytes)).active.unresolved).toBeGreaterThanOrEqual(1);
  });

  it('bytes skipped between objects that hold the keyword obj count as unresolved', async () => {
    const bytes = rawPdf(objects('5 0 OBJ').replace('5 0 OBJ', 'x obj'), { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj' });
    expect((await inspect(bytes)).active.unresolved).toBeGreaterThanOrEqual(1);
  });

  it('an object hidden in stream data with comments between its header tokens counts as unresolved', async () => {
    const data = 'padding\n5 %c\n0 %d\nobj << /S /Launch /F (a) >> endobj\npadding';
    const body = `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >> endobj\n6 0 obj << /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
    const r = await inspect(rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 6: '6 0 obj' }));
    expect(r.active.unresolved).toBeGreaterThanOrEqual(1);
  });
});

describe('a page object with comments between its header tokens, hidden in parsed data (qpdf rebuilds to it)', () => {
  const page = (header: string) =>
    `${header} <</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/AA<</O<</S/JavaScript/JS(app.alert\\(1\\))>>>> >> endobj`;
  const file = (o: { header: string; where: 'stream' | 'string'; decoy: boolean; xref: 'none' | 'wrong' }) => {
    const hidden = page(o.header);
    const holder =
      o.where === 'stream'
        ? `6 0 obj\n<< /Length ${hidden.length + 2} >>\nstream\n\n${hidden}\n\nendstream\nendobj\n`
        : `6 0 obj\n(${hidden.replace(/[()\\\\]/g, (c) => `\\\\${c}`)})\nendobj\n`;
    const body =
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>\nendobj\n' +
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n' +
      (o.decoy ? '7 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n' : '') +
      holder;
    const entries: Record<number, string> = { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 6: '6 0 obj' };
    if (o.xref === 'wrong') entries[7] = '3 0 obj';
    const bytes = rawPdf(body, entries);
    // A wrong startxref as well, so that readers rebuild.
    const t = Buffer.from(bytes).toString('latin1');
    return new Uint8Array(Buffer.from(t.replace(/startxref\s+\d+/, 'startxref\n5'), 'latin1'));
  };
  const comments: [string, string][] = [
    ['%9', '7 0 %9\nobj'],
    ['%-', '7 0 %-\nobj'],
    ['%.', '7 0 %.\nobj'],
    ['%+', '7 0 %+\nobj'],
    ['nine comment lines', `7 0 ${'%c\n'.repeat(9)}obj`],
    ['fifty comment lines', `7 0 ${'%c\n'.repeat(50)}obj`],
    ['comments between all tokens', `7 %a1\n0 %b2\nobj`],
  ];
  for (const [name, header] of comments) {
    for (const where of ['stream', 'string'] as const) {
      for (const decoy of [false, true]) {
        for (const xref of ['none', 'wrong'] as const) {
          it(`${name}, in ${where === 'stream' ? 'stream data' : 'a string'}${decoy ? ', with a decoy' : ''}, ${xref === 'none' ? 'no entry' : 'a wrong entry'}`, async () => {
            const r = await inspect(file({ header, where, decoy, xref }));
            expect(r.active.javascript + r.active.unresolved).toBeGreaterThanOrEqual(1);
          });
        }
      }
    }
  }

  it('a top-level object with comments between its header tokens is read, and counts unresolved (another reader may take 9)', async () => {
    const body = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 %c\n0 %d9\nobj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n';
    const r = await inspect(rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 %c' }));
    expect(r.pages).toBe(1);
    expect(r.active.unresolved).toBe(1);
  });
});

describe('a commented header after a % inside a string or other data on its line (Ghostscript rebuilds to it)', () => {
  const cases: [string, string, string][] = [
    ['(%) before', '(%) ', '7 %c\n0 obj'],
    ['a string over two lines', '(abc\n%) ', '7 %c\n0 obj'],
    ['the number alone on its line', '(%) ', '7\n%c\n0\nobj'],
    ['a tab and NUL', '(%)\t', '7\x00%c\n0 obj'],
    ['a plus sign', '(%) ', '+7 %c\n0 obj'],
    ['in an array', '[(%)] ', '7 %c\n0 obj'],
    ['an escaped %', '(\\%) ', '7 %c\n0 obj'],
    ['a name with %', '/a#25 ', '7 %c\n0 obj'],
    ['many comment lines', '(%) ', `7 ${'%c 1 %d\n'.repeat(30)}0 obj`],
  ];
  for (const [name, prefix, header] of cases) {
    for (const where of ['eof', 'stream', 'junk'] as const) {
      it(`${name}, ${where}`, async () => {
        for (const xref of ['none', 'wrong'] as const) {
          const r = await inspect(hiddenFile({ header, prefix, where, xref }));
          expect(r.active.javascript + r.active.unresolved, `${xref}`).toBeGreaterThanOrEqual(1);
        }
      });
    }
  }

  it('an obj after a % on its own line, not separated from the numbers by whitespace alone: no reader takes it, not counted', async () => {
    for (const header of ['%c 7 0 %d obj', '7 0 %d obj', '(%) 7 0 %d obj'])
      for (const where of ['eof', 'stream'] as const) {
        const r = await inspect(hiddenFile({ header, where, xref: 'none', decoy: true }));
        expect(r.active.javascript + r.active.unresolved, `${header} ${where}`).toBe(0);
      }
  });

  it('a whitespace-separated header inside a comment is read as a definition, as pdf.js and Poppler rebuilds find it', async () => {
    const r = await inspect(hiddenFile({ header: '%c 7 0 obj', where: 'eof', xref: 'none' }));
    expect(r.active.javascript).toBe(1);
  });
});

it('19 MB of the pattern in stream data is unresolved, not a clean zero', async () => {
  const r = await inspect(hiddenFile({ header: `7 %c\n0 obj\n${'(%) 7 %c\n0 obj\n'.repeat(2_000)}`, prefix: '(%) ', where: 'stream', xref: 'none' }));
  expect(r.active.javascript + r.active.unresolved).toBeGreaterThan(0);
});

describe('digits inside a comment between the numbers of a header: which object it defines (qpdf and Ghostscript read 9)', () => {
  const headers = ['9 %c 8\n0 obj', '9 %8\n0 obj', '9\n%c 8\n0 obj', '9\x00%8\n0 obj', '9 %c\n%d 8\n0 obj', '9 0 %7\nobj', '9 %8 1\n0 obj'];
  for (const header of headers) {
    for (const where of ['stream', 'eof', 'junk'] as const) {
      it(`${JSON.stringify(header)}, ${where}`, async () => {
        for (const decoy of ['before', 'after'] as const) {
          for (const xref of ['none', 'wrong'] as const) {
            const r = await inspect(hiddenNameFile({ header, where, decoy, xref }));
            expect(r.active.launch + r.active.unresolved, `${decoy} ${xref}`).toBeGreaterThan(0);
          }
        }
      });
    }
  }

  it('the reproducer as reviewed: a launch or unresolved, never all zero', async () => {
    const r = await inspect(hiddenNameFile({ header: '9 %c 8\n0 obj', where: 'stream', decoy: 'before' }));
    expect(r.active.launch + r.active.unresolved).toBeGreaterThan(0);
  });

  it('in junk after other bytes', async () => {
    for (const prefix of ['x\n', 'endobj\n']) {
      const r = await inspect(hiddenNameFile({ header: '9 %8\n0 obj', prefix, where: 'eof', decoy: 'before' }));
      expect(r.active.launch + r.active.unresolved, prefix).toBeGreaterThan(0);
    }
  });

  it('a top-level header with a comment between its tokens is unresolved (a reader may take another number)', async () => {
    const r = await inspect(latin1('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 %c 5\n0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n'));
    expect(r.active.unresolved).toBeGreaterThan(0);
  });
});
