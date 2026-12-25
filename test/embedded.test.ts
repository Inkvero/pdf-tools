// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The embedded files of a document and the e-invoice its XMP metadata declares: what readEmbeddedFiles
// reports, and when it says the report is complete.

import { open, type EInvoiceClaim, type EmbeddedFile, type EmbeddedFiles, type Inspection, type OpenOptions } from '../src/index.ts';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { appendUpdate, buildPdf, doc, flate, latin1 } from './support/build.ts';
import {
  attachmentDoc,
  type Attachment,
  FACTUR_X,
  INVOICE_KINDS,
  INVOICE_XML,
  invoiceDoc,
  invoiceXmp,
  ORDER_X,
  specNum,
  streamNum,
  utf16Hex,
  ZUGFERD_2,
} from './support/attachments.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { expectCode } from './support/tools.ts';

const XML_SIZE = Buffer.byteLength(INVOICE_XML);
const FACTUR = INVOICE_KINDS[0];

interface Report {
  files: EmbeddedFiles;
  eInvoice: EInvoiceClaim | null;
  inspection: Inspection;
}

async function report(bytes: Uint8Array, options?: OpenOptions): Promise<Report> {
  const pdf = await open(bytes, options);
  return { files: pdf.readEmbeddedFiles(), eInvoice: pdf.readMetadata().eInvoice, inspection: pdf.inspect() };
}

/** What the XML check says about INVOICE_XML. */
const INVOICE_CHECK: EmbeddedFile['xml'] = {
  wellFormed: true,
  doctype: false,
  root: { name: 'CrossIndustryInvoice', namespace: 'urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100' },
};

/** An entry as attachmentDoc writes it: the XML check is there for INVOICE_XML declared as text/xml and decoded. */
const file = (name: string, more: Partial<EmbeddedFile> = {}): EmbeddedFile => {
  const f: EmbeddedFile = { name, mediaType: 'text/xml', relationship: 'Data', size: XML_SIZE, inNameTree: true, inAssociatedFiles: true, xml: null, ...more };
  if (!('xml' in more)) f.xml = f.mediaType === 'text/xml' && f.size === XML_SIZE ? INVOICE_CHECK : null;
  return f;
};

const claim = (k: (typeof INVOICE_KINDS)[number]): EInvoiceClaim => ({
  schema: k.schema,
  documentType: k.props.DocumentType,
  documentFileName: k.props.DocumentFileName,
  version: k.props.Version,
  conformanceLevel: k.props.ConformanceLevel,
});

/** The accept rule of the README: one invoice XML, described completely, declared by the XMP. */
const acceptsInvoice = ({ files, eInvoice, inspection }: Report): boolean => {
  const f = files.files[0];
  return (
    inspection.active.embeddedFile === 1 &&
    files.complete &&
    files.files.length === 1 &&
    eInvoice !== null &&
    f.name === eInvoice.documentFileName &&
    f.mediaType === 'text/xml' &&
    ['Data', 'Source', 'Alternative'].includes(f.relationship ?? '') &&
    f.inNameTree &&
    f.inAssociatedFiles &&
    inspection.pdfa?.part === 3
  );
};

describe('e-invoices', () => {
  for (const k of INVOICE_KINDS) {
    it(`${k.name}: the file, its declaration, complete`, async () => {
      const r = await report(invoiceDoc(k));
      expect(r.files).toEqual({ files: [file(k.file, { relationship: k.relationship })], complete: true });
      expect(r.eInvoice).toEqual(claim(k));
      expect(r.inspection.active.embeddedFile).toBe(1);
      expect(r.inspection.pdfa).toEqual({ part: 3, conformance: 'B' });
      expect(acceptsInvoice(r)).toBe(true);
    });
  }

  it('in an encrypted file: names and data are decrypted, and the report is never complete', async () => {
    const r = await report(invoiceDoc(FACTUR, { encrypt: { user: 'u', owner: 'o' } }), { password: 'u' });
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: false });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('in an encrypted file, with the file specification in an object stream', async () => {
    const r = await report(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' }, objectStream: true }));
    expect(r.inspection.structure.objectStreams).toBe(true);
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: false });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('with the file specification, the name tree and /AF in an object stream', async () => {
    const r = await report(invoiceDoc(FACTUR, { objectStream: true }));
    expect(r.inspection.structure.objectStreams).toBe(true);
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('with a cross-reference stream', async () => {
    const r = await report(invoiceDoc(FACTUR, { xref: 'stream' }));
    expect(r.inspection.structure.xrefStreams).toBe(true);
    expect(r.files.complete).toBe(true);
    expect(r.files.files).toEqual([file('factur-x.xml')]);
  });

  it('with an uncompressed stream', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', plain: true }], xmp: invoiceXmp() }));
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });
});

describe('what is attached, reported truthfully', () => {
  it('no attachments', async () => {
    const r = await report(doc());
    expect(r.files).toEqual({ files: [], complete: true });
    expect(r.eInvoice).toEqual(null);
  });

  it('the invoice and a second attachment', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const r = await report(
      attachmentDoc({
        attachments: [{ name: 'factur-x.xml' }, { name: 'logo.png', mediaType: 'image/png', relationship: 'Supplement', content: png }],
        xmp: invoiceXmp(),
      }),
    );
    expect(r.inspection.active.embeddedFile).toBe(2);
    expect(r.files).toEqual({
      files: [file('factur-x.xml'), file('logo.png', { mediaType: 'image/png', relationship: 'Supplement', size: 7 })],
      complete: true,
    });
    expect(r.eInvoice).toEqual(claim(FACTUR));
    expect(acceptsInvoice(r)).toBe(false);
  });

  it('an impostor without an XMP declaration', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: null }));
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
    expect(r.eInvoice).toEqual(null);
    expect(acceptsInvoice(r)).toBe(false);
  });

  it('an impostor not in /AF', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', inAF: false }], xmp: invoiceXmp() }));
    expect(r.files.files).toEqual([file('factur-x.xml', { inAssociatedFiles: false })]);
    expect(r.files.complete).toBe(true);
    expect(acceptsInvoice(r)).toBe(false);
  });

  it('an impostor with another relationship', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', relationship: 'Unspecified' }], xmp: invoiceXmp() }));
    expect(r.files.files).toEqual([file('factur-x.xml', { relationship: 'Unspecified' })]);
    expect(acceptsInvoice(r)).toBe(false);
  });

  it('an impostor with another media type, and one without a relationship or media type', async () => {
    const r = await report(
      attachmentDoc({
        attachments: [
          { name: 'factur-x.xml', mediaType: 'application/x-msdownload' },
          { name: 'b.bin', mediaType: null, relationship: null },
        ],
        xmp: invoiceXmp(),
      }),
    );
    expect(r.files.files).toEqual([
      file('factur-x.xml', { mediaType: 'application/x-msdownload' }),
      file('b.bin', { mediaType: null, relationship: null }),
    ]);
    expect(r.files.complete).toBe(true);
    expect(acceptsInvoice(r)).toBe(false);
  });

  it('an attachment only on a FileAttachment annotation (readers that list the name tree list nothing)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', inNameTree: false, inAF: false, onAnnotation: true }], xmp: invoiceXmp(), noNames: true }));
    expect(r.inspection.active.embeddedFile).toBe(1);
    expect(r.files.files).toEqual([file('factur-x.xml', { inNameTree: false, inAssociatedFiles: false })]);
    expect(r.files.complete).toBe(false);
  });

  it('an attachment in the name tree and on a FileAttachment annotation: complete', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', onAnnotation: true }], xmp: invoiceXmp() }));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(true);
  });

  it('an attachment only in the name tree', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inAF: false }] }));
    expect(r.files.files).toEqual([file('a.xml', { inAssociatedFiles: false })]);
    expect(r.files.complete).toBe(true);
  });

  it('an attachment only in /AF', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false }], noNames: true }));
    expect(r.files.files).toEqual([file('a.xml', { inNameTree: false })]);
    expect(r.files.complete).toBe(true);
  });

  it('a file specification no catalog entry leads to is listed too', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false, inAF: false }], noNames: true }));
    expect(r.files.files).toEqual([file('a.xml', { inNameTree: false, inAssociatedFiles: false })]);
    expect(r.files.complete).toBe(true);
  });

  it('a name tree with intermediate nodes', async () => {
    const bytes = attachmentDoc({
      attachments: [{ name: 'factur-x.xml', inNameTree: false }],
      xmp: invoiceXmp(),
      noNames: true,
      catalog: '/Names << /EmbeddedFiles 30 0 R >>',
      objects: [
        { num: 30, body: '<< /Kids [31 0 R] >>' },
        { num: 31, body: '<< /Limits [{{a}} {{z}}] /Kids [32 0 R] >>' },
        { num: 32, body: `<< /Limits [{{a}} {{z}}] /Names [{{factur-x.xml}} ${specNum(0)} 0 R] >>` },
      ],
    });
    const r = await report(bytes);
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('/Limits of a leaf that reach back to the last key of the leaf before: not complete', async () => {
    // A reader that searches by /Limits looks in the wrong leaf (qpdf then fails to show one of the files).
    const tree = (low: string) =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }, { name: 'b.xml', inNameTree: false }],
        noNames: true,
        catalog: '/Names << /EmbeddedFiles << /Kids [30 0 R 31 0 R] >> >>',
        objects: [
          { num: 30, body: `<< /Limits [{{a.xml}} {{a.xml}}] /Names [{{a.xml}} ${specNum(0)} 0 R] >>` },
          { num: 31, body: `<< /Limits [{{${low}}} {{b.xml}}] /Names [{{b.xml}} ${specNum(1)} 0 R] >>` },
        ],
      });
    expect((await report(tree('a.xml0'))).files.complete).toBe(true);
    expect((await report(tree('a.xml'))).files.complete).toBe(false);
  });

  it('a kid of the page tree that is not a dictionary: structure.repaired, and complete (pages are not covered)', async () => {
    const bytes = attachmentDoc({ attachments: [{ name: 'a.xml' }] });
    const broken = latin1(Buffer.from(bytes).toString('latin1').replace('/Kids [3 0 R] /Count 1', '/Kids [5    ] /Count 1'));
    const r = await report(broken);
    expect(r.inspection.structure.repaired).toBe(true);
    expect(r.files).toEqual({ files: [file('a.xml')], complete: true });
  });

  it('/Limits of a leaf that reach on to the first key of the leaf after: not complete', async () => {
    const tree = (high: string) =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }, { name: 'b.xml', inNameTree: false }],
        noNames: true,
        catalog: '/Names << /EmbeddedFiles << /Kids [30 0 R 31 0 R] >> >>',
        objects: [
          { num: 30, body: `<< /Limits [{{a.xml}} {{${high}}}] /Names [{{a.xml}} ${specNum(0)} 0 R] >>` },
          { num: 31, body: `<< /Limits [{{b.xml}} {{b.xml}}] /Names [{{b.xml}} ${specNum(1)} 0 R] >>` },
        ],
      });
    expect((await report(tree('a.xml0'))).files.complete).toBe(true);
    expect((await report(tree('b.xml'))).files.complete).toBe(false);
  });

  it('a name tree whose kids loop: read, not complete', async () => {
    const bytes = attachmentDoc({
      attachments: [{ name: 'a.xml', inNameTree: false }],
      noNames: true,
      catalog: '/Names << /EmbeddedFiles 30 0 R >>',
      objects: [
        { num: 30, body: '<< /Kids [31 0 R] >>' },
        { num: 31, body: '<< /Kids [30 0 R 32 0 R] >>' },
        { num: 32, body: `<< /Names [{{a.xml}} ${specNum(0)} 0 R] >>` },
      ],
    });
    const r = await report(bytes);
    expect(r.files.files).toEqual([file('a.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('a name tree deeper than maxDepth: read, not complete', async () => {
    const objects = Array.from({ length: 70 }, (_, i) => ({ num: 100 + i, body: `<< /Kids [${101 + i} 0 R] >>` }));
    objects.push({ num: 170, body: `<< /Names [{{a.xml}} ${specNum(0)} 0 R] >>` });
    const bytes = attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false }], noNames: true, catalog: '/Names << /EmbeddedFiles 100 0 R >>', objects });
    const r = await report(bytes);
    expect(r.files.files).toEqual([file('a.xml', { inNameTree: false })]);
    expect(r.files.complete).toBe(false);
  });

  it('/UF in UTF-16BE and /F in PDFDocEncoding giving the same name', async () => {
    const name = 'Rechnung-ä.xml';
    const r = await report(attachmentDoc({ attachments: [{ name, uf: utf16Hex(name), key: utf16Hex(name) }] }));
    expect(r.files.files).toEqual([file(name)]);
    expect(r.files.complete).toBe(true);
  });

  it('/F only, and /UF only', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', uf: null, ef: '<< /F $S 0 R >>' }, { name: 'b.xml', f: null }] }));
    expect(r.files.files.map((f) => f.name)).toEqual(['a.xml', 'b.xml']);
    expect(r.files.complete).toBe(true);
  });

  it('a file specification with no name', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', f: null, uf: null }] }));
    expect(r.files.files).toEqual([file('a.xml', { name: null })]);
    expect(r.files.complete).toBe(false);
  });

  it('a name given by reference', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', f: null, uf: '40 0 R' }], objects: [{ num: 40, body: '{{a.xml}}' }] }));
    expect(r.files.files).toEqual([file('a.xml')]);
    expect(r.files.complete).toBe(true);
  });

  it('a stream whose /Length is given by reference', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', lengthRef: 41 }], xmp: invoiceXmp() }));
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });
});

describe('when the report is not complete', () => {
  const base = (): Uint8Array => invoiceDoc(FACTUR);

  it('the file specification is redefined in an update with another name', async () => {
    const spec = `<< /Type /Filespec /F (evil.exe) /UF (evil.exe) /AFRelationship /Data /EF << /F ${streamNum(0)} 0 R /UF ${streamNum(0)} 0 R >> >>`;
    const r = await report(appendUpdate(base(), { objects: [{ num: specNum(0), body: spec }] }));
    expect(r.inspection.structure.shadowedObjects).toBeGreaterThan(0);
    expect(r.files.files.map((f) => f.name)).toEqual(['evil.exe']);
    expect(r.files.complete).toBe(false);
    expect(acceptsInvoice(r)).toBe(false);
  });

  it('a hidden second definition of the stream', async () => {
    const hidden = `${streamNum(0)} 0 obj\n<< /Type /EmbeddedFile /Length 4 >>\nstream\nMZxx\nendstream\nendobj\n`;
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objects: [{ num: 40, stream: hidden }] }));
    expect(r.inspection.structure.hiddenObjects).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('a repeated /UF key', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', specExtra: '/UF (evil.exe)' }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(false);
  });

  it('a repeated /EF key', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', specExtra: `/EF << /F ${streamNum(0)} 0 R >>` }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(false);
  });

  it('a repeated key of the stream dictionary', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', streamExtra: '/Subtype /application#2Fx-msdownload' }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(false);
  });

  it('/EF with /F and /UF leading to different streams: two entries', async () => {
    const r = await report(
      attachmentDoc({
        attachments: [{ name: 'factur-x.xml', ef: '<< /F $S 0 R /UF 40 0 R >>' }],
        xmp: invoiceXmp(),
        objects: [{ num: 40, dict: '/Type /EmbeddedFile', stream: 'MZ' }],
      }),
    );
    expect(r.inspection.active.embeddedFile).toBe(2);
    expect(r.files.files).toHaveLength(2);
    expect(r.files.files.map((f) => f.size).sort()).toEqual([2, XML_SIZE]);
    expect(r.files.complete).toBe(false);
  });

  it('/F and /UF giving different names', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', f: '{{evil.exe}}' }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('a name-tree key that differs from the file name', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', key: '{{evil.exe}}' }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('the same file specification twice in the name tree', async () => {
    const r = await report(
      attachmentDoc({
        attachments: [{ name: 'factur-x.xml', inNameTree: false }],
        xmp: invoiceXmp(),
        noNames: true,
        catalog: `/Names << /EmbeddedFiles << /Names [{{factur-x.xml}} ${specNum(0)} 0 R {{factur-x.xml}} ${specNum(0)} 0 R] >> >>`,
      }),
    );
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });

  it('a platform-specific name (/Unix)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', specExtra: '/Unix (evil.sh)' }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('two file specifications for one stream', async () => {
    const r = await report(
      attachmentDoc({
        attachments: [{ name: 'factur-x.xml' }],
        xmp: invoiceXmp(),
        objects: [{ num: 40, body: `<< /Type /Filespec /F (copy.exe) /UF (copy.exe) /EF << /F ${streamNum(0)} 0 R >> >>` }],
      }),
    );
    expect(r.inspection.active.embeddedFile).toBe(1);
    expect(r.files.files.map((f) => f.name).sort()).toEqual(['copy.exe', 'factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('a dangling /EF reference', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ef: '<< /F 99 0 R /UF 99 0 R >>' }], xmp: invoiceXmp() }));
    expect(r.inspection.active.unresolved).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('a direct /EF value that is not a stream', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ef: '<< /F << /Length 0 >> >>' }], xmp: invoiceXmp() }));
    expect(r.inspection.active.embeddedFile).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('an /EF that is not a dictionary', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ef: `[$S 0 R]` }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(false);
  });

  it('an embedded file stream that no file specification refers to', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objects: [{ num: 40, dict: '/Type /EmbeddedFile', stream: 'MZ' }] }));
    expect(r.inspection.active.embeddedFile).toBe(2);
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('a file specification in an object marked free', async () => {
    // An update defines object 41, a second specification of the invoice stream, but its table marks 41 free:
    // a reader that follows the table does not see it, one that rebuilds the file does.
    const spec = `<< /Type /Filespec /F (evil.exe) /UF (evil.exe) /EF << /F ${streamNum(0)} 0 R >> >>`;
    const updated = Buffer.from(appendUpdate(invoiceDoc(FACTUR), { objects: [{ num: 41, body: spec }] })).toString('latin1');
    const at = updated.lastIndexOf(' n \ntrailer');
    expect(at).toBeGreaterThan(0);
    const r = await report(latin1(`${updated.slice(0, at)} f \ntrailer${updated.slice(at + ' n \ntrailer'.length)}`));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('a stream that decompresses past maxStreamBytes: the file opens, the size is null', async () => {
    const big = 'a'.repeat(300_000);
    const bytes = attachmentDoc({ attachments: [{ name: 'factur-x.xml', content: big }], xmp: invoiceXmp() });
    const r = await report(bytes, { limits: { maxStreamBytes: 100_000 } });
    expect(r.files.files).toEqual([file('factur-x.xml', { size: null })]);
    expect(r.files.complete).toBe(false);
  });

  it('a stream that decompresses to exactly maxStreamBytes is measured', async () => {
    const bytes = attachmentDoc({ attachments: [{ name: 'a.bin', content: new Uint8Array(100_000), mediaType: null }] });
    const r = await report(bytes, { limits: { maxStreamBytes: 100_000 } });
    expect(r.files.files[0].size).toBe(100_000);
    expect(r.files.complete).toBe(true);
  });

  it('a stream that decompresses past maxInflateBytes: the file opens, the size is null', async () => {
    const big = 'a'.repeat(300_000);
    const bytes = attachmentDoc({ attachments: [{ name: 'factur-x.xml', content: big }], xmp: invoiceXmp() });
    const r = await report(bytes, { limits: { maxInflateBytes: 100_000 } });
    expect(r.files.files[0].size).toBeNull();
    expect(r.files.complete).toBe(false);
  });

  it('corrupt compressed data: the file opens, the size is null', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', raw: latin1('not compressed data at all') }], xmp: invoiceXmp() }));
    expect(r.files.files).toEqual([file('factur-x.xml', { size: null })]);
    expect(r.files.complete).toBe(false);
  });

  it('a filter this library does not decode: the size is null', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.jpg', plain: true, streamExtra: '/Filter /DCTDecode' }] }));
    expect(r.files.files[0].size).toBeNull();
    expect(r.files.complete).toBe(false);
  });

  it('data in an external file (/F in the stream dictionary)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', streamExtra: '/F (other.xml)' }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(false);
  });

  it('a wrong stream /Length', async () => {
    const bytes = attachmentDoc({ attachments: [{ name: 'factur-x.xml', plain: true }], xmp: invoiceXmp() });
    const text = Buffer.from(bytes).toString('latin1');
    const length = `/Length ${XML_SIZE} >>`;
    expect(text).toContain(length);
    const r = await report(latin1(text.replace(length, `/Length ${XML_SIZE - 5} >>`)));
    expect(r.files.complete).toBe(false);
  });

  it('a negative stream /Length: the data is measured up to endstream', async () => {
    const bytes = attachmentDoc({ attachments: [{ name: 'factur-x.xml', plain: true }], xmp: invoiceXmp() });
    const text = Buffer.from(bytes).toString('latin1');
    const r = await report(latin1(text.replace(`/Length ${XML_SIZE} >>`, '/Length -1 >>')));
    // Up to endstream, with the end of line before it, as a reader that looks for endstream reads it.
    expect(r.files.files[0].size).toBe(XML_SIZE + 1);
    expect(r.files.complete).toBe(false);
  });

  it('a catalog with a repeated /Names', async () => {
    const r = await report(invoiceDoc(FACTUR, { catalog: '/Names << >>' }));
    expect(r.files.complete).toBe(false);
  });
});

