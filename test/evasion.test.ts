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

/** Expects the launch action to be counted, or the file refused as DAMAGED. */
async function countedOrRefused(bytes: Uint8Array): Promise<Inspection | undefined> {
  try {
    const r = await inspect(bytes);
    expect(r.active.launch).toBeGreaterThanOrEqual(1);
    return r;
  } catch (error) {
    expect(error).toBeInstanceOf(PdfToolsError);
    expect((error as PdfToolsError).code).toBe('DAMAGED');
    return undefined;
  }
}

describe('object headers that are integers written unusually', () => {
  for (const f of HEADER_FORMS) {
    it(`in the sequence of objects: ${f.name}`, async () => {
      expectActive(await inspect(inSequence(f.header, launch, f.marker)), { launch: 1 });
    });
    it(`inside unused stream data, at a cross-reference offset: ${f.name}`, async () => {
      expectActive(await inspect(inStream(f.header, launch, f.marker)), { launch: 1 });
    });
  }
  it('also where nothing points at them (header scan), for the forms without comments', async () => {
    for (const f of HEADER_FORMS.filter((x) => !x.header.includes('%'))) {
      expect((await inspect(inStream(f.header, launch, f.marker, false))).active.launch, f.name).toBe(1);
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
  it('an entry pointing at no object header is DAMAGED', async () => {
    const data = 'just some data here';
    const bytes = rawPdf(`${core}5 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`, { ...coreEntries, 5: '5 0 obj', 4: 'some data' });
    await expectCode(inspect(bytes), 'DAMAGED');
  });

  it('an entry pointing at another object is DAMAGED', async () => {
    const bytes = rawPdf(`${core}4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '3 0 obj' });
    await expectCode(inspect(bytes), 'DAMAGED');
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

describe('nothing reachable is skipped silently', () => {
  it('a reference from the catalog to an object that does not exist is DAMAGED', async () => {
    await expectCode(inspect(rawPdf(core.replace('/Pages 2 0 R', '/Pages 2 0 R /OpenAction 5 0 R'), coreEntries)), 'DAMAGED');
  });

  it('a reference from an annotation to an object that does not exist is DAMAGED', async () => {
    await expectCode(inspect(rawPdf(core, coreEntries)), 'DAMAGED'); // /A 4 0 R, and no object 4
  });

  it('a compressed-object entry whose object stream does not hold that index is DAMAGED', async () => {
    await expectCode(inspect(streamFile({ index: 3 })), 'DAMAGED');
  });

  it('a startxref that points at nothing readable is DAMAGED', async () => {
    const t = text(rawPdf(`${core}4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '4 0 obj' }));
    await expectCode(inspect(latin1(t.replace(/startxref\s+\d+/, 'startxref\n12'))), 'DAMAGED');
  });

  it('a /Prev or /XRefStm that points at nothing readable is DAMAGED', async () => {
    const plain = (extra: string) => rawPdf(`${core}4 0 obj\n${launch}\nendobj\n`, { ...coreEntries, 4: '4 0 obj' }, `/Root 1 0 R ${extra}`);
    await expectCode(inspect(plain('/Prev 12')), 'DAMAGED');
    await expectCode(inspect(plain('/XRefStm 12')), 'DAMAGED');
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
