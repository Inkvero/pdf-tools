// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The embedded files of a document and the e-invoice its XMP metadata declares: what readEmbeddedFiles
// reports, and when it says the report is complete.

import { open, type EInvoiceClaim, type EmbeddedFile, type EmbeddedFiles, type Inspection, type OpenOptions } from '../src/index.ts';
import { appendUpdate, doc, flate, latin1 } from './support/build.ts';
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

  it('in an encrypted file: names and data are decrypted', async () => {
    const r = await report(invoiceDoc(FACTUR, { encrypt: { user: 'u', owner: 'o' } }), { password: 'u' });
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('in an encrypted file, with the file specification in an object stream', async () => {
    const r = await report(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' }, objectStream: true }));
    expect(r.inspection.structure.objectStreams).toBe(true);
    expect(r.files).toEqual({ files: [file('factur-x.xml')], complete: true });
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

  it('an attachment only on a FileAttachment annotation', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', inNameTree: false, inAF: false, onAnnotation: true }], xmp: invoiceXmp() }));
    expect(r.inspection.active.embeddedFile).toBe(1);
    expect(r.files.files).toEqual([file('factur-x.xml', { inNameTree: false, inAssociatedFiles: false })]);
    expect(r.files.complete).toBe(true);
  });

  it('an attachment only in the name tree', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inAF: false }] }));
    expect(r.files.files).toEqual([file('a.xml', { inAssociatedFiles: false })]);
    expect(r.files.complete).toBe(true);
  });

  it('an attachment only in /AF', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false }] }));
    expect(r.files.files).toEqual([file('a.xml', { inNameTree: false })]);
    expect(r.files.complete).toBe(true);
  });

  it('a file specification no catalog entry leads to is listed too', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false, inAF: false }] }));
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
    const r = await report(attachmentDoc({ attachments: [{ name: 'a.xml', uf: null }, { name: 'b.xml', f: null }] }));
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

  it('a property nested in the value of another property is not the document\'s', async () => {
    const nested = `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:subject><rdf:Bag><rdf:li><fx:DocumentFileName>other.xml</fx:DocumentFileName></rdf:li></rdf:Bag></dc:subject></rdf:Description>`;
    expect((await report(xmpDoc(packet(nested)))).eInvoice).toBeNull();
    expect((await report(xmpDoc(packet(named('factur-x.xml') + nested)))).eInvoice).toEqual(only('factur-x.xml'));
  });

  it('a description about another resource is not the document\'s', async () => {
    const other = `<rdf:Description rdf:about="urn:example:other" xmlns:fx="${FACTUR_X}"><fx:DocumentFileName>other.xml</fx:DocumentFileName></rdf:Description>`;
    expect((await report(xmpDoc(packet(other)))).eInvoice).toBeNull();
    expect((await report(xmpDoc(packet(named('factur-x.xml') + other)))).eInvoice).toEqual(only('factur-x.xml'));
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

  it('a property inside an XML comment is not read', async () => {
    const extra = `<!-- <fx:DocumentFileName>evil.xml</fx:DocumentFileName> -->`;
    const r = await report(xmpDoc(invoiceXmp({ extra })));
    expect(r.eInvoice).toEqual(claim(FACTUR));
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
    const r = await report(doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML', stream: invoiceXmp() }] }));
    expect(r.files).toEqual({ files: [], complete: true });
    expect(r.eInvoice).toEqual(claim(FACTUR));
  });

  it('a metadata stream with a second definition: the one in force is read; the files are not affected', async () => {
    const updated = appendUpdate(invoiceDoc(FACTUR), { objects: [{ num: 12, dict: '/Type /Metadata /Subtype /XML', stream: invoiceXmp({ props: { DocumentFileName: 'other.xml' } }) }] });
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
    const started = performance.now();
    const r = await report(many(30, 10_000_000));
    expect(performance.now() - started).toBeLessThan(10_000);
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

describe('readings other readers make: trailers of an encrypted file', () => {
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>';
  const encrypted = (): Uint8Array => invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } });
  const trailerOf = (bytes: Uint8Array): { encrypt: string; id: string } => {
    const t = Buffer.from(bytes).toString('latin1');
    return { encrypt: /\/Encrypt (\d+ \d+ R)/.exec(t)![1], id: /\/ID (\[<[0-9a-f]+> <[0-9a-f]+>\])/.exec(t)![1] };
  };

  it('an update that repeats /Encrypt and /ID: complete', async () => {
    const base = encrypted();
    const { encrypt, id } = trailerOf(base);
    const r = await report(appendUpdate(base, { objects: [{ num: 3, body: page }], trailer: `/Encrypt ${encrypt} /ID ${id}` }));
    expect(r.files.files.map((f) => f.name)).toEqual(['factur-x.xml']);
    expect(r.files.complete).toBe(true);
  });

  it('an update whose trailer drops /Encrypt: other readers read the file as not encrypted', async () => {
    const base = encrypted();
    const { id } = trailerOf(base);
    const r = await report(appendUpdate(base, { objects: [{ num: 3, body: page }], trailer: `/ID ${id}` }));
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.files.complete).toBe(false);
  });

  it('an update whose trailer names another first /ID: another file key', async () => {
    const base = encrypted();
    const { encrypt } = trailerOf(base);
    const r = await report(appendUpdate(base, { objects: [{ num: 3, body: page }], trailer: `/Encrypt ${encrypt} /ID [<00112233445566778899aabbccddeeff> <00>]` }));
    expect(r.files.complete).toBe(false);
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

describe('readings other readers make: the encryption dictionary', () => {
  const encrypted = (): string => Buffer.from(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } })).toString('latin1');

  it('as written by the standard: complete', async () => {
    const r = await report(latin1(encrypted()));
    expect(r.files.complete).toBe(true);
  });

  it('a /U string of another length than the revision gives it (pdf.js and qpdf refuse the file)', async () => {
    const t = encrypted();
    const u = /\/U <([0-9a-f]+)>/.exec(t)!;
    expect(u[1]).toHaveLength(96);
    // Two bytes longer, and two spaces fewer in the same dictionary, so that no offset moves.
    const r = await report(latin1(t.replace(` ${u[0]} /OE`, `${u[0].slice(0, -1)}00>/OE`)));
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.files.complete).toBe(false);
  });

  it('a key /Length that is not the one of its version (pdf.js refuses the file)', async () => {
    const t = encrypted();
    expect(t).toContain('/V 5 /R 6 /Length 256');
    const r = await report(latin1(t.replace('/V 5 /R 6 /Length 256', '/V 5 /R 6 /Length 255')));
    expect(r.files.complete).toBe(false);
  });

  it('/StmF that is not a name', async () => {
    const t = encrypted();
    expect(t).toContain('/StmF /StdCF');
    const r = await report(latin1(t.replace('/StmF /StdCF', '/StmF (StdCF)')));
    expect(r.files.complete).toBe(false);
  });
});

describe('readings other readers make: crypt filters', () => {
  const enc = (extra?: string) => ({ user: '', owner: 'o', ...(extra ? { extra } : {}) });
  const one = (more: Partial<Attachment>, extra?: string): Uint8Array =>
    attachmentDoc({ attachments: [{ name: 'factur-x.xml', ...more }], xmp: invoiceXmp(), encrypt: enc(extra) });

  it('/EFF naming the same crypt filter as /StmF: complete', async () => {
    const r = await report(one({}, '/EFF /StdCF'));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(true);
  });

  it('/EFF /Identity: readers that ignore /EFF decrypt the data', async () => {
    const r = await report(one({ unencrypted: true }, '/EFF /Identity'));
    expect(r.files.files).toEqual([file('factur-x.xml')]);
    expect(r.files.complete).toBe(false);
  });

  it('/EFF naming a crypt filter /CF does not hold', async () => {
    const r = await report(one({}, '/EFF /Nope'));
    expect(r.files.complete).toBe(false);
  });

  it('a /Crypt filter naming /Identity on the stream', async () => {
    const r = await report(one({ unencrypted: true, plain: true, streamExtra: '/Filter /Crypt /DecodeParms << /Name /Identity >>' }));
    expect(r.files.complete).toBe(false);
  });

  it('a /Crypt filter in an array', async () => {
    const r = await report(one({ unencrypted: true, plain: true, streamExtra: '/Filter [/Crypt] /DecodeParms [<< /Name /Identity >>]' }));
    expect(r.files.complete).toBe(false);
  });

  it('a /Crypt filter in a file that is not encrypted', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml', plain: true, streamExtra: '/Filter /Crypt' }], xmp: invoiceXmp() }));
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

describe('readings other readers make: ASCIIHex data', () => {
  const hex = Buffer.from(INVOICE_XML).toString('hex');
  const ahx = (data: string): Uint8Array =>
    attachmentDoc({ attachments: [{ name: 'factur-x.xml', plain: true, raw: latin1(data), streamExtra: '/Filter /ASCIIHexDecode' }] });

  it('an even number of digits: complete', async () => {
    const r = await report(ahx(`${hex}>`));
    expect(r.files.files[0].size).toBe(XML_SIZE);
    expect(r.files.complete).toBe(true);
  });

  it('an odd number of digits: readers keep or drop the last half byte', async () => {
    const r = await report(ahx(`${hex}3>`));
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

  it('a first /ID with a character that is not a hex digit (qpdf refuses it)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } })).toString('latin1');
    const r = await report(latin1(t.replace('/ID [<', '/ID [<z')));
    expect(r.files.complete).toBe(false);
  });

  it('a second /ID with a character that is not a hex digit (qpdf refuses the /ID)', async () => {
    const t = Buffer.from(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } })).toString('latin1');
    const id = /\/ID \[<([0-9a-f]+)> <([0-9a-f]+)>\]/.exec(t)!;
    const r = await report(latin1(t.replace(id[0], `/ID [<${id[1]}> <z${id[2]}>]`)));
    expect(r.files.complete).toBe(false);
  });

  it('an encryption version that does not go with its revision', async () => {
    const r = await report(edit(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } }), '/V 5 /R 6', '/V 4 /R 6'));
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
  const encrypted = (): string => Buffer.from(invoiceDoc(FACTUR, { encrypt: { user: '', owner: 'o' } })).toString('latin1');
  const enc = (t: string): string => /\/Encrypt (\d+ \d+ R)/.exec(t)![0];
  const id = (t: string): RegExpExecArray => /\/ID \[(<[0-9a-f]+>) (<[0-9a-f]+>)\]/.exec(t)!;

  it('a trailer that repeats /Encrypt', async () => {
    const t = encrypted();
    const r = await report(latin1(t.replace(enc(t), `${enc(t)} ${enc(t)}`)));
    expect(r.files.complete).toBe(false);
  });

  it('a trailer that repeats /ID', async () => {
    const t = encrypted();
    const r = await report(latin1(t.replace(id(t)[0], `${id(t)[0]} ${id(t)[0]}`)));
    expect(r.files.complete).toBe(false);
  });

  it('a trailer /Root with another generation than the catalog (a file without attachments)', async () => {
    const r = await report(doc({ trailer: '/Root 1 1 R' }));
    expect(r.files.files).toEqual([]);
    expect(r.files.complete).toBe(false);
  });

  it('an /ID of one string', async () => {
    const t = encrypted();
    const r = await report(latin1(t.replace(id(t)[0], `/ID [${id(t)[1]}]`)));
    expect(r.files.complete).toBe(false);
  });

  it('a name with a UTF-16LE byte order mark and no NUL after it', async () => {
    const r = await report(attachmentDoc({ attachments: [{ name: 'x', f: '<FFFE2D4E8765>', uf: '<FFFE2D4E8765>', inNameTree: false }] }));
    expect(r.files.files).toHaveLength(1);
    expect(r.files.complete).toBe(false);
  });

  it('an XMP packet with two rdf:RDF elements gives no declaration', async () => {
    const extra = '</rdf:RDF><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">';
    const r = await report(attachmentDoc({ attachments: [{ name: 'factur-x.xml' }], xmp: invoiceXmp({ extra }) }));
    expect(r.eInvoice).toBeNull();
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