describe('the XMP declaration', () => {
  const xmpDoc = (xmp: string): Uint8Array => attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp });

  it('in attribute form', async () => {
    const r = await report(xmpDoc(invoiceXmp({ form: 'attribute' })));
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  /** A packet whose one description is `description` (the Factur-X namespace bound to fx on the root). */
  const packetWith = (description: string): string =>
    `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${description}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  const props = (attrs = '', inner = (n: string, v: string) => `<fx:${n}>${v}</fx:${n}>`): string =>
    `<rdf:Description rdf:about=""${attrs} xmlns:fx="${FACTUR_X}">${Object.entries(FACTUR.props).map(([n, v]) => inner(n, v)).join('')}</rdf:Description>`;

  it.each([
    ['attributes separated by a tab, a line feed and a carriage return', `<rdf:Description\trdf:about=""\nxmlns:fx="${FACTUR_X}"\r${Object.entries(FACTUR.props).map(([n, v]) => `fx:${n}="${v}"`).join('\n')}/>`],
    ['attributes in single quotes', `<rdf:Description rdf:about='' xmlns:fx='${FACTUR_X}' ${Object.entries(FACTUR.props).map(([n, v]) => `fx:${n}='${v}'`).join(' ')}/>`],
    ['properties in the default namespace', `<rdf:Description rdf:about="">${Object.entries(FACTUR.props).map(([n, v]) => `<${n} xmlns="${FACTUR_X}">${v}</${n}>`).join('')}</rdf:Description>`],
    ['properties with xml:lang', props('', (n, v) => `<fx:${n} xml:lang="x-default">${v}</fx:${n}>`)],
    ['a property with rdf:resource and an end tag, empty', props(' xmlns:dc="http://purl.org/dc/elements/1.1/"', (n, v) => (n === 'Version' ? `<dc:relation rdf:resource="x"></dc:relation><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['another description about an absolute URI', `${props()}<rdf:Description rdf:about="uuid:3e8c" xmlns:fx="${FACTUR_X}"><fx:Note>x</fx:Note></rdf:Description>`],
    ['an xmpMM history entry about the document, as some producers write it', props(' xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"', (n, v) => (n === 'Version' ? `<xmpMM:History><rdf:Seq><rdf:li><rdf:Description rdf:about=""><stEvt:action>converted</stEvt:action></rdf:Description></rdf:li></rdf:Seq></xmpMM:History><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['a nested blank description', props(' xmlns:dc="http://purl.org/dc/elements/1.1/"', (n, v) => (n === 'Version' ? `<dc:relation><rdf:Description><dc:title>x</dc:title></rdf:Description></dc:relation><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['another description about an absolute URI with a raw tab in a value', `${props()}<rdf:Description rdf:about="uuid:3e8c" xmlns:fx="${FACTUR_X}" fx:DocumentType="IN\tVOICE"/>`],
  ])('%s: the declaration is read', async (_name, description) => {
    expect((await report(xmpDoc(packetWith(description)))).eInvoice).toEqual(claim(FACTUR));
  });

  it.each([
    ['a typed node about the document with another value', `${props()}<fx:Thing rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>ORDER</fx:DocumentType></fx:Thing>`],
    ['a typed node about another resource', `${props()}<fx:Thing rdf:about="uuid:1" xmlns:fx="${FACTUR_X}"><fx:DocumentType>ORDER</fx:DocumentType></fx:Thing>`],
    ['a property of the namespace holding a nested description', props('', (n, v) => (n === 'Version' ? `<fx:Other><rdf:Description><fx:Note>x</fx:Note></rdf:Description></fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['a property of the namespace with rdf:resource', props('', (n, v) => (n === 'Version' ? `<fx:Other rdf:resource="x"></fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['xml:base on the description', props(' xml:base="http://example.com/x"')],
    ['xml:base on rdf:RDF', `</rdf:RDF><rdf:RDF xml:base="http://example.com/x" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${props()}`],
    ['an rdf:about of white space only', `${props()}<rdf:Description rdf:about=" " xmlns:fx="${FACTUR_X}"><fx:DocumentType>ORDER</fx:DocumentType></rdf:Description>`],
    ['an rdf:about that is a relative reference', `${props()}<rdf:Description rdf:about="#d" xmlns:fx="${FACTUR_X}"><fx:DocumentType>ORDER</fx:DocumentType></rdf:Description>`],
    ['a description about the document nested in a property', props('', (n, v) => (n === 'Version' ? `<fx:Other><rdf:Description rdf:about=""><fx:DocumentType>ORDER</fx:DocumentType></rdf:Description></fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['an unqualified attribute other than about (no shape producers write)', props(' nodeID="n"')],
    ['rdf:about with rdf:nodeID', props(' rdf:nodeID="n"')],
    ['one rdf:ID twice', `${props()}<rdf:Description rdf:ID="a"/><rdf:Description rdf:ID="a"/>`],
    ['rdf:resource with rdf:nodeID', props('', (n, v) => (n === 'Version' ? `<fx:Other rdf:resource="x" rdf:nodeID="b"/><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['rdf:li as an attribute', props(' rdf:li="x"')],
    ['rdf:aboutEach', `${props()}<rdf:Description rdf:aboutEach="#b"/>`],
    ['rdf:bagID', props(' rdf:bagID="b"')],
    ['a node element directly in a node element', props('', (n, v) => (n === 'Version' ? `<rdf:Description><fx:Note>x</fx:Note></rdf:Description><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['two node elements in one property', props('', (n, v) => (n === 'Version' ? `<fx:Other><rdf:Description/><rdf:Description/></fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['an rdf:ID that is not a name', `${props()}<rdf:Description rdf:ID="1a"/>`],
    ['two attributes with one expanded name', `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" xmlns:f2="${FACTUR_X}" fx:DocumentType="INVOICE" f2:DocumentType="INVOICE"/>`],
    ['an element name with two colons', props('', (n, v) => (n === 'Version' ? `<fx:a:b>x</fx:a:b><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['an attribute name with two colons', props(' fx:a:b="x"')],
    ['an attribute name ending in a colon', props(' fx:="x"')],
    ['the prefix xml bound to another namespace', props(' xmlns:xml="urn:x"')],
    ['the XML namespace bound to another prefix', props(' xmlns:x2="http://www.w3.org/XML/1998/namespace"')],
    ['the prefix xmlns declared', props(' xmlns:xmlns="urn:x"')],
    ['the xmlns namespace bound to a prefix', props(' xmlns:x3="http://www.w3.org/2000/xmlns/"')],
    ['a prefix bound to no namespace', props(' xmlns:e=""')],
    ['an undeclared prefix on an element', props('', (n, v) => (n === 'Version' ? `<un:a>x</un:a><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['text inside a node element', props('', (n, v) => (n === 'Version' ? `text<fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['text inside rdf:RDF', `text${props()}`],
    ['rdf:resource with text', props('', (n, v) => (n === 'Version' ? `<fx:Other rdf:resource="x">t</fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['rdf:resource with a node element', props('', (n, v) => (n === 'Version' ? `<fx:Other rdf:resource="x"><rdf:Description/></fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['text and a node element in one property', props('', (n, v) => (n === 'Version' ? `<fx:Other>t<rdf:Description/></fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['parseType Resource with text', props('', (n, v) => (n === 'Version' ? `<fx:Other rdf:parseType="Resource">t</fx:Other><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['parseType Resource with rdf:resource', props('', (n, v) => (n === 'Version' ? `<fx:Other rdf:parseType="Resource" rdf:resource="x"/><fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['text after a comment inside a node element', props('', (n, v) => (n === 'Version' ? `<!--c-->text<fx:${n}>${v}</fx:${n}>` : `<fx:${n}>${v}</fx:${n}>`))],
    ['a description without rdf:about (a blank node, not the document)', `<rdf:Description xmlns:fx="${FACTUR_X}">${Object.entries(FACTUR.props).map(([n, v]) => `<fx:${n}>${v}</fx:${n}>`).join('')}</rdf:Description>`],
    ['a description with rdf:ID', props(' rdf:ID="d"')],
    ['a description with rdf:nodeID', props(' rdf:nodeID="d"')],
    ['a property with another attribute in the XML namespace', props('', (n, v) => `<fx:${n} xml:space="preserve">${v}</fx:${n}>`)],
    ['a property with a lang attribute of another namespace', props(' xmlns:o="urn:o"', (n, v) => `<fx:${n} o:lang="en">${v}</fx:${n}>`)],
    ['one property name that starts with a colon, among the others', `<rdf:Description rdf:about="" xmlns="${FACTUR_X}" xmlns:fx="${FACTUR_X}">${Object.entries(FACTUR.props).map(([n, v], i) => (i === 0 ? `<:${n}>${v}</:${n}>` : `<fx:${n}>${v}</fx:${n}>`)).join('')}</rdf:Description>`],
    ['one property twice with one value, in two languages', props('', (n, v) => `<fx:${n}>${v}</fx:${n}><fx:${n} xml:lang="de">${v}</fx:${n}>`)],
    ['a property name that starts with a colon (not a qualified name)', `<rdf:Description rdf:about="">${Object.entries(FACTUR.props).map(([n, v]) => `<:${n} xmlns="${FACTUR_X}">${v}</:${n}>`).join('')}</rdf:Description>`],
  ])('%s: no declaration', async (_name, description) => {
    expect((await report(xmpDoc(packetWith(description)))).eInvoice).toBeNull();
  });

  it('properties written as empty element tags: no declaration', async () => {
    expect((await report(xmpDoc(packetWith(props('', (n) => `<fx:${n}/>`))))).eInvoice).toBeNull();
  });

  it('properties written as empty elements with end tags: a declaration of empty values', async () => {
    const r = await report(xmpDoc(packetWith(props('', (n) => `<fx:${n}></fx:${n}>`))));
    expect(r.eInvoice).toEqual({ schema: 'factur-x', documentType: '', documentFileName: '', version: '', conformanceLevel: '' });
  });

  it('with another prefix bound to the namespace', async () => {
    const r = await report(xmpDoc(invoiceXmp({ prefix: 'inv' })));
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('with some properties missing', async () => {
    const r = await report(xmpDoc(invoiceXmp({ props: { DocumentFileName: 'factur-x.xml' } })));
    expect(r.eInvoice).toEqual({ schema: 'factur-x', documentType: null, documentFileName: 'factur-x.xml', version: null, conformanceLevel: null });
  });

  it('the namespace in another case is another namespace', async () => {
    const r = await report(xmpDoc(invoiceXmp({ ns: FACTUR_X.toLowerCase() })));
    expect(r.eInvoice).toBeNull();
  });

  // What an RDF reading gives the document: the properties of an rdf:Description about it (rdf:about absent or
  // empty), directly under rdf:RDF, as attributes or as child elements.
  const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
  const packet = (body: string): string =>
    `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  const named = (file: string): string => `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>${file}</fx:DocumentFileName></rdf:Description>`;
  const only = (file: string): EInvoiceClaim => ({ schema: 'factur-x', documentType: null, documentFileName: file, version: null, conformanceLevel: null });

  it('a property nested in the value of another property gives no declaration, beside one about the document too', async () => {
    const nested = `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:subject><rdf:Bag><rdf:li rdf:parseType="Resource"><fx:DocumentFileName>other.xml</fx:DocumentFileName></rdf:li></rdf:Bag></dc:subject></rdf:Description>`;
    expect((await report(xmpDoc(packet(nested)))).eInvoice).toBeNull();
    expect((await report(xmpDoc(packet(named('factur-x.xml') + nested)))).eInvoice).toBeNull();
  });

  it('a description about another resource is not the document\'s', async () => {
    const other = `<rdf:Description rdf:about="urn:example:other" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>other.xml</fx:DocumentFileName></rdf:Description>`;
    expect((await report(xmpDoc(packet(other)))).eInvoice).toBeNull();
    expect((await report(xmpDoc(packet(named('factur-x.xml') + other)))).eInvoice).toEqual(only('factur-x.xml'));
  });

  it('an unqualified about (an older form not every RDF/XML parser takes): no declaration, whatever it names', async () => {
    const other = `<rdf:Description about="urn:example:other" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>other.xml</fx:DocumentFileName></rdf:Description>`;
    expect((await report(xmpDoc(packet(other)))).eInvoice).toBeNull();
    const document = `<rdf:Description about="" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>factur-x.xml</fx:DocumentFileName></rdf:Description>`;
    expect((await report(xmpDoc(packet(document)))).eInvoice).toBeNull();
  });

  it('a prefix bound only in a sibling element is not bound', async () => {
    const body = `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"/><rdf:Description rdf:about=""><fx:DocumentFileName>other.xml</fx:DocumentFileName></rdf:Description>`;
    expect((await report(xmpDoc(packet(body)))).eInvoice).toBeNull();
  });

  it('a typed node is not a property', async () => {
    expect((await report(xmpDoc(packet(`<fx:DocumentFileName rdf:about="" xmlns:fx="${FACTUR_X}">other.xml</fx:DocumentFileName>`)))).eInvoice).toBeNull();
  });

  it('the rdf namespace under another prefix', async () => {
    const body = `<r:RDF xmlns:r="${RDF}"><r:Description r:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>factur-x.xml</fx:DocumentFileName></r:Description></r:RDF>`;
    const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/">${body}</x:xmpmeta>`;
    expect((await report(xmpDoc(xmp))).eInvoice).toEqual(only('factur-x.xml'));
  });

  it('references in a value are decoded; whitespace is kept', async () => {
    expect((await report(xmpDoc(packet(named('factur&#x2D;x&amp;.xml'))))).eInvoice).toEqual(only('factur-x&.xml'));
    expect((await report(xmpDoc(packet(named(' factur-x.xml\n'))))).eInvoice).toEqual(only(' factur-x.xml\n'));
  });

  it('a packet that is not well-formed XML gives no declaration', async () => {
    expect((await report(xmpDoc(packet(named('factur-x.xml') + '<unclosed>')))).eInvoice).toBeNull();
  });

  it('two invoice namespaces with properties: no declaration', async () => {
    const extra = `<rdf:Description rdf:about="" xmlns:zf="${ZUGFERD_2}"><zf:DocumentFileName>zugferd-invoice.xml</zf:DocumentFileName></rdf:Description>`;
    const r = await report(xmpDoc(invoiceXmp({ extra })));
    expect(r.eInvoice).toBeNull();
  });

  it('a property given twice with different values: no declaration', async () => {
    const extra = `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>evil.xml</fx:DocumentFileName></rdf:Description>`;
    const r = await report(xmpDoc(invoiceXmp({ extra })));
    expect(r.eInvoice).toBeNull();
  });

  it('a property given twice with the same value', async () => {
    const extra = `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" fx:DocumentFileName="factur-x.xml"/>`;
    const r = await report(xmpDoc(invoiceXmp({ extra })));
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('a property inside an XML comment in rdf:RDF: no declaration (no comment is read there)', async () => {
    const extra = `<!-- <fx:DocumentFileName>evil.xml</fx:DocumentFileName> -->`;
    const r = await report(xmpDoc(invoiceXmp({ extra })));
    expect(r.eInvoice).toBeNull();
  });

  it('the same prefix bound to another namespace in another element: that property is in the other namespace', async () => {
    const extra = `<rdf:Description rdf:about="" xmlns:fx="urn:example:other#"><fx:DocumentFileName>evil.xml</fx:DocumentFileName></rdf:Description>`;
    const r = await report(xmpDoc(invoiceXmp({ extra })));
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('a value that is not plain text: no declaration', async () => {
    const r = await report(xmpDoc(invoiceXmp({ props: { DocumentFileName: '<![CDATA[factur-x.xml]]>' } })));
    expect(r.eInvoice).toBeNull();
  });

  it('Order-X is not an invoice declaration', async () => {
    const r = await report(xmpDoc(invoiceXmp({ ns: ORDER_X, props: { DocumentType: 'ORDER', DocumentFileName: 'order-x.xml', Version: '1.0', ConformanceLevel: 'BASIC' } })));
    expect(r.eInvoice).toBeNull();
  });

  it('no invoice namespace', async () => {
    const r = await report(xmpDoc(invoiceXmp({ ns: null })));
    expect(r.eInvoice).toBeNull();
    expect(r.inspection.pdfa).toEqual({ part: 3, conformance: 'B' });
  });

  it('a declaration without the file', async () => {
    const r = await report(doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML', stream: Buffer.from(invoiceXmp(), 'utf8') }] }));
    expect(r.files).toEqual({ files: [], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('a metadata stream with a second definition: the one in force is read; the files are not affected', async () => {
    const updated = appendUpdate(invoiceDoc(FACTUR), { objects: [{ num: 12, dict: '/Type /Metadata /Subtype /XML', stream: Buffer.from(invoiceXmp({ props: { DocumentFileName: 'other.xml' } }), 'utf8') }] });
    const r = await report(updated);
    expect(r.eInvoice?.documentFileName).toBe('other.xml');
    expect(r.files.complete).toBe(true);
  });
});

describe('bounds', () => {
  /** `n` attachments of `size` zero bytes each (compressed to a few kB). */
  const many = (n: number, size: number): Uint8Array =>
    attachmentDoc({ attachments: Array.from({ length: n }, (_, i) => ({ name: `f${i}.bin`, content: new Uint8Array(size), mediaType: null })) });

  it('repeated huge attachments: decoding stops at the budget, the call ends', async () => {
    const before = sample();
    const started = performance.now();
    const r = await report(many(30, 10_000_000));
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(allowance(10_000, slowdown([...before, ...sample()]), 30_000));
    expect(r.files.files).toHaveLength(30);
    expect(r.files.files.filter((f) => f.size === 10_000_000).length).toBe(10);
    expect(r.files.files.slice(10).every((f) => f.size === null)).toBe(true);
    expect(r.files.complete).toBe(false);
  });

  it('a timeout while attachments are decoded is a TIMEOUT', async () => {
    const bytes = many(100, 20_000_000);
    await expectCode(open(bytes, { limits: { maxInflateBytes: 1e10, timeoutMs: 300 } }), 'TIMEOUT');
  });

  it('an abort while attachments are decoded is ABORTED', async () => {
    const bytes = many(100, 20_000_000);
    await expectCode(open(bytes, { limits: { maxInflateBytes: 1e10, timeoutMs: 60_000 }, signal: AbortSignal.timeout(300) }), 'ABORTED');
  });
});

describe('reader limits', () => {
  it('with raised limits: a file of 75 000 000 bytes decoded is complete; one byte more, not (pypdf stops there)', async () => {
    const limits = { maxStreamBytes: 300_000_000, maxInflateBytes: 600_000_000, timeoutMs: 60_000 };
    const sized = (n: number) => attachmentDoc({ attachments: [{ name: 'a.bin', content: new Uint8Array(n), mediaType: null }], noAF: true });
    const ok = await report(sized(75_000_000), { limits });
    expect(ok.files.files[0].size).toBe(75_000_000);
    expect(ok.files.complete).toBe(true);
    const over = await report(sized(75_000_001), { limits });
    expect(over.files.files[0].size).toBe(75_000_001);
    expect(over.files.complete).toBe(false);
  });

  it('with raised limits: files of 250 000 000 bytes decoded together are complete; one byte more, not (pypdf stops there)', async () => {
    const limits = { maxStreamBytes: 300_000_000, maxInflateBytes: 600_000_000, timeoutMs: 60_000 };
    const sized = (last: number) =>
      attachmentDoc({ attachments: [70_000_000, 70_000_000, 70_000_000, last].map((n, i) => ({ name: `${i}.bin`, content: new Uint8Array(n), mediaType: null })), noAF: true });
    expect((await report(sized(40_000_000), { limits })).files.complete).toBe(true);
    expect((await report(sized(40_000_001), { limits })).files.complete).toBe(false);
  });

  it('with raised limits: an object stream that decodes to 75 000 000 bytes is complete; one byte more, not (pypdf stops there)', async () => {
    const limits = { maxStreamBytes: 300_000_000, maxInflateBytes: 600_000_000, timeoutMs: 60_000 };
    // The decoded data of object stream 60: its header (`num offset ` for each member, then an end of line) and
    // each member followed by an end of line. The last member is padded with spaces to the size wanted.
    const sized = (n: number) => {
      const members = [{ num: 41, body: '<< /A 1 >>' }, { num: 42, body: 'null' }];
      let header = '';
      let at = 0;
      for (const m of members) {
        header += `${m.num} ${at} `;
        at += m.body.length + 1;
      }
      const pad = n - (header.length + 1) - at;
      members[1].body = `(${'x'.repeat(pad + 2)})`;
      return doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members }] });
    };
    expect((await report(sized(75_000_000), { limits })).files.complete).toBe(true);
    expect((await report(sized(75_000_001), { limits })).files.complete).toBe(false);
  });

  it('a comment before the header of numbers of an object stream (pypdf reads no offset): not complete', async () => {
    const members = [{ num: 41, body: '<< /A 1 >>' }];
    expect((await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members }] }))).files.complete).toBe(true);
    expect((await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members, prefix: '%x\n' }] }))).files.complete).toBe(false);
  });

  it.each([
    ['1 001 comments', `${'%c\n'.repeat(1001)}null`],
    ['a number of 301 characters', `${'0'.repeat(300)}1`],
    ['a reference with 30 spaces', `5${' '.repeat(30)}0 R`],
  ])('a member no entry lists (free, or shadowed by an object of its number) with %s: not complete, pypdf parses every member', async (_name, body) => {
    const members = (last: string) => [{ num: 41, body: '<< /A 1 >>' }, { num: 42, body: last, unlisted: true }];
    expect((await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members: members('null') }] }))).files.complete).toBe(true);
    expect((await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members: members(body) }] }))).files.complete).toBe(false);
    const shadowed = doc({ catalog: '/X 41 0 R', objects: [{ num: 42, body: 'null' }], objectStreams: [{ num: 60, members: members(body) }] });
    expect((await report(shadowed)).files.complete).toBe(false);
  });

  it('an older definition of an object, superseded by an update, with 70 leading zeros in its header (pypdf reads it again): not complete', async () => {
    const base = (zeros: number): Uint8Array => {
      const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }], objects: [{ num: 40, body: '<< /A 1 >>' }] })).toString('latin1');
      return rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace('\n40 0 obj\n', `\n${'0'.repeat(zeros)}40 0 obj\n`));
    };
    const update = { objects: [{ num: 40, body: '<< /A 2 >>' }] };
    expect((await report(appendUpdate(base(0), update))).files.complete).toBe(true);
    expect((await report(appendUpdate(base(70), update))).files.complete).toBe(false);
  });

  it('a tab in the last object of an object stream: not complete', async () => {
    const members = (last: string) => [{ num: 41, body: '<< /A 1 >>' }, { num: 42, body: last }];
    expect((await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members: members('[1 2]') }] }))).files.complete).toBe(true);
    expect((await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members: members('[1\t2]') }] }))).files.complete).toBe(false);
  });

  it('with raised limits: a stream of 75 000 000 bytes as written is complete; one byte more, not (pypdf refuses its /Length)', async () => {
    const limits = { maxBytes: 200_000_000, timeoutMs: 60_000 };
    const sized = (n: number) => doc({ objects: [{ num: 40, dict: '/Type /XObject', stream: new Uint8Array(n).fill(0x20) }] });
    expect((await report(sized(75_000_000), { limits })).files.complete).toBe(true);
    expect((await report(sized(75_000_001), { limits })).files.complete).toBe(false);
  });

  it('with raised limits: an array or a dictionary of 100 000 entries is complete; of 100 001, not (pypdf refuses the object)', async () => {
    const limits = { maxObjectValues: 1_000_000, maxValues: 4_000_000 };
    const arrayOf = (n: number) => attachmentDoc({ attachments: [{ name: 'a.xml' }], catalog: `/X [${'0 '.repeat(n)}]` });
    expect((await report(arrayOf(100_000), { limits })).files.complete).toBe(true);
    expect((await report(arrayOf(100_001), { limits })).files.complete).toBe(false);
    const dictOf = (n: number) => attachmentDoc({ attachments: [{ name: 'a.xml' }], objects: [{ num: 9, body: `<< ${Array.from({ length: n }, (_, i) => `/K${i} 0`).join(' ')} >>` }] });
    expect((await report(dictOf(100_000), { limits })).files.complete).toBe(true);
    expect((await report(dictOf(100_001), { limits })).files.complete).toBe(false);
    // In the trailer too.
    // With /Root and /Size: 100 000 entries, then 100 001.
    const trailer = (n: number) => doc({ trailer: Array.from({ length: n }, (_, i) => `/K${i} 0`).join(' ') });
    expect((await report(trailer(99_998), { limits })).files.complete).toBe(true);
    expect((await report(trailer(99_999), { limits })).files.complete).toBe(false);
    expect((await report(trailer(100_001), { limits })).files.complete).toBe(false);
    expect((await report(doc({ trailer: `/X [${'0 '.repeat(100_001)}]` }), { limits })).files.complete).toBe(false);
  });

  it('a name of 127 bytes anywhere in the file is complete; of 128, not (pdf.js warns as it reads it)', async () => {
    const named = (n: string) => attachmentDoc({ attachments: [{ name: 'a.xml' }], catalog: `/X /${n}` });
    expect((await report(named('n'.repeat(127)))).files.complete).toBe(true);
    expect((await report(named('n'.repeat(128)))).files.complete).toBe(false);
    // Counted once decoded: 127 bytes written as 131.
    expect((await report(named('#41#41' + 'n'.repeat(125)))).files.complete).toBe(true);
    expect((await report(named('#41#41' + 'n'.repeat(126)))).files.complete).toBe(false);
    // A key of the file specification, and the media type.
    expect((await report(attachmentDoc({ attachments: [{ name: 'a.xml', specExtra: `/${'K'.repeat(128)} 0` }] }))).files.complete).toBe(false);
    expect((await report(attachmentDoc({ attachments: [{ name: 'a.xml', mediaType: 'x'.repeat(128) }] }))).files.complete).toBe(false);
  });

  it('a file specification of 100 entries is complete; of 101, not (MuPDF loses the name and data of one past 101)', async () => {
    const junk = (n: number) => Array.from({ length: n }, (_, i) => `/A${i} 0`).join(' ');
    // Six entries of its own (/Type, /F, /UF, /AFRelationship, /Desc, /EF), and further keys that sort before them.
    for (const objectStream of [false, true]) {
      const ok = await report(attachmentDoc({ attachments: [{ name: 'a.xml', specExtra: junk(94) }], objectStream }));
      expect(ok.files.complete).toBe(true);
      const over = await report(attachmentDoc({ attachments: [{ name: 'a.xml', specExtra: junk(95) }], objectStream }));
      expect(over.files.files[0].name).toBe('a.xml');
      expect(over.files.complete).toBe(false);
    }
  });

  it('a name tree of 1 000 entries is complete; of 1 001, not (pypdf lists no file from it)', async () => {
    const tree = (n: number) =>
      attachmentDoc({ attachments: Array.from({ length: n }, (_, i) => ({ name: `f${String(i).padStart(4, '0')}.txt`, content: 'x', plain: true, mediaType: null, inAF: false })), noAF: true });
    const ok = await report(tree(1000));
    expect(ok.files.files).toHaveLength(1000);
    expect(ok.files.complete).toBe(true);
    const over = await report(tree(1001));
    expect(over.files.files).toHaveLength(1001);
    expect(over.files.files.every((f) => f.inNameTree)).toBe(true);
    expect(over.files.complete).toBe(false);
  });
});

describe('long and shared values', () => {
  const name4096 = 'n'.repeat(4092) + '.xml';
  it('a name of 4 096 bytes is read; one of 4 097 bytes is not, and the report is not complete', async () => {
    const ok = await report(attachmentDoc({ attachments: [{ name: name4096 }] }));
    expect(ok.files).toEqual({ files: [file(name4096)], complete: true });
    const long = 'n' + name4096;
    const r = await report(attachmentDoc({ attachments: [{ name: long, key: '{{a.xml}}' }] }));
    expect(r.files.files[0].name).toBeNull();
    expect(r.files.complete).toBe(false);
  });

  it('a name-tree key or a /Limits string longer than 4 096 bytes: not complete, the file still listed', async () => {
    const long = 'k'.repeat(4097);
    const key = await report(attachmentDoc({ attachments: [{ name: 'a.xml', key: `(${long})` }] }));
    expect(key.files.files[0].inNameTree).toBe(true);
    expect(key.files.complete).toBe(false);
    const limits = (lo: string) =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }],
        catalog: '/Names << /EmbeddedFiles << /Kids [30 0 R] >> >>',
        noNames: true,
        objects: [{ num: 30, body: `<< /Limits [(${lo}) (a.xml)] /Names [(a.xml) ${specNum(0)} 0 R] >>` }],
      });
    expect((await report(limits('0'.repeat(4096)))).files.complete).toBe(true);
    const r = await report(limits('0'.repeat(4097)));
    expect(r.files.files[0].inNameTree).toBe(true);
    expect(r.files.complete).toBe(false);
  });

  it('a /Kids or /Names array shared by two nodes of the name tree: not complete', async () => {
    const tree = (kids: string, a: string, b: string) =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }, { name: 'b.xml', inNameTree: false }],
        catalog: `/Names << /EmbeddedFiles << /Kids ${kids} >> >>`,
        noNames: true,
        objects: [
          { num: 30, body: `<< /Limits [(a.xml) (a.xml)] /Names ${a} >>` },
          { num: 31, body: `<< /Limits [(b.xml) (b.xml)] /Names ${b} >>` },
          { num: 32, body: `[(a.xml) ${specNum(0)} 0 R]` },
          { num: 33, body: `[30 0 R 31 0 R]` },
          { num: 34, body: `<< /Limits [(a.xml) (b.xml)] /Kids 33 0 R >>` },
        ],
      });
    const ok = await report(tree('[30 0 R 31 0 R]', '32 0 R', `[(b.xml) ${specNum(1)} 0 R]`));
    expect(ok.files.complete).toBe(true);
    expect((await report(tree('[30 0 R 31 0 R]', '32 0 R', '32 0 R'))).files.complete).toBe(false);
    // The same /Kids array in the root and in a kid: the kid's walk is not repeated.
    expect((await report(tree('33 0 R', '32 0 R', `[(b.xml) ${specNum(1)} 0 R]`))).files.complete).toBe(true);
    expect((await report(tree('[34 0 R 34 0 R]', '32 0 R', `[(b.xml) ${specNum(1)} 0 R]`))).files.complete).toBe(false);
  });

  it('the text of the report is bounded by the size of the file: past it, entries carry no text, and the report is not complete', async () => {
    // 600 file specifications, each of its own stream, each naming the file by one string of 2 048 bytes given by
    // reference: 1.2 million characters of names from a file of about 80 kB. 512 names fill the 1 048 576 exactly.
    const name = 'n'.repeat(2044) + '.bin';
    const bytes = doc({
      objects: [
        { num: 6, body: `(${name})` },
        ...Array.from({ length: 600 }, (_, i) => [
          { num: 100 + 2 * i, body: `<< /Type /Filespec /F 6 0 R /UF 6 0 R /EF << /F ${101 + 2 * i} 0 R >> >>` },
          { num: 101 + 2 * i, dict: '/Type /EmbeddedFile', stream: 'x' },
        ]).flat(),
      ],
    });
    const r = await report(bytes);
    expect(r.files.files).toHaveLength(600);
    const named = r.files.files.filter((f) => f.name === name).length;
    expect(named).toBe(512);
    expect(r.files.files.slice(named).every((f) => f.name === null && f.mediaType === null && f.relationship === null && f.xml === null)).toBe(true);
    expect(r.files.complete).toBe(false);
  });
});

