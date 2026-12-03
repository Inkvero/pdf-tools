// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Damaged but readable files, as uploads often are: they must be read (marked repaired), not refused, as
// long as nothing that decides whether the file is active is out of reach.

import { PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import { inspect } from '../src/index.ts';
import { doc, latin1, text } from './support/build.ts';
import { expectActive } from './support/kinds.ts';
import { expectCode } from './support/tools.ts';

/** A pdf-lib document with an outline, metadata, a font, an annotation with an appearance, and a JavaScript action. */
async function richDoc(): Promise<PDFDocument> {
  const d = await PDFDocument.create();
  const font = await d.embedFont('Helvetica');
  const page = d.addPage();
  page.drawText('Hello', { x: 50, y: 700, font });
  d.setTitle('t');
  d.getForm().createTextField('f').addToPage(page, { x: 50, y: 500 });
  d.addJavaScript('main', 'app.alert(1)');
  return d;
}

/** The references in the document that a deletion can break. */
async function deletions(): Promise<{ name: string; bytes: Uint8Array }[]> {
  const out: { name: string; bytes: Uint8Array }[] = [];
  const targets: [string, (d: PDFDocument) => PDFRef | undefined][] = [
    ['the Info dictionary', (d) => d.context.trailerInfo.Info as PDFRef],
    ['a font', (d) => d.context.enumerateIndirectObjects().find(([, o]) => (o as { get?: (k: PDFName) => unknown }).get?.(PDFName.of('Type')) === PDFName.of('Font'))?.[0]],
    ['the page', (d) => d.getPage(0).ref],
    ['the AcroForm', (d) => d.catalog.get(PDFName.of('AcroForm')) as PDFRef],
    ['a widget appearance', (d) => d.context.enumerateIndirectObjects().find(([, o]) => (o as { dict?: { get(k: PDFName): unknown } }).dict?.get(PDFName.of('Subtype')) === PDFName.of('Form'))?.[0]],
  ];
  for (const [name, pick] of targets) {
    for (const useObjectStreams of [false, true]) {
      const d = await PDFDocument.load(await (await richDoc()).save({ useObjectStreams: false }));
      const ref = pick(d);
      if (!ref) throw new Error(`nothing to delete: ${name}`);
      d.context.delete(ref);
      out.push({ name: `${name}${useObjectStreams ? ', object streams' : ''}`, bytes: await d.save({ useObjectStreams }) });
    }
  }
  return out;
}

describe('references to objects that do not exist', () => {
  it('are read as null where they cannot hide anything', async () => {
    for (const { name, bytes } of await deletions()) {
      const r = await inspect(bytes);
      expect(r.active.javascript, name).toBe(1);
      if (name.startsWith('the AcroForm')) expect(r.active.unresolved, name).toBe(1);
      else expect(r.active.unresolved, name).toBe(0);
    }
  });

  it('count as unresolved in an action position', async () => {
    expectActive(await inspect(doc({ catalog: '/OpenAction 9 0 R' })), { unresolved: 1 });
    expectActive(await inspect(doc({ page: '/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A 9 0 R >>]' })), { unresolved: 1 });
    expectActive(await inspect(doc({ page: '/AA << /O 9 0 R >>' })), { unresolved: 1 });
    expectActive(await inspect(doc({ catalog: '/Names << /JavaScript 9 0 R >>' })), { unresolved: 1 });
    expectActive(await inspect(doc({ catalog: '/Names << /EmbeddedFiles << /Kids [9 0 R] >> >>' })), { unresolved: 1 });
    expectActive(await inspect(doc({ page: '/Annots [<< /Type /Annot /Subtype 9 0 R /Rect [0 0 1 1] >>]' })), { unresolved: 1 });
    expectActive(await inspect(doc({ objects: [{ num: 8, body: '<< /Type /Filespec /F (a) /EF 9 0 R >>' }] })), { unresolved: 1 });
  });

  it('are null elsewhere: annotations array, outlines, metadata, structure tree', async () => {
    const r = await inspect(doc({ page: '/Annots [9 0 R] /Resources << /Font << /F1 10 0 R >> >>', catalog: '/Outlines 11 0 R /Metadata 12 0 R /StructTreeRoot 13 0 R', trailer: '/Info 14 0 R' }));
    expectActive(r, {});
    expect(r.metadata.xmp).toBe(false);
  });
});

describe('cross-reference offsets that are wrong', () => {
  const base = () => doc({ catalog: '/OpenAction 9 0 R', objects: [{ num: 9, body: '<< /S /JavaScript /JS (x) >>' }] });
  const startxref = (bytes: Uint8Array) => Number(/startxref\s+(\d+)/.exec(text(bytes))![1]);
  const classes: [string, (b: Uint8Array) => Uint8Array][] = [
    ['startxref 3 bytes late', (b) => latin1(text(b).replace(/startxref\s+\d+/, `startxref\n${startxref(b) + 3}`))],
    ['startxref 2 bytes early', (b) => latin1(text(b).replace(/startxref\s+\d+/, `startxref\n${startxref(b) - 2}`))],
    ['startxref past the end', (b) => latin1(text(b).replace(/startxref\s+\d+/, 'startxref\n99999999'))],
    ['18 bytes inserted after the first object', (b) => { const t = text(b); const i = t.indexOf('endobj') + 7; return latin1(t.slice(0, i) + '% eighteen bytes\n\n' + t.slice(i)); }],
    ['a mail header before the file', (b) => latin1('From: someone\nSubject: file\n\n' + text(b))],
    ['garbage after the end', (b) => latin1(text(b) + '\x00\x00garbage after the end of the file\n')],
  ];
  for (const [name, damage] of classes) {
    it(`${name}: read, repaired, nothing lost`, async () => {
      const r = await inspect(damage(base()));
      expect(r.pages).toBe(1);
      expectActive(r, { javascript: 1, openAction: 1 });
    });
  }

  it('an object stream file with a shifted offset still finds the compressed objects', async () => {
    const b = doc({ catalog: '/OpenAction 9 0 R', objectStreams: [{ num: 20, members: [{ num: 9, body: '<< /S /JavaScript /JS (x) >>' }] }] });
    const t = text(b);
    const i = t.indexOf('endobj') + 7;
    const r = await inspect(latin1(t.slice(0, i) + '% inserted\n' + t.slice(i)));
    expectActive(r, { javascript: 1, openAction: 1 });
    expect(r.structure.repaired).toBe(true);
  });

  it('still refuses a file without any catalog', async () => {
    await expectCode(inspect(latin1('%PDF-1.7\n1 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n')), 'DAMAGED');
  });
});

describe('actions that only move within the document', () => {
  it('a go-to open action, a destination and a named action are not active', async () => {
    expectActive(await inspect(doc({ catalog: '/OpenAction << /S /GoTo /D [3 0 R /Fit] >>' })), {});
    expectActive(await inspect(doc({ catalog: '/OpenAction [3 0 R /Fit]' })), {});
    expectActive(await inspect(doc({ catalog: '/OpenAction << /S /Named /N /FirstPage >>' })), {});
    expectActive(await inspect(doc({ page: '/AA << /O << /S /GoTo /D [3 0 R /Fit] >> /C << /S /Trans >> >>' })), {});
    expectActive(await inspect(doc({ catalog: '/AA << /WC << /S /ResetForm >> /DS << /S /Hide /T (x) >> /DP << /S /SetOCGState /State [] >> >>' })), {});
  });

  it('a go-to action whose /Next chain holds a script counts by its members', async () => {
    expectActive(await inspect(doc({ catalog: '/OpenAction << /S /GoTo /D [3 0 R /Fit] /Next << /S /GoTo /D [3 0 R /Fit] /Next [<< /S /JavaScript /JS (x) >>] >> >>' })), { openAction: 1, javascript: 1 });
  });

  it('an open action whose type is a reference to a go-to in one revision and a launch in another counts', async () => {
    const r = await inspect(doc({ catalog: '/OpenAction << /S 9 0 R /F (a) >>', objects: [{ num: 9, body: '/GoTo' }, { num: 9, body: '/Launch' }] }));
    expectActive(r, { openAction: 1, launch: 1 });
  });
});
