// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Pages, versions, metadata and how the file is put together.

import { PDFDocument, degrees } from 'pdf-lib';
import { inspect, open } from '../src/index.ts';
import { appendUpdate, buildPdf, doc, flate, latin1 } from './support/build.ts';
import { expectActive } from './support/kinds.ts';
import { hasTool, qpdfTransform } from './support/tools.ts';

const xmp = (part: string, conformance?: string): string =>
  `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
  `<rdf:Description rdf:about="" xmlns:id="http://www.aiim.org/pdfa/ns/id/" id:part="${part}"${conformance ? ` id:conformance="${conformance}"` : ''}/>` +
  `<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">SECRET-XMP-TITLE</rdf:li></rdf:Alt></dc:title></rdf:Description>` +
  `</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

describe('pages', () => {
  it('counts pages and reads their sizes and rotation (pdf-lib)', async () => {
    const d = await PDFDocument.create();
    d.addPage([595.28, 841.89]);
    d.addPage([612, 792]).setRotation(degrees(90));
    d.addPage([200, 100]).setRotation(degrees(-90));
    const result = await inspect(await d.save());
    expect(result.pages).toBe(3);
    expect(result.pageSizes).toEqual([
      { w: 595.28, h: 841.89, rotate: 0 },
      { w: 612, h: 792, rotate: 90 },
      { w: 200, h: 100, rotate: 270 },
    ]);
  });

  it('inherits the media box and rotation from the page tree', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 3 /MediaBox [0 0 300 400] /Rotate 180 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
        { num: 4, body: '<< /Type /Pages /Parent 2 0 R /Kids [5 0 R 6 0 R] /Count 2 /Rotate 450 >>' },
        { num: 5, body: '<< /Type /Page /Parent 4 0 R /MediaBox [10 10 110 60] >>' },
        { num: 6, body: '<< /Type /Page /Parent 4 0 R /Rotate -90 >>' },
      ],
    });
    const result = await inspect(bytes);
    expect(result.pages).toBe(3);
    expect(result.pageSizes).toEqual([
      { w: 300, h: 400, rotate: 180 },
      { w: 100, h: 50, rotate: 90 },
      { w: 300, h: 400, rotate: 270 },
    ]);
  });

  it('counts pages from the tree, not from a wrong /Count', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 7 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
        { num: 4, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
      ],
    });
    expect((await inspect(bytes)).pages).toBe(2);
  });

  it('gives the page count on the opened document', async () => {
    const pdf = await open(doc());
    expect(pdf.pageCount).toBe(1);
    expect(pdf.inspect().pages).toBe(1);
  });
});

describe('version', () => {
  it('reads the header version', async () => {
    expect((await inspect(doc({ version: '1.4' }))).version).toBe('1.4');
    expect((await inspect(doc({ version: '2.0' }))).version).toBe('2.0');
  });

  it('takes the catalog /Version when it is later than the header', async () => {
    expect((await inspect(doc({ version: '1.4', catalog: '/Version /1.7' }))).version).toBe('1.7');
    expect((await inspect(doc({ version: '1.7', catalog: '/Version /1.4' }))).version).toBe('1.7');
  });
});

describe('metadata', () => {
  it('reports which Info entries exist and returns their text only from readMetadata', async () => {
    const bytes = doc({
      trailer: '/Info 9 0 R',
      objects: [{ num: 9, body: '<< /Title {{SECRET-TITLE}} /Author <feff00c4006e006e0061> /Producer {{x}} /CreationDate {{D:20260101000000Z}} /Trapped /False /SecretKey {{SECRET-VALUE}} /Other 1 >>' }],
    });
    const pdf = await open(bytes);
    const result = pdf.inspect();
    expect(result.metadata).toEqual({ infoFields: ['Title', 'Author', 'Producer', 'CreationDate', 'Trapped'], customInfoFields: 2, xmp: false });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(pdf.readMetadata()).toEqual({
      info: { Title: 'SECRET-TITLE', Author: 'Änna', Producer: 'x', CreationDate: 'D:20260101000000Z', Trapped: 'False' },
      xmp: null,
      eInvoice: null,
    });
  });

  it('reads the PDF/A claim from XMP metadata, also when it is compressed', async () => {
    for (const compressed of [false, true]) {
      const packet = xmp('2', 'B');
      const data = compressed ? flate(Buffer.from(packet, 'utf8')) : new Uint8Array(Buffer.from(packet, 'utf8'));
      const bytes = doc({
        catalog: '/Metadata 9 0 R',
        objects: [{ num: 9, dict: `/Type /Metadata /Subtype /XML${compressed ? ' /Filter /FlateDecode' : ''}`, stream: data }],
      });
      const pdf = await open(bytes);
      const result = pdf.inspect();
      expect(result.pdfa).toEqual({ part: 2, conformance: 'B' });
      expect(result.metadata.xmp).toBe(true);
      expect(pdf.readMetadata().xmp).toContain('SECRET-XMP-TITLE');
      expect(JSON.stringify(result)).not.toContain('SECRET');
    }
  });

  it('reads PDF/A claims written as elements, in lowercase, and PDF/A-4 without conformance', async () => {
    const element = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"><pdfaid:part>3</pdfaid:part><pdfaid:conformance>u</pdfaid:conformance></rdf:Description></rdf:RDF></x:xmpmeta>';
    // The packets as UTF-8 (their xpacket begin="" holds U+FEFF, which is no Latin-1 character).
    const meta = (packet: string) => doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML', stream: new Uint8Array(Buffer.from(packet, 'utf8')) }] });
    expect((await inspect(meta(element))).pdfa).toEqual({ part: 3, conformance: 'U' });
    expect((await inspect(meta(xmp('4')))).pdfa).toEqual({ part: 4, conformance: null });
    expect((await inspect(meta(xmp('9', 'B')))).pdfa).toBeNull();
    expect((await inspect(meta(xmp('2', 'Q')))).pdfa).toBeNull();
  });

  it('has no PDF/A claim and no XMP when there is no metadata stream', async () => {
    const result = await inspect(doc());
    expect(result.pdfa).toBeNull();
    expect(result.metadata).toEqual({ infoFields: [], customInfoFields: 0, xmp: false });
  });
});

describe('structure', () => {
  it('describes a plain file', async () => {
    expect((await inspect(doc())).structure).toEqual({
      revisions: 1,
      xrefStreams: false,
      objectStreams: false,
      linearized: false,
      shadowedObjects: 0,
      hiddenObjects: 0,
      repaired: false,
      truncated: false,
    });
  });

  it('reads cross-reference streams with and without a PNG predictor', async () => {
    for (const predictor of [false, true]) {
      const result = await inspect(doc({ xref: 'stream', predictor }));
      expect(result.structure.xrefStreams).toBe(true);
      expect(result.structure.repaired).toBe(false);
      expect(result.pages).toBe(1);
    }
  });

  it('reads a document whose catalog and pages are in an object stream', async () => {
    const result = await inspect(doc({ compressCore: true }));
    expect(result.pages).toBe(1);
    expect(result.structure.objectStreams).toBe(true);
  });

  it('counts revisions and replaced objects, and reads the newest page tree', async () => {
    let bytes = doc();
    bytes = appendUpdate(bytes, { objects: [{ num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>' }] });
    bytes = appendUpdate(bytes, { objects: [{ num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>' }] });
    const result = await inspect(bytes);
    expect(result.structure.revisions).toBe(3);
    expect(result.structure.shadowedObjects).toBe(2);
    expect(result.pageSizes).toEqual([{ w: 200, h: 200, rotate: 0 }]);
  });

  it('reads a cross-reference stream update on top of a table', async () => {
    const bytes = appendUpdate(doc(), { objects: [{ num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 50 50] >>' }], xref: 'stream' });
    const result = await inspect(bytes);
    expect(result.structure.revisions).toBe(2);
    expect(result.structure.xrefStreams).toBe(true);
    expect(result.pageSizes).toEqual([{ w: 50, h: 50, rotate: 0 }]);
  });

  it.skipIf(!hasTool('qpdf'))('recognises a linearised file (qpdf --linearize)', async () => {
    const d = await PDFDocument.create();
    for (let i = 0; i < 3; i += 1) d.addPage();
    d.addJavaScript('a', 'app.alert(1)');
    const bytes = qpdfTransform(await d.save({ useObjectStreams: false }), ['--linearize']);
    const result = await inspect(bytes);
    expect(result.structure.linearized).toBe(true);
    expect(result.structure.revisions).toBe(1);
    expect(result.pages).toBe(3);
    expectActive(result, { javascript: 1 });
  });

  it.skipIf(!hasTool('qpdf'))('reads object streams written by qpdf (--object-streams=generate)', async () => {
    const plainBytes = doc({ catalog: '/OpenAction 9 0 R', objects: [{ num: 9, body: '<< /S /JavaScript /JS {{x}} >>' }] });
    const bytes = qpdfTransform(plainBytes, ['--object-streams=generate']);
    const result = await inspect(bytes);
    expect(result.structure.objectStreams).toBe(true);
    expect(result.structure.xrefStreams).toBe(true);
    expectActive(result, { javascript: 1, openAction: 1 });
  });

  it.skipIf(!hasTool('qpdf'))('reads a linearised file with object streams', async () => {
    const d = await PDFDocument.create();
    for (let i = 0; i < 5; i += 1) d.addPage();
    await d.attach(latin1('x'), 'a.txt');
    const bytes = qpdfTransform(await d.save(), ['--linearize', '--object-streams=generate']);
    const result = await inspect(bytes);
    expect(result.structure.linearized).toBe(true);
    expect(result.pages).toBe(5);
    expectActive(result, { embeddedFile: 1 });
  });
});