describe('structure rules, each on its own', () => {
  /** The invoice as text, and its last cross-reference table and trailer. */
  const base = (): string => Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
  const lastTable = (t: string): number => t.lastIndexOf('\nxref\n') + 1;
  const complete = async (bytes: Uint8Array | string): Promise<boolean> => (await report(typeof bytes === 'string' ? latin1(bytes) : bytes)).files.complete;

  it('the highest object number at a third of the file length is not complete; just below it, complete (qpdf)', async () => {
    // Object n is the highest: the file is padded so that a third of its length is n, then n + 1.
    const make = (n: number, pad: number): string => Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: `(${'x'.repeat(pad)})` }, { num: n, body: 'null' }] })).toString('latin1');
    const n = Math.floor(make(1000, 0).length / 3) + 50;
    const sized = (third: number): string => {
      for (let pad = 0; ; pad += 1) {
        const t = make(n, pad);
        if (Math.floor(t.length / 3) === third) return t;
      }
    };
    expect(await complete(sized(n + 1))).toBe(true);
    expect(await complete(sized(n))).toBe(false);
  });

  it('/Limits whose high end is not a string', async () => {
    const bytes = attachmentDoc({
      attachments: [{ name: 'a.xml', inNameTree: false }],
      noNames: true,
      catalog: '/Names << /EmbeddedFiles << /Kids [30 0 R] >> >>',
      objects: [{ num: 30, body: `<< /Limits [{{a.xml}} 1] /Names [{{a.xml}} ${specNum(0)} 0 R] >>` }],
    });
    expect(await complete(bytes)).toBe(false);
  });

  it('Flate data without its checksum: measured as far as it goes, not complete', async () => {
    const z = flate(INVOICE_XML);
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', raw: z.subarray(0, z.length - 4) }] }));
    expect(r.files.files[0].size).toBe(XML_SIZE);
    expect(r.files.complete).toBe(false);
  });

  it('a control byte inside a literal string, in an object nothing refers to: complete', async () => {
    expect(await complete(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<< /A (a\u0001b\u007fc) >>' }] }))).toBe(true);
  });

  it('streams whose keyword is followed by CR LF: complete', async () => {
    const t = base();
    const body = t.slice(0, lastTable(t)).replaceAll('>>\nstream\n', '>>\nstream\r\n');
    expect(await complete(rebuildTable(body))).toBe(true);
  });

  it('a /Prev given by reference', async () => {
    const t = base();
    const prev = Number(/startxref\n(\d+)/.exec(t.slice(t.lastIndexOf('startxref')))![1]);
    const size = Number(/\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))![1]);
    const obj = `${size} 0 obj\n${prev}\nendobj\n`;
    const update = (p: string) => `${t}${obj}xref\n${size} 1\n${String(t.length).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size + 1} /Root 1 0 R /Prev ${p} >>\nstartxref\n${t.length + obj.length}\n%%EOF\n`;
    expect(await complete(update(String(prev)))).toBe(true);
    expect(await complete(update(`${size} 0 R`))).toBe(false);
  });

  it('a cross-reference stream whose number an update gives to another object (qpdf warns)', async () => {
    const bytes = invoiceDoc(FACTUR, { xref: 'stream' });
    const t = Buffer.from(bytes).toString('latin1');
    const num = Number(/(\d+) 0 obj\n<< \/Type \/XRef/.exec(t)![1]);
    expect(await complete(appendUpdate(bytes, { objects: [{ num: num + 1, body: 'null' }] }))).toBe(true);
    expect(await complete(appendUpdate(bytes, { objects: [{ num, body: 'null' }] }))).toBe(false);
  });

  it.each([
    ['CR LF', ' n\r\n', true],
    ['tab LF', ' n\t\n', false],
    ['CR CR', ' n\r\r', false],
    ['LF LF', ' n\n\n', false],
  ])('cross-reference entries ended by %s', async (_name, end, expected) => {
    const t = base();
    const at = lastTable(t);
    const trailer = t.indexOf('trailer', at);
    expect(await complete(t.slice(0, at) + t.slice(at, trailer).replaceAll(' n \n', end) + t.slice(trailer))).toBe(expected);
  });

  it('a tab between the offset and the generation of an entry', async () => {
    const t = base();
    const at = lastTable(t);
    const m = /\n(\d{10}) (00000 n)/.exec(t.slice(at))!;
    const i = at + m.index;
    expect(await complete(`${t.slice(0, i)}\n${m[1]}\t${m[2]}${t.slice(i + m[0].length)}`)).toBe(false);
  });

  it('a comment line before trailer, in the cross-reference table', async () => {
    const t = base();
    const at = t.indexOf('trailer', lastTable(t));
    expect(await complete(`${t.slice(0, at)}%c\n${t.slice(at)}`)).toBe(false);
  });

  it('a trailer with a key without a value (pdf.js and qpdf read it differently)', async () => {
    const t = base();
    const at = t.lastIndexOf('trailer');
    expect(await complete(t.slice(0, at) + t.slice(at).replace('/Root 1 0 R', '/Root 1 0 R /X'))).toBe(false);
  });

  it('an older cross-reference stream without /Size', async () => {
    const bytes = invoiceDoc(FACTUR, { xref: 'stream' });
    const plain = Buffer.from(appendUpdate(bytes, { objects: [{ num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' }] })).toString('latin1');
    expect(await complete(plain)).toBe(true);
    expect(await complete(plain.replace(/(<< \/Type \/XRef )\/Size/, '$1/Xize'))).toBe(false);
  });

  it.each([
    ['below the numbers its table lists', -2],
    ['equal to the highest number its table lists', -1],
  ])('an older trailer whose /Size is %s, under a newest /Size that covers them', async (_name, by) => {
    const t = base();
    const size = Number(/\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))![1]);
    const prev = Number(/startxref\n(\d+)/.exec(t.slice(t.lastIndexOf('startxref')))![1]);
    const older = (s: number) => t.slice(0, t.lastIndexOf('trailer')) + t.slice(t.lastIndexOf('trailer')).replace(`/Size ${size}`, `/Size ${String(s).padStart(String(size).length, ' ')}`);
    const update = (s: number) => {
      const o = older(s);
      return `${o}xref\n0 0\ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${prev} >>\nstartxref\n${o.length}\n%%EOF\n`;
    };
    expect(await complete(update(size))).toBe(true);
    expect(await complete(update(size + by))).toBe(false);
  });

  it('an /XRefStm that points at a blank line before its stream', async () => {
    const hybrid = (shift: number): string => {
      const t = base();
      const prev = Number(/startxref\n(\d+)/.exec(t.slice(t.lastIndexOf('startxref')))![1]);
      const num = Number(/\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))![1]);
      const before = `${t}\n`;
      const at = before.length;
      const row = String.fromCharCode(1, (at >>> 24) & 255, (at >>> 16) & 255, (at >>> 8) & 255, at & 255, 0, 0);
      const stream = `${num} 0 obj\n<< /Type /XRef /Size ${num + 1} /W [1 4 2] /Index [${num} 1] /Length 7 >>\nstream\n${row}\nendstream\nendobj\n`;
      return `${before}${stream}xref\n0 0\ntrailer\n<< /Size ${num + 1} /Root 1 0 R /Prev ${prev} /XRefStm ${at + shift} >>\nstartxref\n${at + stream.length}\n%%EOF\n`;
    };
    expect(await complete(hybrid(0))).toBe(true);
    expect(await complete(hybrid(-1))).toBe(false);
  });

  it('an object stream of another /Type (pypdf does not read it)', async () => {
    const members = [{ num: 41, body: '<< >>' }];
    expect(await complete(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members }] }))).toBe(true);
    expect(await complete(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members, untyped: true, extra: '/Type /XObject' }] }))).toBe(false);
  });
});

describe('names as every reader shows them, byte by byte', () => {
  const named = (text: string) => attachmentDoc({ attachments: [{ name: text, mediaType: null, content: 'x', plain: true }], noAF: true });
  const written = (str: string) => attachmentDoc({ attachments: [{ name: 'n', f: str, uf: str, key: str, mediaType: null, content: 'x', plain: true }], noAF: true });

  it.each([
    ['PDFDocEncoding codes', 'x\u0018\u001f\u0080\u009e ¬.xml', 'x˘˜•ž€¬.xml'],
    ['a first byte FE that is no byte order mark', 'þab.xml', 'þab.xml'],
    ['a first byte FF that is no byte order mark', 'ÿab.xml', 'ÿab.xml'],
    ['a first byte EF that is no byte order mark', 'ïab.xml', 'ïab.xml'],
    ['a third byte BF', 'ab¿.xml', 'ab¿.xml'],
    ['a space', 'a b.xml', 'a b.xml'],
    ['a tilde', 'a~b.xml', 'a~b.xml'],
    ['the PDFDocEncoding code 18 alone', 'x\u0018.xml', 'x˘.xml'],
    ['the PDFDocEncoding code 1F alone', 'x\u001f.xml', 'x˜.xml'],
    ['bytes BB BF after another first byte', 'x\u00bb\u00bf.xml', 'x»¿.xml'],
    ['EF, then a byte other than BB, then BF', '\u00efa\u00bf.xml', 'ïa¿.xml'],
    ['EF BB, then a byte other than BF', '\u00ef\u00bbx.xml', 'ï»x.xml'],
  ])('%s: shown as it is, complete', async (_name, text, shown) => {
    const r = await report(named(text));
    expect(r.files.files[0].name).toBe(shown);
    expect(r.files.complete).toBe(true);
  });

  it('a space in a name of UTF-16BE: complete', async () => {
    const r = await report(written(utf16Hex('ä b.xml')));
    expect(r.files.files[0].name).toBe('ä b.xml');
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['a backslash', '(a\\\\b.xml)'],
    ['a slash', '(a/b.xml)'],
    ['a backslash alone', '(\\\\)'],
    ['a slash alone', '(/)'],
    ['DEL in UTF-16BE', utf16Hex('a\u007fb.xml')],
    ['a C1 control in UTF-16BE', utf16Hex('a\u009fb.xml')],
    ['a UTF-16LE byte order mark before bytes that are no NUL', '<FFFE4142>'],
  ])('%s: not complete', async (_name, str) => {
    const r = await report(written(str));
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });
});

describe('the canonical form of everything read on the way to the files', () => {
  const sp = (n: number) => ' '.repeat(n);
  /** The invoice with `from` replaced by `to` in its text (offsets after it rebuilt). */
  const edited = (from: string, to: string, more: Partial<Parameters<typeof attachmentDoc>[0]> = {}): Uint8Array => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }], ...more })).toString('latin1');
    expect(t).toContain(from);
    return rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace(from, to));
  };
  const S = specNum(0);
  const T = streamNum(0);

  it('as producers write it, with up to 8 bytes of white space between tokens, reals and one comment: complete', async () => {
    expect((await report(edited(`/Names [(a.xml) ${S} 0 R]`, `/Names [(a.xml)${sp(8)}${S} 0 R]`))).files.complete).toBe(true);
    expect((await report(edited('/Type /Filespec', '/Type /Filespec /X [.5 -3.25 0 0.0 1234567890.123456789] %c\n'))).files.complete).toBe(true);
  });

  it.each([
    ['a reference with 16 spaces between its parts, in the name tree (pypdf reads references within 20 bytes)', `/Names [(a.xml) ${S} 0 R]`, `/Names [(a.xml) ${S}${sp(16)}0 R]`],
    ['a reference with two spaces between its parts', `/Names [(a.xml) ${S} 0 R]`, `/Names [(a.xml) ${S}  0 R]`],
    ['a reference split by line ends, in /EF', `/F ${T} 0 R`, `/F ${T}\n\n\n\n0\r\n\r\nR`],
    ['a reference whose generation has 41 digits', `/F ${T} 0 R`, `/F ${T} ${'0'.repeat(41)} R`],
    ['a reference with a line end between the object number and the generation', `/F ${T} 0 R`, `/F ${T}\n0 R`],
    ['a reference with a line end before R', `/F ${T} 0 R`, `/F ${T} 0\nR`],
    ['an integer of 20 digits, beyond what every reader holds exactly', '/Type /Filespec', '/Type /Filespec /X 99999999999999999999'],
    ['a comment of 129 bytes', '/Type /Filespec', `/Type /Filespec %${'c'.repeat(128)}\n`],
    ['a number of 48 characters in the file specification (pypdf refuses it)', '/Type /Filespec', `/Type /Filespec /X ${'0'.repeat(47)}1`],
    ['a real number of 50 characters', '/Type /Filespec', `/Type /Filespec /X 0.${'0'.repeat(47)}1`],
    ['a number with a leading zero', '/Type /Filespec', '/Type /Filespec /X 007'],
    ['a number with a plus sign', '/Type /Filespec', '/Type /Filespec /X +7'],
    ['a number ending in a point', '/Type /Filespec', '/Type /Filespec /X 7.'],
    ['a run of 9 spaces', '/Type /Filespec', `/Type${sp(9)}/Filespec`],
    ['a tab between tokens', '/Type /Filespec', '/Type\t/Filespec'],
    ['three comments in one object', '/Type /Filespec', '/Type %a\n%b\n%c\n/Filespec'],
    ['1 001 comments before one value (pypdf stops at 1 000)', '/Type /Filespec', `/Type ${'%c\n'.repeat(1001)}/Filespec`],
  ])('%s: not complete', async (_name, from, to) => {
    const r = await report(edited(from, to));
    expect(r.files.files.length).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['tokens without white space between them', '/Type /Filespec', '/Type/Filespec/X(a)/Y<41>/Z[1(a)2<41>]/W<</A 1>>'],
    ['two comments of 128 bytes', '/Type /Filespec', `/Type %${'c'.repeat(127)}\n%${'c'.repeat(127)}\n/Filespec`],
    ['a stream whose data holds a tab, digits and a leading zero', '/Type /Filespec', '/Type /Filespec'],
  ])('%s: complete', async (_name, from, to) => {
    const content = '007\t+1 1.\n';
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml', content, plain: true }] })).toString('latin1');
    expect(t).toContain(from);
    const r = await report(rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace(from, to)));
    expect(r.files.complete).toBe(true);
  });

  it('a trailer closed right after a reference: complete when the reference is in its form, not otherwise', async () => {
    const t = Buffer.from(edited('/Type /Filespec', '/Type /Filespec')).toString('latin1');
    expect(t).toContain('/Root 1 0 R >>');
    expect((await report(latin1(t.replace('/Root 1 0 R >>', '/Root 1 0 R>> ')))).files.complete).toBe(true);
    expect((await report(latin1(t.replace('/Root 1 0 R >>', '/Root 1  0 R>>')))).files.complete).toBe(false);
  });

  it('a stream /Length with a line end before its number: complete', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    expect(body).toContain('/Length ');
    expect((await report(rebuildTable(body.replaceAll('/Length ', '/Length\n')))).files.complete).toBe(true);
    expect((await report(rebuildTable(body.replaceAll('/Length ', '/Length\r\n')))).files.complete).toBe(true);
  });

  it('white space after endstream is not part of the form, which ends at stream: complete', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    expect((await report(rebuildTable(body.replaceAll('endstream', `endstream${' '.repeat(9)}`)))).files.complete).toBe(true);
  });

  it('numbers glued together: not complete', async () => {
    expect((await report(edited('/Type /Filespec', '/Type /Filespec /X [1.2.3]'))).files.complete).toBe(false);
    expect((await report(edited('/Type /Filespec', '/Type /Filespec /X [5null]'))).files.complete).toBe(false);
  });

  it.each([
    ['a number of 72 characters', `/X 0.${'0'.repeat(69)}1`],
    ['1 001 comments', '%c\n'.repeat(1001)],
    ['three comments', '%a\n%b\n%c\n'],
  ])('a trailer with %s: not complete', async (_name, extra) => {
    const t = Buffer.from(edited('/Type /Filespec', '/Type /Filespec')).toString('latin1');
    expect(t).toContain('/Root 1 0 R >>');
    expect((await report(latin1(t.replace('/Root 1 0 R >>', `/Root 1 0 R ${extra} >>`)))).files.complete).toBe(false);
  });

  it.each([
    ['1 001 comments', '%c\n'.repeat(1001)],
    ['three comments', '%a\n%b\n%c\n'],
    ['nine spaces', ' '.repeat(9)],
    ['a tab', '\t'],
  ])('%s between obj and the value of a file specification: not complete', async (_name, gap) => {
    expect((await report(edited(`\n${S} 0 obj\n`, `\n${S} 0 obj\n${gap}`))).files.complete).toBe(false);
  });

  it.each([
    ['two keys pypdf decodes alike (UTF-8 and Latin-1), in the file specification', '/Type /Filespec /A#E9 1 /A#C3#A9 2'],
    ['two keys pypdf decodes alike (GBK and UTF-8)', '/Type /Filespec /A#C4#E3 1 /A#E4#BD#A0 2'],
    ['two keys pypdf decodes alike, beside a key that holds a line feed', '/Type /Filespec /#E9#0A#E9 1 /#C3#A9 1 /#E9 2'],
    ['two keys pypdf decodes alike, beside keys that hold every ASCII byte', `/Type /Filespec ${Array.from({ length: 128 }, (_, i) => `/Z#E9#${i.toString(16).padStart(2, '0')} 1`).join(' ')} /#C3#A9 1 /#E9 2`],
  ])('%s: not complete', async (_name, to) => {
    expect((await report(edited('/Type /Filespec', to))).files.complete).toBe(false);
  });

  it('keys that hold every ASCII byte beside two keys pypdf decodes alike: the file is still listed, not complete', async () => {
    const r = await report(edited('/Type /Filespec', `/Type /Filespec ${Array.from({ length: 128 }, (_, i) => `/Z#E9#${i.toString(16).padStart(2, '0')} 1`).join(' ')} /#C3#A9 1 /#E9 2`));
    expect(r.files.files.map((f) => f.name)).toEqual(['a.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('keys in printable ASCII, written directly or by #xx, and keys above ASCII that stay apart: complete', async () => {
    expect((await report(edited('/Type /Filespec', '/Type /Filespec /A#41 1 /X /B#2Fc'))).files.complete).toBe(true);
    // Keys above ASCII that no reader reads as one: as producers write font names.
    expect((await report(edited('/Type /Filespec', '/Type /Filespec /A#E9 1 /B#E9 2'))).files.complete).toBe(true);
    expect((await report(edited('/Type /Filespec', '/Type /Filespec /A#C3#A9 1 /B 2'))).files.complete).toBe(true);
  });

  describe('strings the description reads, in their written form', () => {
    /** The invoice with every `(a.xml)` (the key, /F and /UF) written as `name`. */
    const named = (name: string): Uint8Array => {
      const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1');
      expect(t).toContain('(a.xml)');
      return rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1).replaceAll('(a.xml)', name));
    };
    const u16 = (between: string): string => `(\xfe\xff\x00a${between}\x00b\x00.\x00x\x00m\x00l)`;

    it.each([
      ['a raw CR inside a UTF-16 name (MuPDF and qpdf read LF)', u16('\r\r')],
      ['a raw CR LF inside a UTF-16 name', u16('\r\n\r\n')],
      ['a backslash and two line ends (pypdf swallows both)', u16('\\\n\n\\\n\n')],
      ['a raw LF inside a name', '(a\nb.xml)'],
      ['a backslash before a line end', '(a\\\nb.xml)'],
      ['a hex string with white space', '<61 2e 78 6d 6c>'],
      ['a hex string of an odd number of digits', '<612e786d6c6>'],
    ])('%s: not complete', async (_name, name) => {
      const r = await report(named(name));
      expect(r.files.files.length).toBe(1);
      expect(r.files.complete).toBe(false);
    });

    it('a name written plainly, with the defined escapes, or as one hex string: complete', async () => {
      for (const name of ['(a.xml)', '(a\\(1\\).xml)', '(a\\101.xml)', '<612e786d6c>', u16('')]) expect((await report(named(name))).files.complete).toBe(true);
    });
  });

  describe('the edges of the canonical form, in trailers, object stream headers and after obj', () => {
    const trailer = async (extra: string): Promise<boolean> => {
      const t = Buffer.from(edited('/Type /Filespec', '/Type /Filespec')).toString('latin1');
      expect(t).toContain('/Root 1 0 R >>');
      return (await report(latin1(t.replace('/Root 1 0 R >>', extra)))).files.complete;
    };

    it.each([
      ['every delimiter right after a number, written without white space', '/Root 1 0 R/X[1(a)2<41>3[4]5<</A 6>>7/N 8%c\n]>>'],
      ['8 spaces between two tokens', `/Root 1 0 R${' '.repeat(8)}>>`],
      ['two comments, one of 128 bytes', `/Root 1 0 R %${'c'.repeat(127)}\n%d\n>>`],
    ])('a trailer with %s: complete', async (_name, extra) => {
      expect(await trailer(extra)).toBe(true);
    });

    it.each([
      ['9 spaces between two tokens', `/Root 1 0 R${' '.repeat(9)}>>`],
      ['a comment of 129 bytes', `/Root 1 0 R %${'c'.repeat(128)}\n>>`],
      ['a number glued to a word', '/Root 1 0 R /X 1.5a >>'],
      ['a negative number with a leading zero', '/Root 1 0 R /X -07 >>'],
      ['a real with two points', '/Root 1 0 R /X .5.5 >>'],
      ['a reference with two spaces before R', '/Root 1 0  R >>'],
      ['a reference with a line end before R', '/Root 1 0\nR >>'],
      ['a reference with a line end before the generation', '/Root 1\n0 R >>'],
      ['an R without its numbers', '/Root 1 0 R /X R >>'],
      ['a brace', '/Root 1 0 R /X {} >>'],
    ])('a trailer with %s: not complete', async (_name, extra) => {
      expect(await trailer(extra)).toBe(false);
    });

    it('an object stream header ending in 8 bytes of white space, or with CR LF separators: complete; 9 bytes: not', async () => {
      const members = [{ num: 41, body: '<< /A 1 >>' }];
      const with_ = async (o: { separator?: string; headerEnd?: string }) => (await report(doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members, ...o }] }))).files.complete;
      expect(await with_({ headerEnd: `${' '.repeat(7)}\n` })).toBe(true);
      expect(await with_({ separator: '\r\n' })).toBe(true);
      expect(await with_({ headerEnd: `${' '.repeat(8)}\n` })).toBe(false);
    });

    it('8 spaces, or a comment of 128 bytes, between obj and the value: complete', async () => {
      expect((await report(edited(`\n${S} 0 obj\n`, `\n${S} 0 obj\n${' '.repeat(7)}`))).files.complete).toBe(true);
      expect((await report(edited(`\n${S} 0 obj\n`, `\n${S} 0 obj\n%${'c'.repeat(127)}\n`))).files.complete).toBe(true);
    });
  });

  it('a comment between >> and stream, or a byte more before endstream, in the embedded file: not complete', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml', plain: true }] })).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    const at = body.indexOf('/Type /EmbeddedFile');
    const dict = body.indexOf('>>\nstream', at);
    const end = body.indexOf('\nendstream', at);
    expect(dict).toBeGreaterThan(0);
    expect((await report(rebuildTable(body))).files.complete).toBe(true);
    expect((await report(rebuildTable(`${body.slice(0, dict)}>> %c\nstream${body.slice(dict + 9)}`))).files.complete).toBe(false);
    expect((await report(rebuildTable(`${body.slice(0, end)} \nendstream${body.slice(end + 10)}`))).files.complete).toBe(false);
  });

  it('a plain dictionary as the last object before the cross-reference table: complete', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1');
    const r = await report(rebuildTable(`${t.slice(0, t.lastIndexOf('\nxref\n') + 1)}90 0 obj\n<< /A 1 >>\nendobj\n`));
    expect(r.files.complete).toBe(true);
  });

  it('a tab in any object of an object stream, the last one included: not complete', async () => {
    const plain = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }], objectStream: true })).toString('latin1');
    expect((await report(latin1(plain))).files.complete).toBe(true);
    const tab = '/X [1\t2]';
    expect((await report(attachmentDoc({ attachments: [{ name: 'a.xml' }], objectStream: true, catalog: tab }))).files.complete).toBe(false);
    expect((await report(attachmentDoc({ attachments: [{ name: 'a.xml', specExtra: tab }], objectStream: true }))).files.complete).toBe(false);
  });

  it('an object header with leading zeros, of a file specification (pypdf warns at 64, fails at 70)', async () => {
    for (const zeros of [1, 64, 70]) expect((await report(edited(`\n${S} 0 obj\n`, `\n${'0'.repeat(zeros)}${S} 0 obj\n`))).files.complete).toBe(false);
  });

  it.each([
    ['a reference with 16 spaces in the page tree (pypdf cannot open the file)', '/Kids [3 0 R]', `/Kids [3${sp(16)}0 R]`],
    ['a count with 70 leading zeros in the page tree', '/Count 1', `/Count ${'0'.repeat(70)}1`],
    ['a reference with a 41-digit generation in a page', '/Parent 2 0 R', `/Parent 2 ${'0'.repeat(41)} R`],
    ['a page header with 70 leading zeros', '\n3 0 obj\n', `\n${'0'.repeat(70)}3 0 obj\n`],
    ['a page tree header with 64 leading zeros', '\n2 0 obj\n', `\n${'0'.repeat(64)}2 0 obj\n`],
  ])('%s: not complete, though the objects lead to no file', async (_name, from, to) => {
    const r = await report(edited(from, to));
    expect(r.files.files.length).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('the same in an object stream: not complete', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1');
    expect(t).toContain('/Kids [3 0 R]');
    const plain = attachmentDoc({ attachments: [{ name: 'a.xml' }], objectStream: true });
    expect((await report(plain)).files.complete).toBe(true);
    const objects = [{ num: 2, body: `<< /Type /Pages /Kids [3${sp(16)}0 R] /Count 1 >>` }];
    expect((await report(attachmentDoc({ attachments: [{ name: 'a.xml' }], objectStream: true, objects }))).files.complete).toBe(false);
  });

  it('a reference to an object found only inside a string, which no cross-reference entry lists: read, not complete', async () => {
    // The annotation subtype is followed to object 99, defined only in the string of another object.
    const r = await report(edited('/Type /Filespec', '/Type /Filespec /X ( 99 0 obj /FileAttachment endobj) /Subtype 99 0 R'));
    expect(r.files.files.length).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('a reference with 16 spaces between its parts, in an object stream', async () => {
    const plain = attachmentDoc({ attachments: [{ name: 'a.xml', ef: `<< /F $S${sp(1)}0 R >>` }], objectStream: true });
    const spread = attachmentDoc({ attachments: [{ name: 'a.xml', ef: `<< /F $S${sp(16)}0 R >>` }], objectStream: true });
    expect((await report(plain)).files.complete).toBe(true);
    expect((await report(spread)).files.complete).toBe(false);
  });

  it('a trailer /Root with 16 spaces between its parts (pypdf warns and looks for the catalog)', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1');
    const at = t.lastIndexOf('trailer');
    expect((await report(latin1(t.slice(0, at) + t.slice(at).replace('/Root 1 0 R', `/Root 1${sp(16)}0 R`)))).files.complete).toBe(false);
  });

  it('every reference form the syntax rules list as refused, in a file specification', async () => {
    for (const ref of [`${T} 0.0 R`, `${T} +0 R`, `+${T} 0 R`, `${T}.0 0 R`, `${T} 00 R`, `0${T} 0 R`]) {
      expect((await report(edited(`/F ${T} 0 R`, `/F ${ref}`))).files.complete).toBe(false);
    }
  });
});

describe('readEmbeddedFiles', () => {
  it('returns a fresh copy each call', async () => {
    const pdf = await open(invoiceDoc(FACTUR));
    const a = pdf.readEmbeddedFiles();
    a.files[0].name = 'changed';
    const b = pdf.readEmbeddedFiles();
    expect(b).not.toBe(a);
    expect(b.files[0].name).toBe('factur-x.xml');
    const m = pdf.readMetadata();
    m.eInvoice!.documentFileName = 'changed';
    expect(pdf.readMetadata().eInvoice!.documentFileName).toBe('factur-x.xml');
  });

  it('leaves the inspection as it was: counts only', async () => {
    const pdf = await open(invoiceDoc(FACTUR));
    pdf.readEmbeddedFiles();
    expect(Object.keys(pdf.inspect()).sort()).toEqual(['active', 'encrypted', 'metadata', 'pageSizes', 'pages', 'pdfa', 'structure', 'version']);
    expect(JSON.stringify(pdf.inspect())).not.toContain('factur-x');
  });
});

describe('readings other readers make: generation numbers', () => {
  const pad = (n: number, w: number): string => String(n).padStart(w, '0');
  /** The invoice with the cross-reference entry of `num` rewritten by `edit` (offsets do not move: the table comes last). */
  const withEntry = (num: number, edit: (offset: string) => string): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const entry = `${pad(t.indexOf(`\n${num} 0 obj`) + 1, 10)} 00000 n`;
    expect(t).toContain(entry);
    return latin1(t.replace(entry, edit(entry.slice(0, 10))));
  };

  it('a stream defined with generation 1, referred to with 0', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', streamGen: 1 }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('a file specification whose header gives generation 2', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace(`\n${specNum(0)} 0 obj`, `\n${specNum(0)} 2 obj`)));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference entry that gives another generation', async () => {
    const r = await report(withEntry(specNum(0), (off) => `${off} 00003 n`));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference entry whose generation is not written in five digits', async () => {
    const r = await report(withEntry(specNum(0), (off) => `${off} 0000 n`));
    expect(r.files.complete).toBe(false);
  });

  it('an object the description does not read, whose header gives another generation than its entry', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace('\n3 0 obj', '\n3 1 obj')));
    expect(r.inspection.pages).toBe(1);
    expect(r.files.complete).toBe(false);
  });

  it('a reference anywhere in the document with another generation than its object', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace('/Kids [3 0 R]', '/Kids [3 1 R]')));
    expect(r.files.complete).toBe(false);
  });

  it('the same entry written in full: complete', async () => {
    const r = await report(withEntry(specNum(0), (off) => `${off} 00000 n`));
    expect(r.files.complete).toBe(true);
  });
});

describe('readings other readers make: name-tree keys', () => {
  /** Two attachments listed by a name tree written out in full (catalog entry `tree`). */
  const tree = (names: [string, string], tree: string, objects: { num: number; body: string }[] = []): Uint8Array =>
    attachmentDoc({
      attachments: [
        { name: names[0], inNameTree: false },
        { name: names[1], inNameTree: false, content: 'MZ', mediaType: 'application/octet-stream' },
      ],
      noNames: true,
      catalog: `/Names << /EmbeddedFiles ${tree} >>`,
      objects,
    });
  const S0 = `${specNum(0)} 0 R`;
  const S1 = `${specNum(1)} 0 R`;

  it('two keys in order, in two leaves with their limits: complete', async () => {
    const r = await report(
      tree(['a.xml', 'b.bin'], '30 0 R', [
        { num: 30, body: '<< /Kids [31 0 R 32 0 R] >>' },
        { num: 31, body: `<< /Limits [{{a.xml}} {{a.xml}}] /Names [{{a.xml}} ${S0}] >>` },
        { num: 32, body: `<< /Limits [{{b.bin}} {{b.bin}}] /Names [{{b.bin}} ${S1}] >>` },
      ]),
    );
    expect(r.files.files.map((f) => [f.name, f.inNameTree])).toEqual([['a.xml', true], ['b.bin', true]]);
    expect(r.files.complete).toBe(true);
  });

  it('one key for two file specifications: readers keep one of them', async () => {
    const r = await report(tree(['a.xml', 'a.xml'], `<< /Names [{{a.xml}} ${S0} {{a.xml}} ${S1}] >>`));
    expect(r.files.files).toHaveLength(2);
    expect(r.files.complete).toBe(false);
  });

  it('two keys that decode to the same text', async () => {
    const r = await report(tree(['a.xml', 'a.xml'], `<< /Names [{{a.xml}} ${S0} ${utf16Hex('a.xml')} ${S1}] >>`));
    expect(r.files.complete).toBe(false);
  });

  it('keys out of order: a reader that searches the tree misses one', async () => {
    const r = await report(tree(['b.xml', 'a.bin'], `<< /Names [{{b.xml}} ${S0} {{a.bin}} ${S1}] >>`));
    expect(r.files.complete).toBe(false);
  });

  it('a key outside the limits of its node', async () => {
    const r = await report(
      tree(['a.xml', 'b.bin'], '30 0 R', [
        { num: 30, body: '<< /Kids [31 0 R] >>' },
        { num: 31, body: `<< /Limits [{{a.xml}} {{a.xml}}] /Names [{{a.xml}} ${S0} {{b.bin}} ${S1}] >>` },
      ]),
    );
    expect(r.files.complete).toBe(false);
  });

  it('a node below the root without limits', async () => {
    const r = await report(tree(['a.xml', 'b.bin'], '30 0 R', [
      { num: 30, body: '<< /Kids [31 0 R] >>' },
      { num: 31, body: `<< /Names [{{a.xml}} ${S0} {{b.bin}} ${S1}] >>` },
    ]));
    expect(r.files.complete).toBe(false);
  });

  it('limits that are not two strings', async () => {
    const r = await report(tree(['a.xml', 'b.bin'], '30 0 R', [
      { num: 30, body: '<< /Kids [31 0 R] >>' },
      { num: 31, body: `<< /Limits [{{a.xml}}] /Names [{{a.xml}} ${S0} {{b.bin}} ${S1}] >>` },
    ]));
    expect(r.files.complete).toBe(false);
  });
});

describe('readings other readers make: names', () => {
  /** One attachment whose /F, /UF and name-tree key are `raw` (PDF syntax). */
  const named = (raw: string): Uint8Array => attachmentDoc({ attachments: [{ name: 'x', f: raw, uf: raw, key: raw }] });

  it.each([
    ['UTF-16BE with a byte order mark', utf16Hex('a.xml')],
    ['UTF-16BE with a surrogate pair', utf16Hex('a😀.xml')],
    ['UTF-8 with a byte order mark', '<EFBBBF612E786D6C>'],
    ['PDFDocEncoding with a bullet (0x80)', '<80612E786D6C>'],
  ])('%s: complete', async (_name, raw) => {
    const r = await report(named(raw));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['UTF-16LE (a byte order mark FF FE)', '<FFFE61002E0078006D006C00>'],
    ['UTF-16BE of an odd length', '<FEFF0061002E0078006D006C00>'],
    ['UTF-16BE with an unpaired surrogate', '<FEFFD8000061>'],
    ['UTF-16BE with a language escape (U+001B)', '<FEFF001B00640065001B0061>'],
    ['UTF-8 with a byte order mark that is not UTF-8', '<EFBBBFFF61>'],
    ['PDFDocEncoding 0x7F', '<617F62>'],
    ['PDFDocEncoding 0x9F', '<619F62>'],
    ['PDFDocEncoding 0xAD', '<61AD62>'],
    ['a NUL', '(a.xml\\000.exe)'],
    ['a control character', '<61016262>'],
    ['a backslash', '(a\\\\b.xml)'],
  ])('%s: not complete', async (_name, raw) => {
    const r = await report(named(raw));
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });
});

describe('each rule of completeness, on its own', () => {
  // Each file breaks one rule only and is otherwise a complete description: the invoice, listed in the name
  // tree and in /AF, with its XMP declaration.
  const S0 = `${specNum(0)} 0 R`;
  const one = (more: Partial<Attachment> = {}, doc: Partial<Parameters<typeof attachmentDoc>[0]> = {}): Uint8Array =>
    attachmentDoc({ attachments: [{ name: 'factur-x.xml', ...more }], xmp: invoiceXmp(), ...doc });
  const edit = (bytes: Uint8Array, from: string, to: string): Uint8Array => {
    const t = Buffer.from(bytes).toString('latin1');
    expect(t).toContain(from);
    expect(to).toHaveLength(from.length);
    return latin1(t.replace(from, to));
  };
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';

  const CASES: [string, () => Uint8Array][] = [
    ['an unresolved reference elsewhere in the document', () => one({}, { catalog: '/OpenAction 99 0 R' })],
    ['a file that needed repair elsewhere (another stream with a wrong /Length)', () => one({}, { objects: [{ num: 45, dict: '/Type /XObject', stream: 'abcdefgh', length: 5 }] })],
    [
      'an older trailer that names another catalog as well',
      () => {
        const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 41, body: '<< /Type /Catalog /Pages 2 0 R >>' }] })).toString('latin1');
        return appendUpdate(latin1(t.replace('trailer\n<< /Size', 'trailer\n<< /Root 41 0 R /Size')), { objects: [{ num: 3, body: page }], trailer: '/Root 1 0 R' });
      },
    ],
    ['a name-tree kid that is not a dictionary', () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Kids [30 0 R 5] >> >>`, objects: [{ num: 30, body: `<< /Limits [{{factur-x.xml}} {{factur-x.xml}}] /Names [{{factur-x.xml}} ${S0}] >>` }] })],
    ['a name-tree node with /Kids and /Names', () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Kids [] /Names [{{factur-x.xml}} ${S0}] >> >>` })],
    ['/Kids that is not an array', () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Kids 5 >> >>` })],
    ['/Names that is not an array of pairs', () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Names [{{factur-x.xml}} ${S0} {{z}}] >> >>` })],
    ['a name-tree key that is not a string', () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Names [5 ${S0}] >> >>` })],
    ['a catalog /Names that is not a dictionary', () => one({ inNameTree: false }, { noNames: true, catalog: '/Names 5' })],
    ['an /AF item that is not a dictionary', () => one({ inAF: false }, { noAF: true, catalog: `/AF [${S0} 5]` })],
    ['an /AF that is not an array', () => one({ inAF: false }, { noAF: true, catalog: '/AF 5' })],
    ['/AF listing a file specification without /EF', () => one({ inAF: false }, { noAF: true, catalog: `/AF [${S0} 40 0 R]`, objects: [{ num: 40, body: '<< /Type /Filespec /F (x) >>' }] })],
    ['the name tree listing a file specification without /EF', () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Names [{{factur-x.xml}} ${S0} {{zz}} 40 0 R] >> >>`, objects: [{ num: 40, body: '<< /Type /Filespec /F (zz) >>' }] })],
    ['a file specification /Type other than /Filespec', () => edit(one(), '/Type /Filespec', '/Type /Filespex')],
    ['an /F that is not a string', () => one({ f: '5' })],
    ['no name at all', () => one({ f: null, uf: null, inNameTree: false })],
    ['a name readers decode differently', () => one({ f: '(a\\\\b.xml)', uf: '(a\\\\b.xml)', inNameTree: false })],
    ['a name-tree key readers decode differently (same text)', () => one({ key: `<FEFF${Buffer.from('factur-x.xml', 'utf16le').swap16().toString('hex')}00>` })],
    ['an /AFRelationship that is not a name', () => one({ relationship: null, specExtra: '/AFRelationship (Data)' })],
    ['a key repeated with the same value', () => one({ specExtra: '/AFRelationship /Data' })],
    [
      'an /EF that is not a dictionary (another file counted)',
      () => attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], objects: [{ num: 40, body: '<< /Type /Filespec /F (n) /UF (n) /EF null >>' }] }),
    ],
    ['an /EF with a key other than /F and /UF', () => one({ ef: '<< /F $S 0 R /UF $S 0 R /DOS $S 0 R >>' })],
    ['a stream with /DecodeParms and /DP (both null)', () => one({ streamExtra: '/DecodeParms null /DP null' })],
    ['a stream /Type other than /EmbeddedFile', () => edit(one(), '/Type /EmbeddedFile /Subtype', '/Type /EmbeddedFilX /Subtype')],
    ['a stream /Subtype that is not a name', () => one({ mediaType: null, streamExtra: '/Subtype (text/xml)' })],
    [
      'an indirect /Length that is not the length of the data',
      () => {
        const t = Buffer.from(one({ lengthRef: 41 })).toString('latin1');
        const m = /41 0 obj\n(\d+)\n/.exec(t)!;
        return edit(latin1(t), m[0], `41 0 obj\n${String(Number(m[1]) - 7).padStart(m[1].length, '0')}\n`);
      },
    ],
    ['an object nothing refers to whose header gives another generation than its entry', () => edit(one({}, { objects: [{ num: 45, body: '<< >>' }] }), '\n45 0 obj', '\n45 1 obj')],
    ['an object read with an earlier definition (an update rewrites /AF as it was)', () => appendUpdate(one(), { objects: [{ num: 11, body: `[${S0}]` }] })],
    ['a /UF of more than 4 096 bytes next to a short /F', () => one({ uf: `(${'u'.repeat(4097)})` })],
    ['a name of exactly 4 096 bytes as written, a hex string with a character that is not a hex digit', () => one({ f: `<${'41'.repeat(2047)}4G>`, uf: `<${'41'.repeat(2047)}4G>`, key: `<${'41'.repeat(2047)}4G>` })],
    [
      '/Limits whose low end is not a string',
      () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Kids [40 0 R] >> >>`, objects: [{ num: 40, body: `<< /Limits [1 {{factur-x.xml}}] /Names [{{factur-x.xml}} ${S0}] >>` }] }),
    ],
    ['a /Params date that is not a string', () => one({ streamExtra: '/Params << /ModDate 5 >>' })],
    [
      '/Limits of three strings',
      () => one({ inNameTree: false }, { noNames: true, catalog: `/Names << /EmbeddedFiles << /Kids [40 0 R] >> >>`, objects: [{ num: 40, body: `<< /Limits [{{factur-x.xml}} {{factur-x.xml}} {{z}}] /Names [{{factur-x.xml}} ${S0}] >>` }] }),
    ],
    ['an object header with two spaces before obj', () => edit(one({}, { objects: [{ num: 45, body: '<< >>' }] }), '45 0 obj\n<< >>', '45 0  obj<< >>')],
    ['an object header with two spaces between its numbers', () => edit(one({}, { objects: [{ num: 45, body: '<< >>' }] }), '45 0 obj\n<< >>', '45  0 obj<< >>')],
    ['an object header with a tab before obj', () => edit(one({}, { objects: [{ num: 45, body: '<< >>' }] }), '45 0 obj\n<< >>', '45 0\tobj\n<< >>')],
    ['an object header with a tab between its numbers', () => edit(one({}, { objects: [{ num: 45, body: '<< >>' }] }), '45 0 obj\n<< >>', '45\t0 obj\n<< >>')],
    [
      'a /Length by reference to an object with more than 64 bytes before endobj',
      () =>
        doc({
          catalog: '/Names << /EmbeddedFiles << /Names [(a.txt) 4 0 R] >> >>',
          objects: [
            { num: 4, body: '<< /Type /Filespec /F (a.txt) /UF (a.txt) /EF << /F 5 0 R >> >>' },
            { num: 5, dict: '/Type /EmbeddedFile', stream: 'abc', length: '6 0 R' },
            { num: 6, body: `${' '.repeat(70)}3` },
          ],
        }),
    ],
  ];

  it.each(CASES)('%s', async (_name, make) => {
    const r = await report(make());
    expect(r.files.files.length).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('after a file that cannot be decoded, no further file is decoded', async () => {
    const r = await report(
      attachmentDoc({
        attachments: [
          { name: 'a.xml', raw: latin1('not compressed data') },
          { name: 'b.xml' },
        ],
      }),
    );
    expect(r.files.files.map((f) => f.size)).toEqual([null, null]);
  });
});

describe('readings other readers make: structure that strict readers refuse', () => {
  const edit = (bytes: Uint8Array, from: string, to: string): Uint8Array => {
    const t = Buffer.from(bytes).toString('latin1');
    expect(t).toContain(from);
    expect(to).toHaveLength(from.length);
    return latin1(t.replace(from, to));
  };

  it('a cross-reference stream whose data is said to be in another file (/F)', async () => {
    const r = await report(edit(invoiceDoc(FACTUR, { xref: 'stream' }), '/Type /XRef', '/F () /XRef'));
    expect(r.files.complete).toBe(false);
  });

  it('an object stream holding a file specification, said to be in another file', async () => {
    const r = await report(edit(invoiceDoc(FACTUR, { objectStream: true }), '/Type /ObjStm', '/F (abcdefgh)'));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream without a /Length, below an update (pdf.js then lists no attachment)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objectStream: true })).toString('latin1');
    const at = t.lastIndexOf('/Length ');
    const base = latin1(`${t.slice(0, at)}/LengthB${t.slice(at + 8)}`);
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    const r = await report(appendUpdate(base, { objects: [{ num: 3, body: page }] }));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream with more data than its /Size declares', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { xref: 'stream' })).toString('latin1');
    const size = /\/Type \/XRef \/Size (\d+)/.exec(t)!;
    const r = await report(edit(latin1(t), size[0], `/Type /XRef /Size ${Number(size[1]) - 1}`));
    expect(r.files.complete).toBe(false);
  });

  it('a catalog whose /Pages is not a page tree node', async () => {
    const r = await report(edit(invoiceDoc(FACTUR), '/Pages 2 0 R', '/Pages 3 0 R'));
    expect(r.inspection.pages).toBe(1);
    expect(r.files.complete).toBe(false);
  });
});

describe('readings other readers make: decode parameters', () => {
  // pdf.js and qpdf apply decode parameters differently (partial rows, parameters that do not have the shape of
  // /Filter, indirect or non-integer values, /DP): an embedded file needs none, so any makes it not complete.
  const xml = Buffer.from(INVOICE_XML);
  const pngRows = (cols: number): Uint8Array => {
    const out: number[] = [];
    for (let i = 0; i < xml.length; i += cols) out.push(0, ...xml.subarray(i, i + cols));
    return flate(new Uint8Array(out));
  };
  const one = (streamExtra: string, raw: Uint8Array, objects: { num: number; body: string }[] = []): Uint8Array =>
    attachmentDoc({ attachments: [{ name: 'factur-x.xml', raw, streamExtra }], xmp: invoiceXmp(), objects });
  const plainFlate = flate(xml);

  it.each([
    ['no parameters', '/Filter /FlateDecode', plainFlate],
    ['/DecodeParms null', '/Filter /FlateDecode /DecodeParms null', plainFlate],
    ['an array filter with null parameters', '/Filter [/FlateDecode] /DecodeParms [null]', plainFlate],
  ])('%s: complete', async (_name, extra, raw) => {
    const r = await report(one(extra, raw));
    expect(r.files.files[0].size).toBe(XML_SIZE);
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['a PNG predictor over whole rows', `/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${xml.length} >>`, pngRows(xml.length)],
    ['a PNG predictor over a partial last row', '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >>', pngRows(7)],
    ['a TIFF predictor', '/Filter /FlateDecode /DecodeParms << /Predictor 2 /Columns 1 >>', plainFlate],
    ['a predictor of 1 (none)', '/Filter /FlateDecode /DecodeParms << /Predictor 1 >>', plainFlate],
    ['an empty parameter dictionary', '/Filter /FlateDecode /DecodeParms << >>', plainFlate],
    ['a parameter dictionary for an array filter', `/Filter [/FlateDecode] /DecodeParms << /Predictor 12 /Columns ${xml.length} >>`, pngRows(xml.length)],
    ['a parameter array for a name filter', `/Filter /FlateDecode /DecodeParms [<< /Predictor 12 /Columns ${xml.length} >>]`, pngRows(xml.length)],
    ['parameters by reference', '/Filter /FlateDecode /DecodeParms 40 0 R', pngRows(xml.length), [{ num: 40, body: `<< /Predictor 12 /Columns ${xml.length} >>` }]],
    ['a predictor by reference', `/Filter /FlateDecode /DecodeParms << /Predictor 40 0 R /Columns ${xml.length} >>`, pngRows(xml.length), [{ num: 40, body: '12' }]],
    ['a predictor that is not an integer', `/Filter /FlateDecode /DecodeParms << /Predictor 12.0 /Columns ${xml.length} >>`, pngRows(xml.length)],
    ['a negative predictor', '/Filter /FlateDecode /DecodeParms << /Predictor -12 /Columns 4 >>', plainFlate],
    ['/DP instead of /DecodeParms', `/Filter /FlateDecode /DP << /Predictor 12 /Columns ${xml.length} >>`, pngRows(xml.length)],
    ['a filter by reference', '/Filter 40 0 R', plainFlate, [{ num: 40, body: '/FlateDecode' }]],
    ['a filter array by reference', '/Filter 40 0 R', plainFlate, [{ num: 40, body: '[/FlateDecode]' }]],
    ['a filter name by reference in an array', '/Filter [40 0 R]', plainFlate, [{ num: 40, body: '/FlateDecode' }]],
  ] as [string, string, Uint8Array, { num: number; body: string }[]?][])('%s: not complete', async (_name, extra, raw, objects) => {
    const r = await report(one(extra, raw, objects ?? []));
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });
});

describe('readings that differ by the end of line before endstream', () => {
  // Data ending in nothing, LF, CR or CR LF, then the end of line the builder writes before endstream, with a
  // direct and an indirect /Length: pdf.js and qpdf extract the data itself in each case.
  it.each(
    ['', '\n', '\r', '\r\n'].flatMap((ending) => [
      [JSON.stringify(ending), 'direct', ending] as const,
      [JSON.stringify(ending), 'by reference', ending] as const,
    ]),
  )('unfiltered data ending in %s, /Length %s: complete', async (_name, how, ending) => {
    const content = `a,b${ending}`;
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.csv', content, plain: true, mediaType: 'text/csv', ...(how === 'direct' ? {} : { lengthRef: 41 }) }] }));
    expect(r.files.files[0].size).toBe(content.length);
    expect(r.files.complete).toBe(true);
  });

  it('unfiltered data that ends in CR LF, with a /Length by reference: complete', async () => {
    const content = `${INVOICE_XML.trimEnd()}\r\n`;
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', content, plain: true, lengthRef: 41 }], xmp: invoiceXmp() }));
    expect(r.files.files[0].size).toBe(Buffer.byteLength(content));
    expect(r.files.complete).toBe(true);
  });

  it('compressed data with a /Length by reference: complete', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', lengthRef: 41 }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(true);
  });
});

describe('/AF listing one file specification twice', () => {
  it('is harmless: complete (official ZUGFeRD samples do it)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', inAF: false }], xmp: invoiceXmp(), noAF: true, catalog: `/AF [${specNum(0)} 0 R ${specNum(0)} 0 R]` }));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(true);
  });
});

describe('each rule of completeness, on its own (trailers, names, XMP)', () => {
  it('a trailer /Root with another generation than the catalog (a file without attachments)', async () => {
    const r = await report(doc({ trailer: '/Root 1 1 R' }));
    expect(r.files.files).toEqual([]);
    expect(r.files.complete).toBe(false);
  });

  it('a name with a UTF-16LE byte order mark and no NUL after it', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'x', f: '<FFFE2D4E8765>', uf: '<FFFE2D4E8765>', inNameTree: false }] }));
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });

  it('an XMP packet with two rdf:RDF elements gives its declaration', async () => {
    const extra = '</rdf:RDF><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">';
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp({ extra }) }));
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  describe('a declaration written in a second rdf:RDF', () => {
    const RDF = 'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"';
    const head = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n`;
    const tail = `</x:xmpmeta>\n<?xpacket end="w"?>`;
    const general =
      `<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      `<pdfaid:part>3</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance><pdf:Producer>Example Writer</pdf:Producer>` +
      `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Invoice</rdf:li></rdf:Alt></dc:title></rdf:Description>`;
    const fx = (names: string[]): string => {
      const all: Record<string, string> = { DocumentType: 'INVOICE', DocumentFileName: 'factur-x.xml', Version: '1.0', ConformanceLevel: 'EN 16931' };
      return names.map((n) => `<fx:${n}>${all[n]}</fx:${n}>`).join('');
    };
    const description = (names: string[]): string => `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}">${fx(names)}</rdf:Description>`;
    const extension =
      `<rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">` +
      `<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource"><pdfaSchema:schema>Invoice extension schema</pdfaSchema:schema>` +
      `<pdfaSchema:namespaceURI>${FACTUR_X}</pdfaSchema:namespaceURI><pdfaSchema:prefix>fx</pdfaSchema:prefix><pdfaSchema:property><rdf:Seq>` +
      `<rdf:li rdf:parseType="Resource"><pdfaProperty:name>DocumentFileName</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>name</pdfaProperty:description></rdf:li>` +
      `</rdf:Seq></pdfaSchema:property></rdf:li></rdf:Bag></pdfaExtension:schemas></rdf:Description>`;
    const two = (first: string, second: string): string => `${head}<rdf:RDF ${RDF}>${first}</rdf:RDF>\n<rdf:RDF ${RDF}>${second}</rdf:RDF>\n${tail}`;
    const one = (...parts: string[]): string => `${head}<rdf:RDF ${RDF}>${parts.join('')}</rdf:RDF>\n${tail}`;
    const all = ['DocumentType', 'DocumentFileName', 'Version', 'ConformanceLevel'];
    const read = (xmp: string) => report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp }));

    it('is read, as the same descriptions in one rdf:RDF are', async () => {
      const merged = await read(one(general, description(all), extension));
      expect(merged.eInvoice).toEqual(claim(FACTUR));
      const split = await read(two(general, description(all) + extension));
      expect(split.eInvoice).toEqual(claim(FACTUR));
      expect(split.inspection.pdfa).toEqual({ part: 3, conformance: 'B' });
    });

    it('is put together from a declaration split across the two, as in one rdf:RDF', async () => {
      const merged = await read(one(general, description(['DocumentType', 'ConformanceLevel']), description(['DocumentFileName', 'Version'])));
      expect(merged.eInvoice).toEqual(claim(FACTUR));
      const split = await read(two(general + description(['DocumentType', 'ConformanceLevel']), description(['DocumentFileName', 'Version'])));
      expect(split.eInvoice).toEqual(claim(FACTUR));
    });

    it('is not read when a comment stands inside either rdf:RDF', async () => {
      expect((await read(two(general, `<!-- invoice -->${description(all)}`))).eInvoice).toBeNull();
    });
  });
});

describe('readings other readers make: syntax qpdf reads otherwise', () => {
  const edit = (bytes: Uint8Array, from: string, to: string): Uint8Array => {
    const t = Buffer.from(bytes).toString('latin1');
    expect(t).toContain(from);
    return latin1(t.replace(from, to));
  };

  it('a key that is not a name in a dictionary read (qpdf inserts a key of its own)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ef: '<< oF $S 0 R /UF $S 0 R >>' }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['R glued to the generation', '<< /F $S 0R /UF $S 0R >>'],
    ['a generation written as a real number', '<< /F $S 0.0 R /UF $S 0.0 R >>'],
    ['an object number written as a real number', '<< /F $S.0 0 R /UF $S.0 0 R >>'],
  ])('a reference with %s (qpdf does not read it as a reference)', async (_name, ef) => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ef }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('a trailer with an array where a key should be', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const trailer = /trailer\n<< (\/Size \d+) (\/Root 1 0 R) +>>/.exec(t)!;
    const r = await report(latin1(t.replace(trailer[0], `trailer\n<< ${trailer[1]} [ ${trailer[2]} ] >>`)));
    expect(r.files.complete).toBe(false);
  });

  it('an object header with a vertical tab between its numbers (pdf.js refuses the object)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    expect(t).toContain('\n10 0 obj');
    const r = await report(latin1(t.replace('\n10 0 obj', '\n10\u000b0 obj')));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference entry ending in three bytes (two spaces and LF)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.indexOf(' n \n', t.lastIndexOf('\nxref\n'));
    const r = await report(latin1(`${t.slice(0, at)} n  \n${t.slice(at + 4)}`));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference entry with two spaces between its fields', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.indexOf(' 00000 n', t.lastIndexOf('\nxref\n'));
    const r = await report(latin1(`${t.slice(0, at)}  00000 n${t.slice(at + 8)}`));
    expect(r.files.complete).toBe(false);
  });

  it('two cross-reference entries on one line (qpdf rebuilds the table)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.indexOf(' n \n', t.lastIndexOf('\nxref\n'));
    const r = await report(latin1(`${t.slice(0, at)} n  ${t.slice(at + 4)}`));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream whose dictionary has syntax qpdf reads otherwise (a bare word after a number)', async () => {
    const t = Buffer.from(doc({ xref: 'stream', predictor: true })).toString('latin1');
    expect(t).toContain('/Columns 7 >>');
    expect((await report(latin1(t))).files.complete).toBe(true);
    const r = await report(latin1(t.replace('/Columns 7 >>', '/Columns 7M>>')));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream whose /Type is not the name /XRef (qpdf rebuilds the file)', async () => {
    const r = await report(edit(invoiceDoc(FACTUR, { xref: 'stream' }), '/Type /XRef', '/Type IXRef'));
    expect(r.files.complete).toBe(false);
  });
});

describe('the plain-file profile', () => {
  // complete can only be true for a file that is not encrypted, starts with %PDF- at byte 0, and stores each
  // embedded file uncompressed or with a whole /FlateDecode stream (no other filter, no parameters).
  const xml = Buffer.from(INVOICE_XML);
  const one = (more: Partial<Attachment> = {}, doc: Partial<Parameters<typeof attachmentDoc>[0]> = {}): Uint8Array =>
    attachmentDoc({ attachments: [{ name: 'factur-x.xml', ...more }], xmp: invoiceXmp(), ...doc });

  it('an encrypted file is never complete; its files are still listed, decrypted', async () => {
    const r = await report(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } }));
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: false });
  });

  it('a trailer /Encrypt that is null', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace('/Root 1 0 R ', '/Root 1 0 R /Encrypt null')));
    expect(r.inspection.encrypted).toBeNull();
    expect(r.files.complete).toBe(false);
  });

  it('bytes before %PDF-, with offsets counted from the start of the file', async () => {
    const r = await report(one({}, { prefix: 'From: someone\n' }));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['ASCIIHex', '/Filter /ASCIIHexDecode', latin1(`${xml.toString('hex')}>`)],
    ['ASCII85', '/Filter /ASCII85Decode', latin1(`${a85(xml)}~>`)],
    ['RunLength', '/Filter /RunLengthDecode', runLength(xml)],
    ['the abbreviation /Fl (meant for inline images)', '/Filter /Fl', flate(xml)],
    ['Flate twice', '/Filter [/FlateDecode /FlateDecode]', flate(flate(xml))],
    ['ASCIIHex, then Flate', '/Filter [/ASCIIHexDecode /FlateDecode]', latin1(`${Buffer.from(flate(xml)).toString('hex')}>`)],
  ])('an embedded file stored with %s', async (_name, streamExtra, raw) => {
    const r = await report(one({ raw, streamExtra }));
    expect(r.files.files[0].size).toBe(XML_SIZE);
    expect(r.files.complete).toBe(false);
  });

  it('an embedded file stored with /FlateDecode in a one-element array: complete', async () => {
    const r = await report(one({ raw: flate(xml), streamExtra: '/Filter [/FlateDecode]' }));
    expect(r.files.complete).toBe(true);
  });

  // Flate data as pdf.js and qpdf extract it: the same bytes for a whole zlib stream, also with bytes after it
  // or a second stream after it; otherwise the readers differ (or one fails), so the report is not complete.
  const z = Buffer.from(flate(xml));
  it.each([
    ['a whole stream', z],
    ['bytes after the zlib stream', Buffer.concat([z, Buffer.from('garbage\n')])],
    ['a second zlib stream after the first', Buffer.concat([z, Buffer.from(flate('<x/>'))])],
    ['stored (uncompressed) blocks', Buffer.from(deflateSync(xml, { level: 0 }))],
  ])('Flate with %s: complete', async (_name, raw) => {
    const r = await report(one({ raw: new Uint8Array(raw) }));
    expect(r.files.files[0].size).toBe(XML_SIZE);
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['data that ends early (no final block)', z.subarray(0, z.length - 10)],
    ['data that ends before any output', z.subarray(0, 4)],
    ['a wrong Adler-32 checksum', Buffer.concat([z.subarray(0, -1), Buffer.from([z[z.length - 1] ^ 1])])],
    ['a preset dictionary', Buffer.from(deflateSync(xml, { dictionary: Buffer.from('<rsm:') }))],
    ['raw deflate without a zlib header', Buffer.from(deflateRawSync(xml))],
    ['a header that is not zlib', Buffer.concat([Buffer.from([0x78, 0x00]), z.subarray(2)])],
    ['no data at all', Buffer.alloc(0)],
  ])('Flate with %s: not complete', async (_name, raw) => {
    const r = await report(one({ raw: new Uint8Array(raw) }));
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });
});

/** ASCII85 of `b` (without the end marker). */
function a85(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i += 4) {
    const n = Math.min(4, b.length - i);
    let v = 0;
    for (let k = 0; k < 4; k += 1) v = v * 256 + (k < n ? b[i + k] : 0);
    const digits: string[] = [];
    for (let k = 0; k < 5; k += 1) {
      digits.unshift(String.fromCharCode(33 + (v % 85)));
      v = Math.floor(v / 85);
    }
    out += digits.join('').slice(0, n + 1);
  }
  return out;
}

/** RunLength of `b`: literal runs of up to 128 bytes, then the end marker. */
function runLength(b: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < b.length; i += 128) {
    const run = b.subarray(i, i + 128);
    out.push(run.length - 1, ...run);
  }
  out.push(128);
  return new Uint8Array(out);
}

describe('files qpdf reads otherwise at their end', () => {
  it('data after the last %%EOF (readers that look for startxref from the end find another, or none)', async () => {
    const r = await report(new Uint8Array(Buffer.concat([Buffer.from(invoiceDoc(FACTUR)), Buffer.from(`\n${'x'.repeat(900)}\n`)])));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('more than 1 KB after the last startxref (qpdf no longer finds it, and rebuilds the file)', async () => {
    const r = await report(new Uint8Array(Buffer.concat([Buffer.from(invoiceDoc(FACTUR)), Buffer.from(`\n${'x'.repeat(2000)}\n`)])));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('a trailer /Size not greater than an object number read (qpdf ignores the object)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = /\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))!;
    const r = await report(latin1(t.replace(size[0], `/Size ${String(specNum(0)).padStart(size[1].length, '0')}`)));
    expect(r.files.complete).toBe(false);
  });
});

describe('numbers qpdf reads otherwise', () => {
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';

  it('a stream /Length written as a real number (qpdf ignores it and looks for endstream)', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.csv', content: 'ends with cr\r', plain: true, mediaType: 'text/csv' }] })).toString('latin1');
    const dict = /\/Type \/EmbeddedFile \/Subtype \/text#2Fcsv \/Params << \/Size 13 >> \/Length 13 >>/.exec(t)!;
    // Two bytes longer in /Length, two spaces fewer in the same dictionary, so that no offset moves.
    const r = await report(latin1(t.replace(dict[0], '/Type /EmbeddedFile/Subtype /text#2Fcsv/Params << /Size 13 >> /Length 13.0 >>')));
    expect(r.files.files[0].size).toBe(13);
    expect(r.files.complete).toBe(false);
  });

  it('an indirect stream /Length whose object holds a real number', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'a.csv', content: 'ends with cr\r', plain: true, mediaType: 'text/csv', lengthRef: 41 }] })).toString('latin1');
    expect(t).toContain('41 0 obj\n13\nendobj');
    const r = await report(latin1(t.replace('41 0 obj\n13\nendobj', '41 0 obj\n13.\nendobj')));
    expect(r.files.complete).toBe(false);
  });

  it('an update whose trailer /Size is below the number of an object read (qpdf takes the newest /Size)', async () => {
    const t = Buffer.from(appendUpdate(invoiceDoc(FACTUR), { objects: [{ num: 3, body: page }] })).toString('latin1');
    const last = t.lastIndexOf('trailer');
    const size = /\/Size (\d\d)/.exec(t.slice(last))!;
    const r = await report(latin1(t.slice(0, last) + t.slice(last).replace(size[0], '/Size 10')));
    expect(r.files.complete).toBe(false);
  });
});

/** `bytes` with `from` replaced by `to`, which must be as long (no offset moves). */
function swap(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const t = Buffer.from(bytes).toString('latin1');
  expect(t).toContain(from);
  expect(to.length).toBe(from.length);
  return latin1(t.replace(from, to));
}

/** `bytes` with its last `%%EOF` and what follows replaced by `ending`. */
const ending = (bytes: Uint8Array, end: string): Uint8Array => {
  const t = Buffer.from(bytes).toString('latin1');
  return latin1(t.slice(0, t.lastIndexOf('%%EOF')) + end);
};

describe('the end of the file: startxref, its number, %%EOF, at most one end of line', () => {
  it.each([
    ['LF', '%%EOF\n'],
    ['CR LF', '%%EOF\r\n'],
    ['CR', '%%EOF\r'],
    ['nothing', '%%EOF'],
  ])('the end marker followed by %s: complete', async (_name, end) => {
    const r = await report(ending(invoiceDoc(FACTUR), end));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['a comment holding another startxref', '%%EOF\n% startxref 99999\n'],
    ['a comment', '%%EOF\n% end\n'],
    ['two ends of line', '%%EOF\n\n'],
    ['a space', '%%EOF \n'],
    ['a NUL byte', '%%EOF\n\u0000'],
  ])('the end marker followed by %s', async (_name, end) => {
    const r = await report(ending(invoiceDoc(FACTUR), end));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('no %%EOF', async () => {
    const r = await report(ending(invoiceDoc(FACTUR), ''));
    expect(r.files.complete).toBe(false);
  });

  it('a startxref in a comment after the one the file is read from (qpdf takes the last one it finds)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.lastIndexOf('startxref');
    const r = await report(latin1(`${t.slice(0, at)}startxref\n${/startxref\n(\d+)/.exec(t.slice(at))![1]}\n%startxref\n9\n%%EOF\n`));
    expect(r.files.complete).toBe(false);
  });
});

describe('the e-invoice declaration is read only from the subset of XML the check reads', () => {
  const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
  const desc = `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType></rdf:Description>`;
  const packet = (body = desc, rdfAttrs = '', before = '', after = ''): string => `<x:xmpmeta xmlns:x="adobe:ns:meta/">${before}<rdf:RDF xmlns:rdf="${RDF_NS}"${rdfAttrs}>${body}</rdf:RDF>${after}</x:xmpmeta>`;
  const read = async (xmp: string | Uint8Array) => (await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp }))).eInvoice;
  const bytes = (...parts: (number[] | string)[]) => new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p)))));
  const u16 = (t: string) => { const le = Buffer.from(t, 'utf16le'); for (let i = 0; i < le.length; i += 2) [le[i], le[i + 1]] = [le[i + 1], le[i]]; return bytes([0xfe, 0xff], [...le]); };

  it.each([
    ['one byte order mark', bytes([0xef, 0xbb, 0xbf], packet())],
    ['an encoding declared UTF-8 in capitals', `<?xml version="1.0" encoding="UTF-8"?>${packet()}`],
    ['a comment and a processing instruction outside rdf:RDF', `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>${packet(desc, '', '<!--c-->', '<?pi x?>')}<?xpacket end="w"?>`],
    ['an xml:lang of 64 characters on a description, and x-default on a property', packet(`<rdf:Description rdf:about="" xml:lang="${'abcdefgh-'.repeat(7)}a" xmlns:fx="${FACTUR_X}"><fx:DocumentType xml:lang="x-default">INVOICE</fx:DocumentType></rdf:Description>`)],
    ['a tab written as a reference in a property attribute', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" fx:DocumentType="INVOICE" fx:Version="1&#9;0"/>`)],
    ['xml:lang x-default and de-CH inside rdf:RDF', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Note xml:lang="x-default">x</fx:Note><fx:Note2 xml:lang="de-CH">y</fx:Note2></rdf:Description>`)],
    ['an rdf:resource in printable ASCII, and property attributes on an empty property', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" xmlns:dc="http://purl.org/dc/elements/1.1/"><fx:DocumentType>INVOICE</fx:DocumentType><dc:other rdf:resource="urn:u"/><dc:more dc:a="1"/></rdf:Description>`)],
    ['a property value of 4 096 characters', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Version>${'1'.repeat(4096)}</fx:Version></rdf:Description>`)],
    ['text values outside ASCII', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:DocumentFileName>facturé.xml</fx:DocumentFileName></rdf:Description>`)],
  ])('%s: read', async (_name, xmp) => {
    expect((await read(xmp))?.documentType).toBe('INVOICE');
  });

  it.each([
    ['two byte order marks', bytes([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], packet())],
    ['UTF-16 with a byte order mark', u16(packet())],
    ['UTF-16 declared as UTF-8', u16(`<?xml version="1.0" encoding="UTF-8"?>${packet()}`)],
    ['an encoding other than UTF-8 declared', `<?xml version="1.0" encoding="ISO-8859-1"?>${packet()}`],
    ['a name with a character of the fifth edition only', packet(`${desc}<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:a\u0d7a>v</fx:a\u0d7a></rdf:Description>`)],
    ['a name part that starts with U+00B7', packet(`${desc}<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:\u00b7a>v</fx:\u00b7a></rdf:Description>`)],
    ['a name part that starts with a digit', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:1a>v</fx:1a></rdf:Description>`)],
    ['a comment between descriptions in rdf:RDF', packet(`${desc}<!--c-->`)],
    ['a processing instruction in rdf:RDF', packet(`<?pi x?>${desc}`)],
    ['a comment in the value of another property', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Note>a<!--c-->b</fx:Note></rdf:Description>`)],
    ['text between two comments in a node element', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><!--a-->junk<!--b--><fx:DocumentType>INVOICE</fx:DocumentType></rdf:Description>`)],
    ['text after an empty property in a node element', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:Other rdf:resource="urn:u"/>junk<fx:DocumentType>INVOICE</fx:DocumentType></rdf:Description>`)],
    ['a no-break space in a node element', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}">\u00a0<fx:DocumentType>INVOICE</fx:DocumentType></rdf:Description>`)],
    ['an unbound prefix outside rdf:RDF', packet(desc, '', '<un:a/>')],
    ['two attributes with one expanded name outside rdf:RDF', packet(desc, '', '<x:a xmlns:p="urn:p" xmlns:q="urn:p" p:b="1" q:b="2"/>')],
    ['a property value of 4 097 characters', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>${'x'.repeat(4097)}</fx:DocumentType></rdf:Description>`)],
    ['an xml:lang of 64 characters on rdf:RDF, which takes no attribute', packet(desc, ` xml:lang="${'abcdefgh-'.repeat(7)}a"`)],
    ['xml:lang x-default on x:xmpmeta', packet().replace('<x:xmpmeta ', '<x:xmpmeta xml:lang="x-default" ')],
    ['an xml:lang that is not a language tag on x:xmpmeta', packet(desc, '', '', '').replace('<x:xmpmeta ', '<x:xmpmeta xml:lang="a_b" ')],
    ['an xml:lang starting with a digit', packet(desc, ' xml:lang="1a"')],
    ['an xml:lang of 65 characters', packet(desc, ` xml:lang="${'abcdefgh-'.repeat(7)}ab"`)],
    ['an empty xml:lang inside rdf:RDF', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Note xml:lang="">x</fx:Note></rdf:Description>`)],
    ['an xml:lang that is not a language tag', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Note xml:lang="a_b">x</fx:Note></rdf:Description>`)],
    ['an xml:lang with a subtag of 9 letters', packet(desc, ' xml:lang="abcdefghi"')],
    ['an rdf:about with a space on another node', packet(`${desc}<rdf:Description rdf:about="urn:a&#x20;b"/>`)],
    ['an rdf:resource with a vertical bar', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Other rdf:resource="urn:a|b"/></rdf:Description>`)],
    ['an rdf:datatype with a space', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Note rdf:datatype="a b">x</fx:Note></rdf:Description>`)],
    ['a node element without a namespace', packet(`${desc}<Description xmlns="" rdf:about=""/>`)],
    ['an unqualified attribute on rdf:RDF', packet(desc, ' foo="1"')],
    ['property attributes on a property with text', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Other fx:a="1">t</fx:Other></rdf:Description>`)],
    ['property attributes on a property with a node', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Other fx:a="1"><rdf:Description/></fx:Other></rdf:Description>`)],
    ['property attributes with parseType Resource', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Other fx:a="1" rdf:parseType="Resource"/></rdf:Description>`)],
    ['parseType Resource with a datatype', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:R rdf:parseType="Resource" rdf:datatype="urn:d"><fx:x>a</fx:x></fx:R></rdf:Description>`)],
    ['property attributes with a datatype', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:Other fx:a="1" rdf:datatype="urn:t"/></rdf:Description>`)],
    ['the namespace written only with a character reference', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X.replace('#', '&#35;')}"><fx:DocumentType>INVOICE</fx:DocumentType></rdf:Description>`)],
    ['a language tag written with a reference', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType xml:lang="&#101;n">INVOICE</fx:DocumentType></rdf:Description>`)],
  ])('%s: no declaration', async (_name, xmp) => {
    expect(await read(xmp)).toBeNull();
  });

  it.each([
    ['a raw CR LF in a property value', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE\r\nX</fx:DocumentType></rdf:Description>`)],
    ['a raw tab in a property value written as an attribute', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" fx:DocumentType="IN\tVOICE"/>`)],
    ['a raw carriage return in a property value written as an attribute', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" fx:DocumentType="IN\rVOICE"/>`)],
    ['a raw line feed in a property value written as an attribute', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" fx:DocumentType="IN\nVOICE"/>`)],
  ])('%s: no declaration (not every RDF/XML parser normalises it)', async (_name, xmp) => {
    expect(await read(xmp)).toBeNull();
  });

  it.each([
    ['a raw line feed in a property value', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE\nX</fx:DocumentType></rdf:Description>`), 'INVOICE\nX'],
    ['a tab and a carriage return written as references in an attribute', packet(`<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" fx:DocumentType="IN&#9;VO&#13;ICE"/>`), 'IN\tVO\rICE'],
  ])('%s: read as an XML parser reports it', async (_name, xmp, value) => {
    expect((await read(xmp))?.documentType).toBe(value);
  });
});

describe('the e-invoice declaration of a packet that is not well-formed by its encoding', () => {
  it('a byte that is not UTF-8 in the packet: no e-invoice and no PDF/A claim, though the metadata reads as before', async () => {
    const xmp = invoiceXmp({ props: { DocumentType: 'INVOICE', DocumentFileName: 'facture\u00e9.xml', Version: '1.0', ConformanceLevel: 'EN 16931' } });
    const utf8 = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp }));
    expect(utf8.eInvoice?.documentFileName).toBe('facture\u00e9.xml');
    const latin = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: new Uint8Array(Buffer.from(xmp, 'latin1')) }));
    expect(latin.eInvoice).toBeNull();
    expect(latin.inspection.metadata.xmp).toBe(true);
    // The PDF/A claim is read from the structure of the packet too, which a packet that does not decode has not.
    expect(utf8.inspection.pdfa).not.toBeNull();
    expect(latin.inspection.pdfa).toBeNull();
  });
});

describe('what the description looks up leaves the inspection as 0.1.0 reported it', () => {
  /** The invoice with the cross-reference entry of object `num` pointing one byte before its header. */
  const early = (num: number): Uint8Array => {
    const t = Buffer.from(rebuildTable(Buffer.from(attachmentDoc({ attachments: [{ name: 'a.xml' }] })).toString('latin1').replace(/\nxref\n[\s\S]*$/, '\n'))).toString('latin1');
    const lines = t.split('\n');
    const x = lines.indexOf('xref');
    const i = x + 2 + num;
    const offset = Number(lines[i].slice(0, 10));
    lines[i] = `${String(offset - 1).padStart(10, '0')}${lines[i].slice(10)}`;
    return latin1(lines.join('\n'));
  };

  it('an entry one byte early for a file specification: repaired stays false, as 0.1.0 says', async () => {
    const spec = specNum(0);
    const r = await report(early(spec));
    expect(r.inspection.structure.repaired).toBe(false);
    expect(r.files.complete).toBe(false);
  });
});

describe('file-wide syntax: every definition, read or not, has one reading', () => {
  /** An invoice with one further object that nothing refers to. */
  const withObject = (body: string): Uint8Array => invoiceDoc(FACTUR, { objects: [{ num: 40, body }] });

  it('a further object written plainly: complete', async () => {
    const r = await report(withObject('<< /A (text \\(x\\) \\101\\n) /B <41 42> /C [1 -2 3 .5 4.5 -.5 3 0 R] /D true /E null >>'));
    expect(r.files.complete).toBe(true);
  });

  it('a further object with a number written with a plus sign or ending in a point: not complete', async () => {
    expect((await report(withObject('[+3]'))).files.complete).toBe(false);
    expect((await report(withObject('[4.]'))).files.complete).toBe(false);
  });

  it('every escape the format defines: complete', async () => {
    const r = await report(withObject('<< /A (\\n\\r\\t\\b\\f\\(\\)\\\\\\\n\\\r\n) >>'));
    expect(r.files.complete).toBe(true);
  });

  it('octal escapes from \\0 to \\377, of one to three digits, followed by any byte: complete', async () => {
    const r = await report(withObject('<< /A (\\0\\7\\00\\07\\377\\0ab\\378\\1x) >>'));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['a literal string with an unknown escape', '<< /A (a\\qb) >>'],
    ['a literal string with an octal escape above \\377', '<< /A (\\501) >>'],
    ['a literal string with the octal escape \\400', '<< /A (\\400) >>'],
    ['a literal string with the octal escape \\777', '<< /A (\\777) >>'],
    ['a literal string with the escape \\8', '<< /A (\\8) >>'],
    ['a hex string with a character that is not a hex digit', '<< /A <4G> >>'],
    ['a control byte between tokens', '[\u0006 1]'],
    ['a control byte in a name', '<< /A\u0001b 1 >>'],
    ['a DEL byte between tokens', '[\u007f 1]'],
    ['an unknown word', '[1 foo 2]'],
    ['a key that is not a name', '<< 1 2 /A 3 >>'],
    ['R glued to the generation', '[3 0R]'],
    ['a reference with a real number', '[3.0 0 R]'],
    ['a reference with a sign', '[+3 0 R]'],
    ['a number with two points', '[1.2.3]'],
    ['a number with two signs', '[--1]'],
    ['a sign alone', '[- 1]'],
    ['a point alone', '[. 1]'],
    ['a sign and its digits split by a line end (pdf.js reads one number, others two tokens)', '[-\n5]'],
    ['a number glued to a word', '[65535null 34]'],
    ['a stray closing bracket', '<< /A 1 ] >>'],
    ['a brace', '[{ 1 }]'],
  ])('%s, in an object nothing refers to', async (_name, body) => {
    const r = await report(withObject(body));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('a hex string with a character that is not a hex digit, in a file specification (/H)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', specExtra: '/H <0G>' }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(false);
  });

  it('a header with a vertical tab, of an object nothing refers to', async () => {
    const r = await report(swap(withObject('<< /A 1 >>'), '\n40 0 obj', '\n40\u000b0 obj'));
    expect(r.files.complete).toBe(false);
  });

  it('a further object in an object stream, with an unknown word', async () => {
    const bytes = attachmentDoc({
      attachments: [{ name: 'factur-x.xml' }],
      xmp: invoiceXmp(),
      objectStream: true,
      objects: [],
    });
    const plain = attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objectStream: true });
    expect((await report(plain)).files.complete).toBe(true);
    const r = await report(
      doc({
        catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
        objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
        objectStreams: [{ num: 60, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }, { num: 22, body: '[1 foo 2]' }] }],
      }),
    );
    expect(bytes.length).toBeGreaterThan(0);
    expect(r.files.files.map((f) => f.name)).toEqual(['a.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('the same object stream without the unknown word: complete', async () => {
    const r = await report(
      doc({
        catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
        objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
        objectStreams: [{ num: 60, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }, { num: 22, body: '[1 2]' }] }],
      }),
    );
    expect(r.files.complete).toBe(true);
  });

  it('a trailer with an unknown word as a value', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const trailer = /trailer\n<< (\/Size \d+) (\/Root 1 0 R) +>>/.exec(t)!;
    const r = await report(latin1(t.replace(trailer[0], `trailer\n<< ${trailer[1]} ${trailer[2]} /X foo >>`)));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream whose /ID holds a character that is not a hex digit', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { xref: 'stream' })).toString('latin1');
    const r = await report(latin1(t.replace('/Type /XRef', '/ID [<0G> <00>] /Type /XRef')));
    expect(r.files.complete).toBe(false);
  });

  it('an object found only inside the data of another stream (a reader that rebuilds the file finds it)', async () => {
    const r = await report(invoiceDoc(FACTUR, { objects: [{ num: 40, dict: '/Type /X', stream: '\n5 0 obj\n<< /A 1 >>\nendobj\n' }] }));
    expect(r.inspection.structure.hiddenObjects).toBeGreaterThan(0);
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream entry of a type other than 0, 1 or 2 (readers drop it, or refuse the file)', async () => {
    const bytes = invoiceDoc(FACTUR, { xref: 'stream' });
    const r = await report(retypeXrefRow(bytes, 5, 3));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('the same cross-reference stream with the row rewritten as free: complete', async () => {
    const r = await report(retypeXrefRow(invoiceDoc(FACTUR, { xref: 'stream' }), 5, 0));
    expect(r.files.complete).toBe(true);
  });
});

/** The file with the type of the cross-reference stream row for `num` set to `type` (rows of W [1 4 2], from 0). */
function retypeXrefRow(bytes: Uint8Array, num: number, type: number): Uint8Array {
  const t = Buffer.from(bytes).toString('latin1');
  const m = /(\d+ 0 obj\n<< \/Type \/XRef [^]*?\/Length )(\d+)( >>\nstream\n)/.exec(t)!;
  const start = m.index + m[0].length;
  const rows = Buffer.from(inflateSync(Buffer.from(bytes.subarray(start, start + Number(m[2])))));
  rows[num * 7] = type;
  const data = deflateSync(rows);
  return new Uint8Array(Buffer.concat([Buffer.from(t.slice(0, m.index) + m[1] + data.length + m[3], 'latin1'), data, Buffer.from(t.slice(start + Number(m[2])), 'latin1')]));
}

describe('names written so that readers read them differently', () => {
  it.each([
    ['an unknown escape', '(\\q.xml)', 'q.xml'],
    ['an octal escape above \\377', '(\\501.xml)', 'A.xml'],
  ])('a file name with %s', async (_name, written, read) => {
    const r = await report(attachmentDoc({ attachments: [{ name: read, f: written, uf: written, key: written }] }));
    expect(r.files.files.map((f) => f.name)).toEqual([read]);
    expect(r.files.complete).toBe(false);
  });

  it('a UTF-16 name with a second byte order mark inside', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: '﻿a', f: '<FEFFFEFF0061>', uf: '<FEFFFEFF0061>', key: '<FEFFFEFF0061>' }] }));
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['empty', '()'],
    ['a byte order mark only', '<FEFF>'],
  ])('a name that is %s counts as no name', async (_name, written) => {
    const r = await report(attachmentDoc({ attachments: [{ name: '', f: written, uf: written, key: written }] }));
    expect(r.files.files.map((f) => f.name)).toEqual([null]);
    expect(r.files.complete).toBe(false);
  });

  it('a document information title with an unknown escape is read as before', async () => {
    const pdf = await open(doc({ trailer: '/Info 4 0 R', objects: [{ num: 4, body: '<< /Title (a\\qb\\501) >>' }] }));
    expect(pdf.readMetadata().info.Title).toBe('aqbA');
  });
});

describe('the trailer /Size', () => {
  const sizeOf = (t: string): RegExpExecArray => /\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))!;

  it.each([
    ['missing', (n: string) => ' '.repeat(6 + n.length)],
    ['a real number', (n: string) => `/Size ${n.slice(1)}.0`],
    ['written with a sign', (n: string) => `/Size +${n.slice(1)}`],
    ['a reference', (n: string) => `/Size ${'4 0 R'.padStart(n.length)}`.slice(0, 6 + n.length)],
  ])('%s in the newest trailer', async (_name, to) => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = sizeOf(t);
    const r = await report(latin1(t.replace(size[0], to(size[1]).padEnd(size[0].length))));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['/Size as a real number of the same value', (n: string) => `/Size ${n}.0`],
    ['/Size with a plus sign', (n: string) => `/Size +${n}`],
  ])('%s in the newest trailer', async (_name, to) => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = sizeOf(t);
    const at = t.lastIndexOf('trailer');
    const r = await report(latin1(t.slice(0, at) + t.slice(at).replace(size[0], to(size[1]))));
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['without spaces', (n: string) => `<</Root 1 0 R/Size ${n}>>`],
    ['with CR LF before the value', (n: string) => `<< /Size\r\n${n} /Root 1 0 R >>`],
    ['with a comment after the value', (n: string) => `<< /Size ${n}%c\n/Root 1 0 R >>`],
    ['before a string, an array and a dictionary', (n: string) => `<< /Size ${n}/ID[<00><00>]/Root 1 0 R/X(a)/Y${n}<<>> >>`],
  ])('a /Size written %s: complete', async (_name, trailer) => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.lastIndexOf('trailer');
    const m = /trailer\n(<<[^\n]*>>)\n/.exec(t.slice(at))!;
    const r = await report(latin1(t.slice(0, at) + t.slice(at).replace(m[1], trailer(sizeOf(t)[1]))));
    expect(r.files.complete).toBe(true);
  });

  it('a comment between /Size and its value in the newest trailer', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = sizeOf(t);
    const at = t.lastIndexOf('trailer');
    const r = await report(latin1(t.slice(0, at) + t.slice(at).replace(size[0], `/Size%c\n${size[1]}`)));
    expect(r.files.complete).toBe(false);
  });

  it('an update whose /Prev has a plus sign', async () => {
    const base = invoiceDoc(FACTUR);
    const text = Buffer.from(base).toString('latin1');
    const prev = Number(/startxref\n(\d+)/.exec(text.slice(text.lastIndexOf('startxref')))![1]);
    const size = /\/Size (\d+)/.exec(text.slice(text.lastIndexOf('trailer')))![1];
    const update = (p: string) => latin1(`${text}xref\n0 0\ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${p} >>\nstartxref\n${base.length}\n%%EOF\n`);
    expect((await report(update(String(prev)))).files.complete).toBe(true);
    expect((await report(update(`+${prev}`))).files.complete).toBe(false);
  });

  it('an /XRefStm that does not give the exact offset of its stream (readers look for it elsewhere)', async () => {
    // An update of a table and a cross-reference stream (a hybrid file), the stream listing itself.
    const hybrid = (shift: number): Uint8Array => {
      const base = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
      const prev = Number(/startxref\n(\d+)/.exec(base.slice(base.lastIndexOf('startxref')))![1]);
      const num = Number(/\/Size (\d+)/.exec(base.slice(base.lastIndexOf('trailer')))![1]);
      const at = base.length;
      const row = String.fromCharCode(1, (at >>> 24) & 255, (at >>> 16) & 255, (at >>> 8) & 255, at & 255, 0, 0);
      const stream = `${num} 0 obj\n<< /Type /XRef /Size ${num + 1} /W [1 4 2] /Index [${num} 1] /Length 7 >>\nstream\n${row}\nendstream\nendobj\n`;
      return latin1(`${base}${stream}xref\n0 0\ntrailer\n<< /Size ${num + 1} /Root 1 0 R /Prev ${prev} /XRefStm ${at + shift} >>\nstartxref\n${at + stream.length}\n%%EOF\n`);
    };
    expect((await report(hybrid(0))).files.complete).toBe(true);
    expect((await report(hybrid(-1))).files.complete).toBe(false);
    expect((await report(hybrid(1))).files.complete).toBe(false);
  });

  it('an object stream whose header lists an object of its own number', async () => {
    const members = (second: number) => doc({ catalog: '/X 41 0 R', objectStreams: [{ num: 60, members: [{ num: 41, body: '<< >>' }, { num: second, body: 'null' }] }] });
    expect((await report(members(42))).files.complete).toBe(true);
    const own = members(60);
    expect((await report(own)).files.complete).toBe(false);
  });

  it('object 0 in use in a cross-reference stream (readers warn, or rebuild the file)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml' }], xref: 'stream', objects: [{ num: 0, body: '<< >>' }] }));
    expect(r.files.complete).toBe(false);
  });

  it('a real number in an older trailer the chain uses', async () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    const base = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = sizeOf(base);
    const older = latin1(base.replace(size[0], `/Size ${size[1].slice(1)}.0`.padEnd(size[0].length)));
    const r = await report(appendUpdate(older, { objects: [{ num: 3, body: page }] }));
    expect(r.files.complete).toBe(false);
  });

  it('the highest object number read equal to /Size (qpdf ignores that object)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = sizeOf(t);
    const r = await report(latin1(t.replace(size[0], `/Size ${String(streamNum(0)).padStart(size[1].length, '0')}`)));
    expect(r.files.complete).toBe(false);
  });

  it('an object stream whose number is not below the newest /Size, its members below it', async () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    const base = attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objectStream: true });
    const t = Buffer.from(appendUpdate(base, { objects: [{ num: 3, body: page }] })).toString('latin1');
    const last = t.lastIndexOf('trailer');
    expect(t.slice(last)).toContain('/Size 62');
    expect((await report(latin1(t))).files.complete).toBe(true);
    const r = await report(latin1(t.slice(0, last) + t.slice(last).replace('/Size 62', '/Size 60')));
    expect(r.files.complete).toBe(false);
  });
});

describe('the end of line before endstream', () => {
  const plainDoc = (): Uint8Array => attachmentDoc({ attachments: [{ name: 'a.csv', content: 'abcd', plain: true, mediaType: 'text/csv' }] });

  it.each([
    ['LF', 'abcd\nendstream'],
    ['CR LF', 'abc\r\nendstream'],
    ['CR', 'abcd\rendstream'],
  ])('one end of line (%s) after the /Length bytes: complete', async (_name, to) => {
    const length = /^[a-z]+/.exec(to)![0].length;
    const r = await report(swap(swap(plainDoc(), '/Length 4', `/Length ${length}`), 'abcd\nendstream', to));
    expect(r.files.files[0].size).toBe(length);
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['two LF', 'abc\n\nendstream'],
    ['a space then LF', 'abc \nendstream'],
    ['LF then a space', 'abc\n endstream'],
    ['CR LF LF', 'ab\r\n\nendstream'],
  ])('%s between the /Length bytes and endstream (MuPDF reads the data longer)', async (_name, to) => {
    const length = /^[a-z]+/.exec(to)![0].length;
    const r = await report(swap(swap(plainDoc(), '/Length 4', `/Length ${length}`), 'abcd\nendstream', to));
    expect(r.files.files[0].size).toBe(length);
    expect(r.files.complete).toBe(false);
  });
});

describe('/EF and the names of a file specification', () => {
  it('/EF with /UF in a file specification without /UF (MuPDF does not take the stream)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', uf: null }], xmp: invoiceXmp() }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('/EF with /F only in a file specification without /UF: complete', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', uf: null, ef: '<< /F $S 0 R >>' }], xmp: invoiceXmp() }));
    expect(r.files.complete).toBe(true);
  });

  it('/Filter null on an embedded stream', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.csv', content: 'abc', plain: true, mediaType: 'text/csv', streamExtra: '/Filter null' }] }));
    expect(r.files.files[0].size).toBe(3);
    expect(r.files.complete).toBe(false);
  });
});

describe('one form for every structure readers parse', () => {
  it.each([
    ['the header line with a space before its end of line', (t: string) => t.replace('%PDF-1.7\n', '%PDF-1.7 ')],
    ['a stream keyword followed by CR alone', (t: string) => t.replace('/Subtype /XML /Length', '/Subtype /XML/Length').replace(/(\/Type \/Metadata[^]*?stream)\n/, '$1 \r')],
    ['a stream keyword followed by a space, then LF', (t: string) => t.replace('/Subtype /XML /Length', '/Subtype /XML/Length').replace(/(\/Type \/Metadata[^]*?stream)\n/, '$1 \n')],
    ['an object header with two spaces', (t: string) => t.replace('\n12 0 obj\n', '\n12  0 obj')],
    ['an object header with a tab', (t: string) => t.replace('\n12 0 obj', '\n12\t0 obj')],
    ['an object header that does not start a line', (t: string) => t.replace('endobj\n12 0 obj', 'endobj 12 0 obj')],
    ['a cross-reference subsection header with a tab', (t: string) => t.replace(/\nxref\n0 /, '\nxref\n0\t')],
    ['a comment in a cross-reference table', (t: string) => t.replace(/\ntrailer\n/, '%\ntrailer')],
  ])('%s', async (_name, change) => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const changed = change(t);
    expect(changed).not.toBe(t);
    expect(changed.length).toBe(t.length);
    const r = await report(latin1(changed));
    expect(r.files.complete).toBe(false);
  });

  it('a stream elsewhere in the file with two ends of line before endstream', async () => {
    const bytes = invoiceDoc(FACTUR, { objects: [{ num: 40, dict: '/Type /X', stream: 'abcd' }] });
    expect((await report(bytes)).files.complete).toBe(true);
    const r = await report(swap(swap(bytes, '/Type /X /Length 4', '/Type /X /Length 2'), 'abcd\nendstream', 'ab\n\n\nendstream'));
    expect(r.files.complete).toBe(false);
  });

  it('a stream elsewhere in the file whose /Length is wrong', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, dict: '/Type /X', stream: 'abcdef' }] })).toString('latin1');
    const r = await report(swap(latin1(t), '/Type /X /Length 6', '/Type /X /Length 9'));
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['/Prev written as a real number', /\/Prev (\d+)/, (n: string) => `/Prev ${n.slice(1)}.0`],
  ])('an update trailer with %s', async (_name, find, to) => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    const t = Buffer.from(appendUpdate(invoiceDoc(FACTUR), { objects: [{ num: 3, body: page }] })).toString('latin1');
    expect((await report(latin1(t))).files.complete).toBe(true);
    const last = t.lastIndexOf('trailer');
    const m = find.exec(t.slice(last))!;
    const r = await report(latin1(t.slice(0, last) + t.slice(last).replace(m[0], to(m[1]).padEnd(m[0].length))));
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['/N with a sign', '/N 3 ', '/N +3'],
    ['/W with a real number', '/W [1 4 2] ', '/W [1 4 2.]'],
  ])('a stream of the file structure with %s', async (_name, from, to) => {
    const bytes = attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objectStream: true });
    expect((await report(bytes)).files.complete).toBe(true);
    const r = await report(swap(bytes, from, to.padEnd(from.length)));
    expect(r.files.complete).toBe(false);
  });
});

describe('one form, further: what pypdf, MuPDF and qpdf were seen to read otherwise', () => {
  const withObject = (body: string): Uint8Array => invoiceDoc(FACTUR, { objects: [{ num: 40, body }] });

  it.each([
    ['a NUL byte as white space', '<< /A 1\u0000/B 2 >>'],
    ['a form feed as white space', '<< /A 1\f/B 2 >>'],
    ['a key written twice', '<< /A 1 /A 2 >>'],
  ])('%s, in an object nothing refers to', async (_name, body) => {
    expect((await report(withObject('<< /A 1 /B 2 >>'))).files.complete).toBe(true);
    const r = await report(withObject(body));
    expect(r.files.complete).toBe(false);
  });

  it('a catalog whose /Type is not /Catalog (pypdf looks for another catalog)', async () => {
    const r = await report(swap(invoiceDoc(FACTUR), '/Type /Catalog', '/Type /CatalOg'));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference entry of 19 bytes (MuPDF reads entries of 20)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const last = /(\d{10} \d{5} n) \n(trailer)/.exec(t)!;
    const r = await report(latin1(t.replace(last[0], `${last[1]}\n ${last[2]}`)));
    expect(r.files.complete).toBe(false);
  });

  it('cross-reference entry fields separated by ends of line', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const entry = /\n(\d{10}) (\d{5}) n \n/.exec(t)!;
    const r = await report(latin1(t.replace(entry[0], `\n${entry[1]}\n${entry[2]}\nn \n`)));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream numbered at its /Size (MuPDF rebuilds the file)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { xref: 'stream' })).toString('latin1');
    const m = /\/Type \/XRef \/Size (\d+)/.exec(t)!;
    const r = await report(latin1(t.replace(m[0], `/Type /XRef /Size ${String(Number(m[1]) - 1).padStart(m[1].length, '0')}`)));
    expect(r.files.complete).toBe(false);
  });

  it('an object nothing refers to, numbered above /Size', async () => {
    const t = Buffer.from(withObject('<< /A 1 >>')).toString('latin1');
    const r = await report(latin1(t.replace('\n40 0 obj', '\n90 0 obj')));
    expect(r.files.complete).toBe(false);
  });

  it('a stream nothing refers to, whose /Length is a real number', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, dict: '/Type /X', stream: 'abcd' }] })).toString('latin1');
    const r = await report(swap(latin1(t), '/Type /X /Length 4', '/Type /X/Length 4.'));
    expect(r.files.complete).toBe(false);
  });

  it('a stream nothing refers to, whose /Length by reference does not reach endstream', async () => {
    const bytes = invoiceDoc(FACTUR, { objects: [{ num: 40, dict: '/Type /X', stream: 'abcdef', length: '41 0 R' }, { num: 41, body: '6' }] });
    expect((await report(bytes)).files.complete).toBe(true);
    const r = await report(swap(bytes, '41 0 obj\n6\n', '41 0 obj\n3\n'));
    expect(r.files.complete).toBe(false);
  });
});

describe('offsets and keys pypdf reads otherwise', () => {
  it('startxref giving the end of line before `xref`', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.lastIndexOf('startxref');
    const n = Number(/startxref\n(\d+)/.exec(t.slice(at))![1]);
    expect(t.slice(n, n + 4)).toBe('xref');
    const r = await report(latin1(`${t.slice(0, at)}startxref\n${n - 1}\n%%EOF\n`));
    expect(r.files.complete).toBe(false);
  });

  it('`xref` that does not start a line', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace('endobj\nxref\n', 'endobj xref\n')));
    expect(r.files.complete).toBe(false);
  });

  it('a name-tree key given by reference', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', key: '45 0 R' }], objects: [{ num: 45, body: '(factur-x.xml)' }] }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });
});

describe('one form: names, gaps, object streams, the ending and /Size', () => {
  const withObject = (body: string): Uint8Array => invoiceDoc(FACTUR, { objects: [{ num: 40, body }] });

  it.each([
    ['a name with #00 (qpdf refuses a NUL in a name)', '<< /A#00 1 >>'],
    ['a name with # before a character that is not a hex digit', '<< /A#zz 1 >>'],
    ['a name with # before one hex digit and a character that is not one', '<< /A#4z 1 >>'],
    ['a name ending in #', '<< /A# 1 >>'],
  ])('%s, in an object nothing refers to', async (_name, body) => {
    expect((await report(withObject('<< /A#41 1 /B#30 2 /C#0F 3 >>'))).files.complete).toBe(true);
    const r = await report(withObject(body));
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['a vertical tab after obj', (t: string) => t.replace('\n40 0 obj\n', '\n40 0 obj\u000b')],
    ['a form feed before endobj', (t: string) => t.replace('<< /A 1 >>\nendobj', '<< /A 1 >>\fendobj')],
    ['a NUL after trailer', (t: string) => t.replace('trailer\n', 'trailer\u0000')],
  ])('%s', async (_name, change) => {
    const t = Buffer.from(withObject('<< /A 1 >>')).toString('latin1');
    const changed = change(t);
    expect(changed).not.toBe(t);
    const r = await report(latin1(changed));
    expect(r.files.complete).toBe(false);
  });

  it('an object stream without /Type /ObjStm (pypdf does not read it)', async () => {
    const r = await report(
      doc({
        catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
        objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
        objectStreams: [{ num: 60, untyped: true, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }] }],
      }),
    );
    expect(r.files.files.map((f) => f.name)).toEqual(['a.xml']);
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['spaces instead of ends of line', (t: string, n: string) => `${t}startxref ${n} %%EOF\n`],
    ['startxref after other text on its line', (t: string, n: string) => `${t.slice(0, -1)} startxref\n${n}\n%%EOF\n`],
  ])('the last lines with %s', async (_name, end) => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const at = t.lastIndexOf('startxref');
    const n = /startxref\n(\d+)/.exec(t.slice(at))![1];
    const r = await report(latin1(end(t.slice(0, at), n)));
    expect(r.files.complete).toBe(false);
  });

  it('a /Size above one more than the highest object number (MuPDF refuses a /Size out of its range)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = /\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))!;
    const r = await report(latin1(t.replace(size[0], `/Size ${Number(size[1]) + 1}`)));
    expect(r.files.complete).toBe(false);
  });
});

describe('the newest trailer names the catalog', () => {
  it('an older trailer without /Root, as in the main trailer of a linearized file: complete', async () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    const base = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const older = latin1(base.slice(0, base.lastIndexOf('trailer')) + base.slice(base.lastIndexOf('trailer')).replace('/Root 1 0 R', ''));
    const r = await report(appendUpdate(older, { objects: [{ num: 3, body: page }] }));
    expect(r.files.complete).toBe(true);
  });

  it('an update whose trailer has no /Root (qpdf reads /Root from the newest trailer only)', async () => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    const t = Buffer.from(appendUpdate(invoiceDoc(FACTUR), { objects: [{ num: 3, body: page }] })).toString('latin1');
    expect((await report(latin1(t))).files.complete).toBe(true);
    const last = t.lastIndexOf('trailer');
    const r = await report(latin1(t.slice(0, last) + t.slice(last).replace('/Root 1 0 R', '/Type/Root10R')));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(false);
  });
});

describe('a file without embedded files is checked for the one form too', () => {
  it('written plainly: complete, with no files', async () => {
    const r = await report(doc());
    expect(r.files).toEqual({ files: [], complete: true });
  });

  it('a catalog header with a vertical tab (pdf.js does not open the file)', async () => {
    const r = await report(swap(doc(), '\n1 0 obj', '\n1\u000b0 obj'));
    expect(r.files).toEqual({ files: [], complete: false });
  });

  it('a literal string with an unknown escape in the page', async () => {
    const r = await report(doc({ page: '/X (a\\qb)' }));
    expect(r.files).toEqual({ files: [], complete: false });
  });
});

describe('comments and white space qpdf and pypdf read otherwise', () => {
  it('a comment inside a reference', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace(/(trailer\n<< \/Size \d+ )\/Root 1 0 R/, '$1/Root 1 0%c\nR')));
    expect(r.files.complete).toBe(false);
  });

  it('a comment elsewhere in a trailer, as ReportLab writes one: complete', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const r = await report(latin1(t.replace(/(trailer\n<< \/Size \d+ )/, '$1\n% a comment\n')));
    expect(r.files.complete).toBe(true);
  });

  it('a hex string with a vertical tab inside', async () => {
    const r = await report(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<< /A <41\u000b42> >>' }] }));
    expect(r.files.complete).toBe(false);
  });
});

describe('cross-reference entries point at their objects exactly', () => {
  it('an entry giving a comment line before an object nothing refers to (pypdf drops the object)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<< /A 1 >>' }] })).toString('latin1');
    // Two bytes of comment before the header, two spaces fewer in the object: no other offset moves.
    const from = '\n40 0 obj\n<< /A 1 >>';
    expect(t).toContain(from);
    const r = await report(latin1(t.replace(from, '\n%\n40 0 obj\n<</A 1>>')));
    expect(r.files.complete).toBe(false);
  });
});

describe('a stray word between objects', () => {
  it('makes the file one that needed repair', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<< /A 1 >>' }] })).toString('latin1');
    const r = await report(latin1(t.replace('<< /A 1 >>\nendobj\n', '<</A 1>>\nendobj\nx\n')));
    expect(r.inspection.structure.repaired).toBe(true);
    expect(r.files.complete).toBe(false);
  });
});

describe('/Size and names, further', () => {
  it('an object no section lists, numbered exactly /Size (qpdf ignores it)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const size = Number(/\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))![1]);
    const at = t.lastIndexOf('\nxref\n') + 1;
    const extra = `${size} 0 obj\nnull\nendobj\n`;
    const body = t.slice(0, at) + extra + t.slice(at, t.lastIndexOf('startxref'));
    const r = await report(latin1(`${body}startxref\n${at + extra.length}\n%%EOF\n`));
    expect(r.files.complete).toBe(false);
  });

  it('a file specification with no name, listed in /AF only', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', f: null, uf: null, inNameTree: false, ef: '<< /F $S 0 R >>' }], noNames: true }));
    expect(r.files.files.map((f) => f.name)).toEqual([null]);
    expect(r.files.complete).toBe(false);
  });
});

describe('an object whose whole value is a reference', () => {
  /** An invoice whose object stream holds the name tree, the file specification and one more member. */
  const streamDoc = (member: string): Uint8Array =>
    doc({
      catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
      objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
      objectStreams: [{ num: 60, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }, { num: 22, body: member }] }],
    });

  it('nothing refers to it (qpdf expects endobj after the number)', async () => {
    const r = await report(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '3 0 R' }] }));
    expect(r.files.complete).toBe(false);
  });

  it('a member of an object stream (pypdf cannot open the file)', async () => {
    expect((await report(streamDoc('[3 0 R]'))).files.complete).toBe(true);
    const r = await report(streamDoc('3 0 R'));
    expect(r.files.files.map((f) => f.name)).toEqual(['a.xml']);
    expect(r.files.complete).toBe(false);
  });

  it('on the way to the file: the name tree given through such an object', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], catalog: ' /Names 45 0 R', noNames: true, objects: [{ num: 45, body: '46 0 R' }, { num: 46, body: '<< /EmbeddedFiles 10 0 R >>' }] }));
    expect(r.files.complete).toBe(false);
  });
});

describe('an update that redefines or frees an object stream', () => {
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
  const base = (): Uint8Array => attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objectStream: true });

  it('the stream is left as it is: complete', async () => {
    const r = await report(appendUpdate(base(), { objects: [{ num: 3, body: page }] }));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['a number', '5'],
    ['null', 'null'],
    ['a dictionary', '<< /A 1 >>'],
  ])('redefined as %s (readers no longer find the objects it held)', async (_name, body) => {
    const r = await report(appendUpdate(base(), { objects: [{ num: 60, body }] }));
    expect(r.files.complete).toBe(false);
  });

  it('freed by the update', async () => {
    const t = Buffer.from(appendUpdate(base(), { objects: [{ num: 3, body: page }] })).toString('latin1');
    const last = t.lastIndexOf('\nxref\n');
    const m = /xref\n3 1\n(\d{10} 00000 n \n)/.exec(t.slice(last))!;
    // The update also lists object 60 as free.
    const freed = t.slice(0, last) + t.slice(last).replace(m[0], `xref\n3 1\n${m[1]}60 1\n0000000000 00001 f \n`);
    const r = await report(latin1(freed));
    expect(r.files.complete).toBe(false);
  });
});

describe('the header of an object stream', () => {
  const plainStream = (): Uint8Array =>
    doc({
      catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
      objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
      objectStreams: [{ num: 60, plain: true, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }, { num: 22, body: '[1 2]' }] }],
    });

  it('written as the cross-reference stream says: complete', async () => {
    expect(Buffer.from(plainStream()).toString('latin1')).toContain('stream\n10 0 20 30 22 95 \n');
    expect((await report(plainStream())).files.complete).toBe(true);
  });

  it('giving another number than the cross-reference stream for an index (qpdf, MuPDF and pypdf list no files)', async () => {
    const r = await report(swap(plainStream(), 'stream\n10 0 20 30 22 95 \n', 'stream\n10 0 20 30 23 95 \n'));
    expect(r.files.complete).toBe(false);
  });

  it('with offsets out of order', async () => {
    const r = await report(swap(plainStream(), 'stream\n10 0 20 30 22 95 \n', 'stream\n10 0 20 95 22 30 \n'));
    expect(r.files.complete).toBe(false);
  });
});

describe('the one form inside object streams, as at the top level', () => {
  const asMember = (member: string): Uint8Array =>
    doc({
      catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
      objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
      objectStreams: [{ num: 60, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }, { num: 22, body: member }] }],
    });
  const atTop = (body: string): Uint8Array =>
    doc({
      catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
      objects: [
        { num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' },
        { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' },
        { num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' },
        { num: 22, body },
      ],
    });
  const bodies = [
    '[1 2]', '1e5', '1E5', '0x10', '1.5e3', '1 2', '1 0 R 2', '3 0 R', '<< /A 1 >> x', '(a\\qb)', '<4G>', '[1 foo 2]', '<< 1 2 >>', '[3 0R]',
    '[1.2.3]', '[--1]', '[\u0006 1]', '<< /A#00 1 >>', '<< /A 1 /A 2 >>', 'true false', 'null', '(a) (b)', '[1]]', '<< /A 1 >> >>',
  ];

  it.each(bodies)('%j: complete at the top level exactly when complete as a member', async (body) => {
    const top = (await report(atTop(body))).files.complete;
    const member = (await report(asMember(body))).files.complete;
    expect({ body, member }).toEqual({ body, member: top });
  });

  it('a member written plainly: complete', async () => {
    expect((await report(asMember('[1 2]'))).files.complete).toBe(true);
    expect((await report(atTop('[1 2]'))).files.complete).toBe(true);
  });
});

describe('a /Length given by reference to a member of an object stream', () => {
  const withLength = (length: string): Uint8Array =>
    doc({
      catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
      objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fplain', stream: 'abc', length: '23 0 R' }],
      objectStreams: [{ num: 60, members: [{ num: 10, body: '<< /Names [(a.txt) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.txt) /UF (a.txt) /EF << /F 21 0 R >> >>' }, { num: 23, body: length }] }],
    });

  it('written in digits: complete', async () => {
    expect((await report(withLength('3'))).files.complete).toBe(true);
  });

  it.each(['3.0', '+3', '03.'])('written %s (qpdf ignores it and reads to endstream)', async (length) => {
    const r = await report(withLength(length));
    expect(r.files.complete).toBe(false);
  });
});

describe('names and /EF entries that are present but empty or null', () => {
  it.each([
    ['/UF empty next to /F', { uf: '()' }],
    ['/UF a byte order mark only next to /F', { uf: '<FEFF>' }],
    ['/UF null next to /F', { uf: 'null' }],
    ['/F null next to /UF', { f: 'null' }],
  ])('%s (readers test the key, and show an empty name)', async (_name, more) => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ...more }] }));
    expect(r.files.complete).toBe(false);
  });

  it('/EF with /UF null', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', ef: '<< /F $S 0 R /UF null >>' }] }));
    expect(r.files.complete).toBe(false);
  });
});

describe('generation numbers readers treat specially', () => {
  it('an embedded stream with generation 65535 (qpdf cannot read it)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', streamGen: 65535, ef: '<< /F $S 65535 R /UF $S 65535 R >>' }] }));
    expect(r.files.complete).toBe(false);
  });

  it('an embedded stream with generation 65534: complete', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', streamGen: 65534, ef: '<< /F $S 65534 R /UF $S 65534 R >>' }] }));
    expect(r.files.complete).toBe(true);
  });

  it('an object nothing refers to, with generation 65535 (qpdf warns)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<<  /A 1  >>' }] })).toString('latin1');
    const at = t.indexOf('\n40 0 obj') + 1;
    const entry = `${String(at).padStart(10, '0')} 00000 n `;
    // The header and the entry give 65535: four digits more in the header, four spaces fewer in the object.
    expect((await report(latin1(t))).files.complete).toBe(true);
    const r = await report(latin1(t.replace('\n40 0 obj\n<<  /A 1  >>', '\n40 65535 obj\n<</A 1>>').replace(entry, `${String(at).padStart(10, '0')} 65535 n `)));
    expect(r.files.complete).toBe(false);
  });
});

describe('object numbers large for the size of the file', () => {
  it('an object numbered above a third of the file length (qpdf ignores it)', async () => {
    // A compressed cross-reference stream keeps the file short however high the number.
    const bytes = invoiceDoc(FACTUR, { xref: 'stream', objects: [{ num: 9000, body: '<< /A 1 >>' }] });
    expect(9000).toBeGreaterThan(bytes.length / 3);
    const r = await report(bytes);
    expect(r.files.complete).toBe(false);
  });

  it('an object numbered well below a third of the file length: complete', async () => {
    const r = await report(invoiceDoc(FACTUR, { objects: [{ num: 300, body: '<< /A 1 >>' }] }));
    expect(r.files.complete).toBe(true);
  });
});

describe('a cross-reference table without a subsection', () => {
  it('in an update (pypdf cannot open the file, qpdf reports damage)', async () => {
    const base = invoiceDoc(FACTUR);
    const t = Buffer.from(base).toString('latin1');
    const prev = Number(/startxref\n(\d+)/.exec(t.slice(t.lastIndexOf('startxref')))![1]);
    const size = /\/Size (\d+)/.exec(t.slice(t.lastIndexOf('trailer')))![1];
    const at = base.length;
    const r = await report(latin1(`${t}xref\ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${prev} >>\nstartxref\n${at}\n%%EOF\n`));
    expect(r.files.complete).toBe(false);
  });
});

describe('the page tree, as readers load it', () => {
  const page = (extra = ''): string => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> ${extra}>>`;
  /** An invoice whose page tree is objects 2 (root) and 3 (the page), written as given. */
  const withTree = (root: string, leaf: string, more: { num: number; body: string }[] = []): Uint8Array => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objects: more })).toString('latin1');
    const r = /\n2 0 obj\n(<< \/Type \/Pages \/Kids \[3 0 R\] \/Count 1 >>)\nendobj\n3 0 obj\n(<< \/Type \/Page [^\n]*>>)\nendobj\n/.exec(t)!;
    // Rewritten with the cross-reference table rebuilt by offsets.
    const body = t.slice(0, r.index) + `\n2 0 obj\n${root}\nendobj\n3 0 obj\n${leaf}\nendobj\n` + t.slice(r.index + r[0].length, t.lastIndexOf('\nxref\n') + 1);
    return rebuildTable(body);
  };

  it('one page, written plainly: complete', async () => {
    expect((await report(withTree('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', page()))).files.complete).toBe(true);
  });

  it('a /MediaBox and /Resources inherited from the root: complete', async () => {
    expect((await report(withTree('<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 595 842] /Resources << >> >>', '<< /Type /Page /Parent 2 0 R >>'))).files.complete).toBe(true);
  });

  it.each([
    ['no page', '<< /Type /Pages /Kids [] /Count 0 >>', page()],
    ['no /Kids', '<< /Type /Pages /Count 1 >>', page()],
    ['a kid without /Type /Page', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>'],
    ['no /MediaBox', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /Resources << >> >>'],
    ['an empty /MediaBox', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 0 0] /Resources << >> >>'],
    ['no /Resources', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>'],
    ['a kid that is not a dictionary, under a /Count of 1', '<< /Type /Pages /Kids [3 0 R 5] /Count 1 >>', page()],
    ['an annotation without /Subtype', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', page('/Annots [<< /Rect [0 0 1 1] >>] ')],
    ['an annotation of an unknown type', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', page('/Annots [<< /Subtype /FileAttxchment /Rect [0 0 1 1] >>] ')],
  ])('%s: complete (pages are not part of what complete says, and pdf.js opens the file without a warning)', async (_name, root, leaf) => {
    const r = await report(withTree(root, leaf));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['no /Count', '<< /Type /Pages /Kids [3 0 R] >>', page()],
    ['a /Count that is not a number', '<< /Type /Pages /Kids [3 0 R] /Count (1) >>', page()],
    ['a /Count of 2 over one page', '<< /Type /Pages /Kids [3 0 R] /Count 2 >>', page()],
    ['the page twice under a /Count of 2', '<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>', page()],
    ['a kid given with another generation', '<< /Type /Pages /Kids [3 1 R] /Count 1 >>', page()],
    ['a /Count of 0.5', '<< /Type /Pages /Kids [3 0 R] /Count 0.5 >>', page()],
    ['two pages, the second written directly in /Kids', `<< /Type /Pages /Kids [3 0 R ${page()}] /Count 2 >>`, page()],
  ])('%s (pdf.js fails to open the file, or warns while it opens it, or the tree is not as it expects)', async (_name, root, leaf) => {
    const r = await report(withTree(root, leaf));
    expect(r.files.complete).toBe(false);
  });

  it('two pages counted right, the second without /Type: complete', async () => {
    const r = await report(withTree('<< /Type /Pages /Kids [3 0 R 41 0 R] /Count 2 >>', page(), [{ num: 41, body: '<< /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' }]));
    expect(r.files.complete).toBe(true);
  });

  it('two pages, the second a dictionary pdf.js takes for a node without /Kids (pdf.js warns while it opens the file)', async () => {
    const r = await report(withTree('<< /Type /Pages /Kids [3 0 R 41 0 R] /Count 2 >>', page(), [{ num: 41, body: '<< /Type /Pages /Kids 5 /Count 1 >>' }]));
    expect(r.files.complete).toBe(false);
  });

  it.each([['a stream', ' /Pages 41 0 R', [{ num: 41, dict: '/Type /Pages /Count 1', stream: 'x' }]]])('a catalog /Pages that is %s (pdf.js fails to open the file)', async (_name, pages, objects) => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp(), objects })).toString('latin1');
    const r = await report(rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace(' /Pages 2 0 R', pages)));
    expect(r.files.complete).toBe(false);
  });
});

describe('a linearization dictionary pdf.js accepts', () => {
  /** The invoice whose first object is a linearization dictionary with /L the file length, and `entries`. */
  const linearized = (entries: string): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace('%\xe2\xe3\xcf\xd3\n', `%\xe2\xe3\xcf\xd3\n50 0 obj\n<< /Linearized 1 /L 0000000000 /H [0 1] /E 1 /T 1 ${entries} >>\nendobj\n`);
    const bytes = Buffer.from(rebuildTable(body)).toString('latin1');
    return latin1(bytes.replace('/L 0000000000', `/L ${String(bytes.length).padEnd(10, ' ')}`));
  };

  it('/N the number of pages and /O the page: complete', async () => {
    expect((await report(linearized('/O 3 /N 1'))).files.complete).toBe(true);
  });

  it('/N another number of pages (pdf.js looks for a page that is not there)', async () => {
    expect((await report(linearized('/O 3 /N 2'))).files.complete).toBe(false);
  });

  it.each([
    ['without /Type, with /Kids', '<< /Kids [] /Contents 41 0 R >>'],
    ['of another /Type, with /Contents', '<< /Type /Foo /Contents 41 0 R >>'],
  ])('/O a dictionary %s (pdf.js does not take it for a page)', async (_name, body) => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body }, { num: 41, body: 'null' }] })).toString('latin1');
    const lin = t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace('%\xe2\xe3\xcf\xd3\n', `%\xe2\xe3\xcf\xd3\n50 0 obj\n<< /Linearized 1 /L 0000000000 /H [0 1] /E 1 /T 1 /O 40 /N 1 >>\nendobj\n`);
    const bytes = Buffer.from(rebuildTable(lin)).toString('latin1');
    const r = await report(latin1(bytes.replace('/L 0000000000', `/L ${String(bytes.length).padStart(10, '0')}`)));
    expect(r.files.complete).toBe(false);
  });

  it('/O an object that is not a page (pdf.js warns while it opens the file)', async () => {
    expect((await report(linearized('/O 2 /N 1'))).files.complete).toBe(false);
  });

  it('/L other than the file length (pdf.js does not take it for linearized): complete', async () => {
    const t = Buffer.from(linearized('/O 2 /N 7')).toString('latin1');
    expect((await report(latin1(t.replace(/\/L [\d ]{10}/, '/L 9999999999')))).files.complete).toBe(true);
  });
});

describe('file attachment annotations, wherever they are', () => {
  const withObject = (body: string): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body }] })).toString('latin1');
    return rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1));
  };

  it('on no page, its /FS a file specification the name tree lists: complete', async () => {
    expect((await report(withObject(`<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 1 1] /FS ${specNum(0)} 0 R >>`))).files.complete).toBe(true);
  });

  it.each([
    ['a file specification the name tree does not list', '<< /Type /Filespec /F (x.xml) /UF (x.xml) /EF << /F 41 0 R >> >>'],
    ['missing', 'null'],
  ])('on no page, its /FS %s (a reader that loads it shows a file the list lacks)', async (_name, fs) => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: `<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 1 1] /FS ${fs} >>` }, { num: 41, dict: '/Type /EmbeddedFile', stream: 'x' }] })).toString('latin1');
    expect((await report(rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1)))).files.complete).toBe(false);
  });
});

/** `body` (a file up to its cross-reference table) with one table listing every `N 0 obj` at its offset. */
function rebuildTable(body: string): Uint8Array {
  const offsets = new Map<number, number>();
  for (const m of body.matchAll(/(?<=\n)(\d+) 0 obj\n/g)) offsets.set(Number(m[1]), m.index);
  const size = Math.max(...offsets.keys()) + 1;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n += 1) table += offsets.has(n) ? `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n` : '0000000000 00001 f \n';
  return latin1(`${body}${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`);
}

describe('structure qpdf, MuPDF and pdf.js warn about', () => {
  const withObject = (body: string): Uint8Array => invoiceDoc(FACTUR, { objects: [{ num: 40, body }] });

  it.each([
    ['an empty object (qpdf treats it as null)', ''],
    ['a reference to object 0', '[0 0 R]'],
    ['an integer qpdf cannot convert', '[838861583886158388615]'],
  ])('%s, nothing refers to it', async (_name, body) => {
    const t = Buffer.from(withObject(body === '' ? 'null' : body)).toString('latin1');
    const r = await report(body === '' ? latin1(t.replace('\n40 0 obj\nnull\nendobj', '\n40 0 obj\n     endobj')) : latin1(t));
    expect(r.files.complete).toBe(false);
  });

  it('a name tree other than /EmbeddedFiles with an empty node: complete (only /EmbeddedFiles is part of what complete says)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], noNames: true, catalog: ' /Names << /EmbeddedFiles 10 0 R /JavaScript << /Names [] >> >>' }));
    expect(r.files.complete).toBe(true);
  });

  it('an /EmbeddedFiles name tree with an empty kid (qpdf warns when it lists the files)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', inNameTree: false }], noNames: true, catalog: ` /Names << /EmbeddedFiles << /Kids [45 0 R 46 0 R] >> >>`, objects: [{ num: 45, body: `<< /Limits [(factur-x.xml) (factur-x.xml)] /Names [(factur-x.xml) ${specNum(0)} 0 R] >>` }, { num: 46, body: '<< /Limits [(z) (z)] /Names [] >>' }] }));
    expect(r.files.complete).toBe(false);
  });

  it('an /EmbeddedFiles name tree with no entry (qpdf warns)', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false }] }));
    expect(r.files.complete).toBe(false);
  });

  it('a name tree under /Names that is not empty: complete', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], noNames: true, catalog: ' /Names << /EmbeddedFiles 10 0 R /Dests << /Names [(a) [3 0 R /Fit]] >> >>' }));
    expect(r.files.complete).toBe(true);
  });

  it('a file specification without /Type (qpdf warns when it shows the file)', async () => {
    const t = Buffer.from(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }] })).toString('latin1');
    const r = await report(swap(latin1(t), '<< /Type /Filespec /F', '<<                 /F'));
    expect(r.files.complete).toBe(false);
  });

  it('a catalog /Names given as a stream', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], noNames: true, catalog: ' /Names 45 0 R', objects: [{ num: 45, dict: '/EmbeddedFiles 10 0 R', stream: 'x' }] }));
    expect(r.files.complete).toBe(false);
  });

  it.each(['%PDF-9.9', '%PDF-0.0', '%PDF-1.8'])('a header with version %s (readers warn)', async (header) => {
    const r = await report(swap(invoiceDoc(FACTUR), '%PDF-1.7', header));
    expect(r.files.complete).toBe(false);
  });

  it.each(['%PDF-1.0', '%PDF-1.4', '%PDF-2.0'])('a header with version %s: complete', async (header) => {
    const r = await report(swap(invoiceDoc(FACTUR), '%PDF-1.7', header));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['a slash inside', 'a/b.xml'],
    ['a slash at the end', 'x.xml/'],
  ])('a file name with %s (pdf.js shows what follows the last slash)', async (_name, name) => {
    const r = await report(attachmentDoc({ attachments: [{ name }] }));
    expect(r.files.files.map((f) => f.name)).toEqual([name]);
    expect(r.files.complete).toBe(false);
  });

  it('a linearization dictionary that does not describe the file: complete (linearization data is not part of what complete says)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<< /A 1 >>' }] })).toString('latin1');
    const r = await report(rebuildTable(t.slice(0, t.lastIndexOf('\nxref\n') + 1).replace('%\xe2\xe3\xcf\xd3\n', `%\xe2\xe3\xcf\xd3\n50 0 obj\n<< /Linearized 1 /L 0 /H [0 0] /O 3 /E 0 /N 1 /T 0 >>\nendobj\n`)));
    expect(r.files.complete).toBe(true);
  });
});

describe('a /Names dictionary with /Type /Names', () => {
  it('is not taken for a name tree: complete', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], noNames: true, catalog: ' /Names << /Type /Names /EmbeddedFiles 10 0 R >>' }));
    expect(r.files.complete).toBe(true);
  });
});

describe('references to objects that are not in use', () => {
  it.each([
    ['an object defined nowhere', '<< /A 77 0 R >>'],
    ['a free object', '<< /A 5 0 R >>'],
  ])('to %s, in an object nothing refers to (pypdf warns, qpdf reads null)', async (_name, body) => {
    const r = await report(invoiceDoc(FACTUR, { objects: [{ num: 40, body }] }));
    expect(r.files.complete).toBe(false);
  });
});

describe('more structure readers warn about', () => {
  /** The invoice with `from` replaced by `to` in the text before the cross-reference table, the table rebuilt. */
  const edited = (from: string, to: string): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    expect(body).toContain(from);
    return rebuildTable(body.replace(from, to));
  };

  it('the invoice with its table rebuilt: complete', async () => {
    expect((await report(edited('/Count 1', '/Count 1'))).files.complete).toBe(true);
  });

  it('a page with /Kids (qpdf takes it for a page tree node): complete (out of what complete says)', async () => {
    const r = await report(edited('/Resources << >>', '/Resources << >> /Kids []'));
    expect(r.files.complete).toBe(true);
  });

  it('a FileAttachment annotation whose /FS is a file specification without /EF (pdf.js shows a nameless file)', async () => {
    const r = await report(edited('/Resources << >>', '/Resources << >> /Annots [<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 1 1] /FS << /Type /Filespec /F (x) >> >>]'));
    expect(r.files.complete).toBe(false);
  });

  it.each([
    ['garbage at the end', '(D:20260507202906<)'],
    ['no year', '(D:)'],
    ['not a date', '(yesterday)'],
    ['month 13', '(D:202613)'],
    ['month 00', '(D:202600)'],
    ['day 32', '(D:20260132)'],
    ['day 00', '(D:20260100)'],
    ['hour 24', '(D:2026013124)'],
    ['minute 60', '(D:202601312360)'],
    ['second 60', '(D:20260131235960)'],
    ['a year before 1970', '(D:1969)'],
    ['an offset of more than 14 hours', "(D:20260131235959+15'00')"],
    ['offset minutes of 60', "(D:20260131235959+01'60')"],
  ])('an embedded file /Params date with %s (MuPDF warns, or may)', async (_name, date) => {
    const r = await report(edited(`/Params << /Size ${XML_SIZE} >>`, `/Params << /Size ${XML_SIZE} /ModDate ${date} >>`));
    expect(r.files.complete).toBe(false);
  });

  it('embedded file /Params dates written in full and in part: complete', async () => {
    const r = await report(edited(`/Params << /Size ${XML_SIZE} >>`, `/Params << /Size ${XML_SIZE} /ModDate (D:20260507202906+01'00') /CreationDate (D:2026) >>`));
    expect(r.files.complete).toBe(true);
    for (const date of ["(D:19700101000000Z)", "(D:99991231235959-14'00')", "(D:20261231235959+14'59')"]) {
      expect((await report(edited(`/Params << /Size ${XML_SIZE} >>`, `/Params << /Size ${XML_SIZE} /ModDate ${date} >>`))).files.complete).toBe(true);
    }
  });

  it('a cross-reference subsection header with spaces before its end of line (MuPDF reports a broken subsection)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const m = /\nxref\n0 (\d+)\n/.exec(t)!;
    const r = await report(latin1(t.replace(m[0], `\nxref\n0 ${m[1]}  \n`)));
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream /Index with a number left over (qpdf reports damage, pdf.js ignores it)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { xref: 'stream' })).toString('latin1');
    const size = /\/Type \/XRef \/Size (\d+)/.exec(t)![1];
    expect((await report(latin1(t.replace('/Type /XRef', `/Index [0 ${size}] /Type /XRef`)))).files.complete).toBe(true);
    const r = await report(latin1(t.replace('/Type /XRef', `/Index [0 ${size} 99] /Type /XRef`)));
    expect(r.files.complete).toBe(false);
  });

  it('a reference to an object number above 8388607 (MuPDF warns when it parses the object, as it parses a whole object stream)', async () => {
    expect((await report(invoiceDoc(FACTUR, { xref: 'stream', objects: [{ num: 40, body: '[3 0 R]' }] }))).files.complete).toBe(true);
    expect((await report(invoiceDoc(FACTUR, { xref: 'stream', objects: [{ num: 40, body: '[3 0 R 8388610 0 R]' }] }))).files.complete).toBe(false);
    // The boundary: 8388607 is the highest number MuPDF takes.
    expect((await report(invoiceDoc(FACTUR, { xref: 'stream', objects: [{ num: 40, body: '[3 0 R 8388607 0 R]' }] }))).files.complete).toBe(true);
    expect((await report(invoiceDoc(FACTUR, { xref: 'stream', objects: [{ num: 40, body: '[3 0 R 8388608 0 R]' }] }))).files.complete).toBe(false);
  });

  it('a reference with the generation 65535 (it marks a free entry)', async () => {
    expect((await report(doc({ objects: [{ num: 4, body: '[99 65534 R]' }] }))).files.complete).toBe(true);
    expect((await report(doc({ objects: [{ num: 4, body: '[99 65535 R]' }] }))).files.complete).toBe(false);
  });

  it('a reference with a generation above 65535, in a file without embedded files', async () => {
    expect((await report(doc({ objects: [{ num: 4, body: '[3 0 R]' }] }))).files.complete).toBe(true);
    const r = await report(doc({ objects: [{ num: 4, body: '[3 8388608 R]' }] }));
    expect(r.files.complete).toBe(false);
  });

  it('name-tree keys in byte order but not in the order of their text (qpdf compares the text)', async () => {
    const tree = `<< /Names [(b) ${specNum(0)} 0 R ${utf16Hex('a.xml')} ${specNum(1)} 0 R] >>`;
    const atts = [{ name: 'b', inNameTree: false }, { name: 'a.xml', f: utf16Hex('a.xml'), uf: utf16Hex('a.xml'), inNameTree: false }];
    const r = await report(attachmentDoc({ attachments: atts, noNames: true, catalog: ' /Names << /EmbeddedFiles 45 0 R >>', objects: [{ num: 45, body: tree }] }));
    expect(r.files.files.map((f) => f.name)).toEqual(['b', 'a.xml']);
    expect(r.files.complete).toBe(false);
  });
});

describe('parents, object 0 and white space in hex strings', () => {
  const edited = (from: string, to: string, objects: { num: number; body: string }[] = []): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects })).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    expect(body).toContain(from);
    return rebuildTable(body.replace(from, to));
  };

  it('a page whose /Parent is not its page tree node (MuPDF fixes it): complete (out of what complete says)', async () => {
    const r = await report(edited('/Type /Page /Parent 2 0 R', '/Type /Page /Parent 1 0 R'));
    expect(r.files.complete).toBe(true);
  });

  it('a page without /Parent (MuPDF fixes it): complete (out of what complete says)', async () => {
    const r = await report(edited('/Type /Page /Parent 2 0 R', '/Type /Page'));
    expect(r.files.complete).toBe(true);
  });

  it('two leaves whose /Limits overlap, though every key lies within its own (qpdf searches the wrong leaf)', async () => {
    const tree = (lo2: string): Uint8Array =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }, { name: 'c.xml', inNameTree: false }],
        noNames: true,
        catalog: ' /Names << /EmbeddedFiles 45 0 R >>',
        objects: [
          { num: 45, body: '<< /Kids [46 0 R 47 0 R] >>' },
          { num: 46, body: `<< /Limits [(a.xml) (a.xml)] /Names [(a.xml) ${specNum(0)} 0 R] >>` },
          { num: 47, body: `<< /Limits [${lo2} (c.xml)] /Names [(c.xml) ${specNum(1)} 0 R] >>` },
        ],
      });
    expect((await report(tree('(b)'))).files.complete).toBe(true);
    const r = await report(tree('(a)'));
    expect(r.files.complete).toBe(false);
  });
});

describe('rules reached on their own', () => {
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';

  it('an older trailer whose /Root names another object', async () => {
    const base = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const older = latin1(base.replace('/Root 1 0 R', '/Root 2 0 R'));
    const r = await report(appendUpdate(older, { objects: [{ num: 3, body: page }] }));
    expect(r.files.complete).toBe(false);
  });

  it('a catalog /AF that lists an object defined nowhere', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], noAF: true, catalog: ' /AF [20 0 R 39 0 R]' }));
    expect(r.files.complete).toBe(false);
  });
});

describe('cross-reference stream dictionaries, each rule on its own', () => {
  const xrefDoc = (): string => Buffer.from(invoiceDoc(FACTUR, { xref: 'stream' })).toString('latin1');

  it('a /Type other than /XRef', async () => {
    expect((await report(latin1(xrefDoc()))).files.complete).toBe(true);
    const r = await report(latin1(xrefDoc().replace('/Type /XRef', '/Type /XRaf')));
    expect(r.files.complete).toBe(false);
  });

  it('data said to be in another file (/F)', async () => {
    const r = await report(latin1(xrefDoc().replace('/Type /XRef', '/Type /XRef /F (x)')));
    expect(r.files.complete).toBe(false);
  });

  it('data three bytes longer than its entries (part of no row)', async () => {
    const t = xrefDoc();
    const m = /(\d+ 0 obj\n<< \/Type \/XRef [^]*?\/Length )(\d+)( >>\nstream\n)/.exec(t)!;
    const start = m.index + m[0].length;
    const rows = Buffer.from(inflateSync(Buffer.from(latin1(t).subarray(start, start + Number(m[2])))));
    const data = deflateSync(Buffer.concat([rows, Buffer.from([0, 0, 0])]));
    const r = await report(new Uint8Array(Buffer.concat([Buffer.from(t.slice(0, m.index) + m[1] + data.length + m[3], 'latin1'), data, Buffer.from(t.slice(start + Number(m[2])), 'latin1')])));
    expect(r.files.complete).toBe(false);
  });
});

describe('a reference with another generation than its object', () => {
  it('in an object nothing refers to (pdf.js reads null, pypdf warns)', async () => {
    expect((await report(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '[3 0 R]' }] }))).files.complete).toBe(true);
    const r = await report(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '[3 1 R]' }] }));
    expect(r.files.complete).toBe(false);
  });
});

describe('name trees, each rule on its own', () => {
  it('keys in the order of their text but not of their bytes (PDFDocEncoding 0xA1 before 0x80)', async () => {
    const tree = `<< /Names [(\\241) ${specNum(0)} 0 R (\\200) ${specNum(1)} 0 R] >>`;
    const atts = [{ name: '¡', f: '(\\241)', uf: '(\\241)', inNameTree: false }, { name: '•', f: '(\\200)', uf: '(\\200)', inNameTree: false }];
    const r = await report(attachmentDoc({ attachments: atts, noNames: true, catalog: ' /Names << /EmbeddedFiles 45 0 R >>', objects: [{ num: 45, body: tree }] }));
    expect(r.files.files.map((f) => f.name)).toEqual(['¡', '•']);
    expect(r.files.complete).toBe(false);
  });

  it('a name tree deeper than maxDepth', async () => {
    const objects: { num: number; body: string }[] = [{ num: 100, body: `<< /Limits [(a.xml) (a.xml)] /Names [(a.xml) ${specNum(0)} 0 R] >>` }];
    for (let d = 1; d <= 70; d += 1) objects.push({ num: 100 + d, body: `<< /Limits [(a.xml) (a.xml)] /Kids [${100 + d - 1} 0 R] >>` });
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false }], noNames: true, catalog: ' /Names << /EmbeddedFiles << /Kids [170 0 R] >> >>', objects }));
    expect(r.files.complete).toBe(false);
  });
});

describe('limits as text, and annotation actions', () => {
  it('a /Limits string with a control byte (qpdf compares the text and searches the wrong node)', async () => {
    const tree = (lo: string): Uint8Array =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }],
        noNames: true,
        catalog: ' /Names << /EmbeddedFiles 45 0 R >>',
        objects: [
          { num: 45, body: '<< /Kids [46 0 R] >>' },
          { num: 46, body: `<< /Limits [${lo} (a.xml)] /Names [(a.xml) ${specNum(0)} 0 R] >>` },
        ],
      });
    expect((await report(tree('(a.x)'))).files.complete).toBe(true);
    const r = await report(tree('(a.x\\033)'));
    expect(r.files.complete).toBe(false);
  });

  it('a link whose action has a /Type other than /Action (pdf.js warns): complete (out of what complete says)', async () => {
    const link = (type: string): Uint8Array => {
      const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
      const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
      return rebuildTable(body.replace('/Resources << >>', `/Resources << >> /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /Type ${type} /S /URI /URI (http://x) >> >>]`));
    };
    expect((await report(link('/Action'))).files.complete).toBe(true);
    const r = await report(link('/Actiox'));
    expect(r.files.complete).toBe(true);
  });

  it('a link whose action has no /S (pdf.js warns): complete (out of what complete says)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    const r = await report(rebuildTable(body.replace('/Resources << >>', '/Resources << >> /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /Type /Action /URI (http://x) >> >>]')));
    expect(r.files.complete).toBe(true);
  });
});

describe('more rules on their own', () => {
  it('a high limit that reaches over the first key of the next node', async () => {
    const tree = (hi: string): Uint8Array =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }, { name: 'b.xml', inNameTree: false }],
        noNames: true,
        catalog: ' /Names << /EmbeddedFiles 45 0 R >>',
        objects: [
          { num: 45, body: '<< /Kids [46 0 R 47 0 R] >>' },
          { num: 46, body: `<< /Limits [(a.xml) ${hi}] /Names [(a.xml) ${specNum(0)} 0 R] >>` },
          { num: 47, body: `<< /Limits [(b.xml) (b.xml)] /Names [(b.xml) ${specNum(1)} 0 R] >>` },
        ],
      });
    expect((await report(tree('(a.xml)'))).files.complete).toBe(true);
    const r = await report(tree('(c.xml)'));
    expect(r.files.complete).toBe(false);
  });

  it('a file name with a control character, the file listed in /AF only', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a\u0001.xml', f: '(a\\001.xml)', uf: '(a\\001.xml)', inNameTree: false }], noNames: true }));
    expect(r.files.complete).toBe(false);
  });
});

describe('page contents and outlines, as qpdf checks them', () => {
  const edited = (from: string, to: string, more: { num: number; body?: string; dict?: string; stream?: string }[] = []): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: more })).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    expect(body).toContain(from);
    return rebuildTable(body.replace(from, to));
  };

  it('page /Contents as a stream or an array of streams: complete', async () => {
    expect((await report(edited('/Resources << >>', '/Resources << >> /Contents 40 0 R', [{ num: 40, dict: '/X 1', stream: 'q Q' }]))).files.complete).toBe(true);
    expect((await report(edited('/Resources << >>', '/Resources << >> /Contents [40 0 R]', [{ num: 40, dict: '/X 1', stream: 'q Q' }]))).files.complete).toBe(true);
  });

  it('page /Contents that is neither a stream nor an array of streams (qpdf warns): complete (out of what complete says)', async () => {
    const r = await report(edited('/Resources << >>', '/Resources << >> /Contents 40 0 R', [{ num: 40, body: '<< /X 1 >>' }]));
    expect(r.files.complete).toBe(true);
  });

  it('an outline whose items loop (qpdf warns): complete (out of what complete says)', async () => {
    const items = [
      { num: 40, body: '<< /Type /Outlines /First 41 0 R /Last 41 0 R /Count 1 >>' },
      { num: 41, body: '<< /Title (a) /Parent 40 0 R /Next 41 0 R >>' },
    ];
    const r = await report(edited('/Type /Catalog', '/Type /Catalog /Outlines 40 0 R', items));
    expect(r.files.complete).toBe(true);
  });

  it('an outline item that is a stream (qpdf warns): complete (out of what complete says)', async () => {
    const items = [
      { num: 40, body: '<< /Type /Outlines /First 41 0 R /Last 41 0 R /Count 1 >>' },
      { num: 41, body: '<< /Title (a) /Parent 40 0 R /Next 42 0 R >>' },
    ];
    const t = Buffer.from(invoiceDoc(FACTUR, { objects: [...items, { num: 42, dict: '/N 3', stream: 'x' }] })).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    const r = await report(rebuildTable(body.replace('/Type /Catalog', '/Type /Catalog /Outlines 40 0 R')));
    expect(r.files.complete).toBe(true);
  });

  it('an outline without a loop: complete', async () => {
    const items = [
      { num: 40, body: '<< /Type /Outlines /First 41 0 R /Last 42 0 R /Count 2 >>' },
      { num: 41, body: '<< /Title (a) /Parent 40 0 R /Next 42 0 R >>' },
      { num: 42, body: '<< /Title (b) /Parent 40 0 R /Prev 41 0 R >>' },
    ];
    const r = await report(edited('/Type /Catalog', '/Type /Catalog /Outlines 40 0 R', items));
    expect(r.files.complete).toBe(true);
  });
});

describe('an object stream said to be in another file', () => {
  const withExtra = (extra?: string): Uint8Array =>
    doc({
      catalog: ' /Names << /EmbeddedFiles 10 0 R >>',
      objects: [{ num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'abc' }],
      objectStreams: [{ num: 60, extra, members: [{ num: 10, body: '<< /Names [(a.xml) 20 0 R] >>' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }] }],
    });

  it('without /F: complete', async () => {
    expect((await report(withExtra())).files.complete).toBe(true);
  });

  it.each(['/F (data.bin)', '/FFilter /FlateDecode', '/FDecodeParms null'])('with %s (pdf.js does not read the data)', async (extra) => {
    const r = await report(withExtra(extra));
    expect(r.files.complete).toBe(false);
  });
});

describe('a name-tree node met twice', () => {
  it('a kid listed twice (pdf.js reports a duplicate entry, qpdf repairs the tree)', async () => {
    const tree = (kids: string): Uint8Array =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', inNameTree: false }],
        noNames: true,
        catalog: ' /Names << /EmbeddedFiles 45 0 R >>',
        objects: [
          { num: 45, body: `<< /Kids [${kids}] >>` },
          { num: 46, body: `<< /Limits [(a.xml) (a.xml)] /Names [(a.xml) ${specNum(0)} 0 R] >>` },
        ],
      });
    expect((await report(tree('46 0 R'))).files.complete).toBe(true);
    const r = await report(tree('46 0 R 46 0 R'));
    expect(r.files.complete).toBe(false);
  });
});

describe('references in a file without embedded files', () => {
  it('a reference with another generation than its object (qpdf reports damage and rebuilds the file)', async () => {
    expect((await report(doc({ objects: [{ num: 4, body: '[3 0 R]' }] }))).files.complete).toBe(true);
    const r = await report(doc({ objects: [{ num: 4, body: '[3 9 R]' }] }));
    expect(r.files).toEqual({ files: [], complete: false });
  });

  it('a trailer /Root with another generation than the catalog (qpdf finds no catalog)', async () => {
    const r = await report(doc({ trailer: '/Root 1 1 R' }));
    expect(r.files.complete).toBe(false);
  });
});

describe('the entry for a cross-reference stream itself', () => {
  it('missing (qpdf warns)', async () => {
    const bytes = invoiceDoc(FACTUR, { xref: 'stream' });
    const num = Number(/(\d+) 0 obj\n<< \/Type \/XRef/.exec(Buffer.from(bytes).toString('latin1'))![1]);
    expect((await report(retypeXrefRow(bytes, num, 1))).files.complete).toBe(true);
    const r = await report(retypeXrefRow(bytes, num, 0));
    expect(r.files.complete).toBe(false);
  });
});

describe('an entry of an older section with another generation', () => {
  it('for an object an update defines again (qpdf reads every section and rebuilds the file)', async () => {
    const base = Buffer.from(invoiceDoc(FACTUR, { objects: [{ num: 40, body: '<< /A 1 >>' }] })).toString('latin1');
    const at = base.indexOf('\n40 0 obj') + 1;
    const entry = `${String(at).padStart(10, '0')} 00000 n `;
    expect(base).toContain(entry);
    const good = appendUpdate(latin1(base), { objects: [{ num: 40, body: '<< /A 2 >>' }] });
    expect((await report(good)).files.complete).toBe(true);
    const older = latin1(base.replace(entry, `${String(at).padStart(10, '0')} 00009 n `));
    const r = await report(appendUpdate(older, { objects: [{ num: 40, body: '<< /A 2 >>' }] }));
    expect(r.files.complete).toBe(false);
  });
});

describe('cross-reference subsections and object 0', () => {
  const t = (): string => Buffer.from(invoiceDoc(FACTUR)).toString('latin1');

  it('a table that lists object 0 as in use, defined in the file (MuPDF warns, pdf.js rebuilds the file)', async () => {
    const text = t();
    const body = text.slice(0, text.lastIndexOf('\nxref\n') + 1).replace('%\xe2\xe3\xcf\xd3\n', '%\xe2\xe3\xcf\xd3\n0 0 obj\n<< >>\nendobj\n');
    const rebuilt = Buffer.from(rebuildTable(body)).toString('latin1');
    const at = body.indexOf('\n0 0 obj') + 1;
    const r = await report(latin1(rebuilt.replace('0000000000 65535 f \n', `${String(at).padStart(10, '0')} 00000 n \n`)));
    expect(r.files.complete).toBe(false);
  });

  it('an update whose table has only one empty subsection that is not `0 0` (MuPDF reports a broken subsection)', async () => {
    const base = invoiceDoc(FACTUR);
    const text = Buffer.from(base).toString('latin1');
    const prev = Number(/startxref\n(\d+)/.exec(text.slice(text.lastIndexOf('startxref')))![1]);
    const size = /\/Size (\d+)/.exec(text.slice(text.lastIndexOf('trailer')))![1];
    const r = await report(latin1(`${text}xref\n5 0\ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${prev} >>\nstartxref\n${base.length}\n%%EOF\n`));
    expect(r.files.complete).toBe(false);
  });

  it('a blank line after xref', async () => {
    const r = await report(latin1(t().replace('\nxref\n', '\nxref\n\n')));
    expect(r.files.complete).toBe(false);
  });

  it('a table with an empty subsection after the others (MuPDF reports a broken subsection)', async () => {
    const text = t();
    const r = await report(latin1(text.replace('\ntrailer\n', '\n9 0\ntrailer\n')));
    expect(r.files.complete).toBe(false);
  });

  it('an update whose table has only the subsection `0 0`: complete (some producers write it with /XRefStm)', async () => {
    const base = invoiceDoc(FACTUR);
    const text = Buffer.from(base).toString('latin1');
    const prev = Number(/startxref\n(\d+)/.exec(text.slice(text.lastIndexOf('startxref')))![1]);
    const size = /\/Size (\d+)/.exec(text.slice(text.lastIndexOf('trailer')))![1];
    const r = await report(latin1(`${text}xref\n0 0\ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${prev} >>\nstartxref\n${base.length}\n%%EOF\n`));
    expect(r.files.complete).toBe(true);
  });

  it.each([
    ['an empty subsection between two others', (size: number) => `[0 1 1 0 1 ${size - 1}]`],
    ['an empty first subsection', (size: number) => `[0 0 0 ${size}]`],
  ])('a cross-reference stream /Index with %s (qpdf reports damage)', async (_name, index) => {
    const text = Buffer.from(invoiceDoc(FACTUR, { xref: 'stream' })).toString('latin1');
    const size = Number(/\/Type \/XRef \/Size (\d+)/.exec(text)![1]);
    const r = await report(latin1(text.replace('/Type /XRef', `/Index ${index(size)} /Type /XRef`)));
    expect(r.files.complete).toBe(false);
  });
});

describe('how the /EmbeddedFiles name tree is written', () => {
  const entry = `(a.xml) ${specNum(0)} 0 R`;
  const tree = (root: string, objects: { num: number; body: string }[] = []): Uint8Array =>
    attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false }], noNames: true, catalog: ` /Names << /EmbeddedFiles ${root} >>`, objects });

  it('a kid given by reference: complete', async () => {
    const r = await report(tree('<< /Kids [46 0 R] >>', [{ num: 46, body: `<< /Limits [(a.xml) (a.xml)] /Names [${entry}] >>` }]));
    expect(r.files.complete).toBe(true);
  });

  it('a kid written as a direct dictionary (qpdf converts it, and warns)', async () => {
    const r = await report(tree(`<< /Kids [<< /Limits [(a.xml) (a.xml)] /Names [${entry}] >>] >>`));
    expect(r.files.complete).toBe(false);
  });

  it('a file specification written directly in /Names: complete (every reader takes it as it is)', async () => {
    const r = await report(
      doc({
        catalog: '/Names << /EmbeddedFiles 10 0 R >>',
        objects: [
          { num: 10, body: '<< /Names [(a.xml) << /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>] >>' },
          { num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: '<a/>' },
        ],
      }),
    );
    expect(r.files.complete).toBe(true);
  });
});

describe('a file attachment annotation shows a file every reader must agree on', () => {
  const withAnnot = (fs: string): Uint8Array => {
    const t = Buffer.from(invoiceDoc(FACTUR)).toString('latin1');
    const body = t.slice(0, t.lastIndexOf('\nxref\n') + 1);
    return rebuildTable(body.replace('/Resources << >>', `/Resources << >> /Annots [<< /Type /Annot /Subtype /FileAttachment /Rect [0 0 1 1] /FS ${fs} >>]`));
  };

  it('its /FS is the invoice file specification: complete', async () => {
    const r = await report(withAnnot(`${specNum(0)} 0 R`));
    expect(r.files.complete).toBe(true);
  });

  it('its /FS has an empty /EF (pdf.js shows a file with no data, the library lists none)', async () => {
    const r = await report(withAnnot('<< /Type /Filespec /F (x) /UF (x) /EF << >> >>'));
    expect(r.files.complete).toBe(false);
  });
});

describe('an empty line before trailer', () => {
  const withEnd = (between: string, update = false): Uint8Array => {
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
    // The newest table: its last entry, then `between`, then trailer (no offset after it moves).
    const last = (bytes: Uint8Array): Uint8Array => {
      const text = Buffer.from(bytes).toString('latin1');
      const at = text.lastIndexOf(' \ntrailer\n') + 2;
      return latin1(`${text.slice(0, at)}${between}${text.slice(at)}`);
    };
    const base = last(invoiceDoc(FACTUR));
    return update ? last(appendUpdate(base, { objects: [{ num: 3, body: page }] })) : base;
  };

  it.each([
    ['LF', '\n'],
    ['CR LF', '\r\n'],
  ])('one empty line (%s), as pdf-lib writes: complete', async (_name, between) => {
    expect((await report(withEnd(between))).files.complete).toBe(true);
    expect((await report(withEnd(between, true))).files.complete).toBe(true);
  });

  it.each([
    ['two empty lines', '\n\n'],
    ['a line of spaces', '  \n'],
    ['a comment line', '%x\n'],
    ['an empty line ended by a CR alone', '\r'],
  ])('%s before trailer', async (_name, between) => {
    expect((await report(withEnd(between))).files.complete).toBe(false);
  });
});

describe('an empty embedded file', () => {
  it('has size 0, without the end of line before endstream: complete', async () => {
    const r = await report(
      doc({
        catalog: '/Names << /EmbeddedFiles << /Names [(a.xml) 20 0 R] >> >>',
        objects: [
          { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' },
          { num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: '' },
        ],
      }),
    );
    expect(r.files.complete).toBe(true);
    expect(r.files.files.map((f) => f.size)).toEqual([0]);
  });

  it('with /Length given by reference: size 0', async () => {
    const r = await report(
      doc({
        catalog: '/Names << /EmbeddedFiles << /Names [(a.xml) 20 0 R] >> >>',
        objects: [
          { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' },
          { num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', length: '22 0 R', stream: '' },
          { num: 22, body: '0' },
        ],
      }),
    );
    expect(r.files.complete).toBe(true);
    expect(r.files.files.map((f) => f.size)).toEqual([0]);
  });
});

describe('a file specification the name tree lists, with no stream', () => {
  it.each([
    ['an empty /EF', '<< >>'],
    ['an /EF whose /F is no stream', '<< /F 41 0 R >>'],
  ])('%s (every reader lists a file without data)', async (_name, ef) => {
    const r = await report(
      doc({
        catalog: '/Names << /EmbeddedFiles << /Names [(a.xml) 20 0 R] >> >>',
        objects: [
          { num: 20, body: `<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF ${ef} >>` },
          { num: 41, body: '<< /A 1 >>' },
        ],
      }),
    );
    expect(r.files.files).toEqual([]);
    expect(r.files.complete).toBe(false);
  });
});

describe('an /EmbeddedFiles entry or name-tree node that is not a dictionary', () => {
  const withTree = (tree: string, objects: { num: number; body: string }[] = []): Uint8Array =>
    doc({
      catalog: `/Names << /EmbeddedFiles ${tree} >>`,
      objects: [{ num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }, { num: 21, dict: '/Type /EmbeddedFile', stream: '<a/>' }, ...objects],
    });

  it('/EmbeddedFiles null: complete (no reader lists anything)', async () => {
    expect((await report(withTree('null'))).files.complete).toBe(true);
  });

  it.each([
    ['/EmbeddedFiles an integer (pypdf warns)', '5', []],
    ['a kid that is an integer (pypdf warns)', '<< /Kids [30 0 R 31 0 R] >>', [{ num: 30, body: '<< /Limits [(a.xml) (a.xml)] /Names [(a.xml) 20 0 R] >>' }, { num: 31, body: '7' }]],
    ['a kid that leads to nothing (pypdf warns)', '<< /Kids [30 0 R 33 0 R] >>', [{ num: 30, body: '<< /Limits [(a.xml) (a.xml)] /Names [(a.xml) 20 0 R] >>' }]],
  ])('%s', async (_name, tree, objects) => {
    expect((await report(withTree(tree, objects))).files.complete).toBe(false);
  });
});

describe('Flate data of the file structure that is not one whole zlib stream', () => {
  const objectStream = (cut: boolean): Uint8Array =>
    buildPdf({
      xref: 'stream',
      objects: [
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' },
        { num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: '<a/>' },
      ],
      objectStreams: [
        {
          num: 30,
          cut,
          members: [
            { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(a.xml) 20 0 R] >> >> >>' },
            { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
            { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' },
          ],
        },
      ],
    });

  it('an object stream whose data ends before its checksum (qpdf warns when it lists the files)', async () => {
    expect((await report(objectStream(false))).files.complete).toBe(true);
    const r = await report(objectStream(true));
    expect(r.files.files.map((f) => f.size)).toEqual([4]);
    expect(r.files.complete).toBe(false);
  });

  it('a cross-reference stream whose data ends before its checksum', async () => {
    const r = await report(doc({ xref: 'stream', cutXref: true, objects: [{ num: 4, body: '[3 0 R]' }] }));
    expect((await report(doc({ xref: 'stream', objects: [{ num: 4, body: '[3 0 R]' }] }))).files.complete).toBe(true);
    expect(r.files.complete).toBe(false);
  });
});

describe('a file specification /Desc', () => {
  const withDesc = (desc: string, objects: { num: number; body?: string; dict?: string; stream?: string }[] = []): Uint8Array =>
    doc({
      catalog: '/Names << /EmbeddedFiles << /Names [(a.xml) 20 0 R] >> >>',
      objects: [{ num: 20, body: `<< /Type /Filespec /F (a.xml) /UF (a.xml) /Desc ${desc} /EF << /F 21 0 R >> >>` }, { num: 21, dict: '/Type /EmbeddedFile', stream: '<a/>' }, ...objects],
    });

  it('a string: complete', async () => {
    expect((await report(withDesc('(the invoice)'))).files.complete).toBe(true);
  });

  it('a stream whose Flate data has no zlib header (pdf.js reads /Desc as it lists the files, and warns)', async () => {
    expect((await report(withDesc('40 0 R', [{ num: 40, dict: '/Filter /FlateDecode', stream: '<x/>' }]))).files.complete).toBe(false);
  });
});

describe('streams where the attachment list needs dictionaries', () => {
  it.each([
    ['a name-tree kid', '<< /Kids [30 0 R] >>', [{ num: 30, dict: '/Limits [(a.xml) (a.xml)] /Names [(a.xml) 20 0 R]', stream: 'x' }, { num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >> >>' }]],
    ['a file specification', '<< /Names [(a.xml) 20 0 R] >>', [{ num: 20, dict: '/Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 21 0 R >>', stream: 'x' }]],
    ['an /EF dictionary', '<< /Names [(a.xml) 20 0 R] >>', [{ num: 20, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF 22 0 R >>' }, { num: 22, dict: '/F 21 0 R', stream: 'x' }]],
  ])('%s that is a stream (pdf.js takes no stream for a dictionary)', async (_name, tree, objects) => {
    const r = await report(doc({ catalog: `/Names << /EmbeddedFiles ${tree} >>`, objects: [{ num: 21, dict: '/Type /EmbeddedFile', stream: '<a/>' }, ...objects] }));
    expect(r.files.complete).toBe(false);
  });
});
