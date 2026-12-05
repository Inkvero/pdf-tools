// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Documents with embedded files, and e-invoices (Factur-X, ZUGFeRD, XRechnung) as producers write them: a
// PDF/A-3 whose catalog lists the invoice XML in the /EmbeddedFiles name tree and in /AF, and whose XMP
// metadata declares the invoice in an extension schema. Every part can be changed or left out, for the tests
// of what the report says about files that are not what they claim.

import { doc, flate, type BuildOptions, type DocParts, type ObjectStream, type PdfObject } from './build.ts';

export const FACTUR_X = 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#';
export const ZUGFERD_2 = 'urn:zugferd:pdfa:CrossIndustryDocument:invoice:2p0#';
export const ZUGFERD_1 = 'urn:ferd:pdfa:CrossIndustryDocument:invoice:1p0#';
/** Order-X (orders, not invoices): not reported as an invoice declaration. */
export const ORDER_X = 'urn:factur-x:pdfa:CrossIndustryDocument:1p0#';

/** A small invoice XML, enough to have bytes that compress. */
export const INVOICE_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n<rsm:CrossIndustryInvoice xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100">' +
  '<rsm:ExchangedDocument><ram:ID xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100">INV-1</ram:ID>' +
  '</rsm:ExchangedDocument></rsm:CrossIndustryInvoice>\n';

export interface Attachment {
  /** The name: written as `/F` and `/UF` and as the name-tree key, unless those are given. */
  name: string;
  /** The `/F` value as PDF syntax (`{{text}}` for a string); `null` leaves it out. Default `{{name}}`. */
  f?: string | null;
  /** The `/UF` value as PDF syntax; `null` leaves it out. Default `{{name}}`. */
  uf?: string | null;
  /** The name-tree key as PDF syntax. Default `{{name}}`. */
  key?: string;
  /** `/AFRelationship`; `null` leaves it out. Default `Data`. */
  relationship?: string | null;
  /** The stream's `/Subtype` as a media type (`text/xml` is written `/text#2Fxml`); `null` leaves it out. */
  mediaType?: string | null;
  content?: string | Uint8Array;
  /** Store the data without compression. */
  plain?: boolean;
  /** The data as stored, instead of the content compressed (for broken data). */
  raw?: Uint8Array;
  /** Listed in the `/EmbeddedFiles` name tree (default true) and in the catalog's `/AF` (default true). */
  inNameTree?: boolean;
  inAF?: boolean;
  /** On a FileAttachment annotation of the page. */
  onAnnotation?: boolean;
  /** The `/EF` value as PDF syntax, instead of `<< /F s 0 R /UF s 0 R >>` (`$S` is the stream's number). */
  ef?: string;
  /** The generation number of the stream object (in its header and its cross-reference entry). */
  streamGen?: number;
  /** Write the stream's `/Length` as a reference to this object number (which holds the length). */
  lengthRef?: number;
  /** Further entries of the file specification and of the stream dictionary. */
  specExtra?: string;
  streamExtra?: string;
}

export interface AttachmentDocOptions {
  attachments: Attachment[];
  /** The XMP packet (text, written in UTF-8; or its bytes), or none. */
  xmp?: string | Uint8Array | null;
  /** File specifications, the name tree and the /AF array in an object stream (with a cross-reference stream). */
  objectStream?: boolean;
  xref?: 'table' | 'stream';
  encrypt?: BuildOptions['encrypt'];
  /** Extra catalog entries. */
  catalog?: string;
  /** Further objects. */
  objects?: PdfObject[];
  /** Leave out the catalog's /Names (the name tree is still written). */
  noNames?: boolean;
  /** Leave out the catalog's /AF. */
  noAF?: boolean;
  /** Bytes written before `%PDF-` (offsets are counted from the start of the file). */
  prefix?: string;
}

/** Object numbers used: 10 the name tree, 11 the /AF array, 12 the XMP, 20 + 2i the file spec, 21 + 2i its stream. */
export const specNum = (i: number): number => 20 + 2 * i;
export const streamNum = (i: number): number => 21 + 2 * i;

/** `text/xml` as a name: `/text#2Fxml`. */
export const mediaName = (type: string): string => `/${type.replace(/[^A-Za-z0-9.+-]/g, (c) => `#${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)}`;

export function attachmentDoc(o: AttachmentDocOptions): Uint8Array {
  const objects: PdfObject[] = [...(o.objects ?? [])];
  const inStream: { num: number; body: string }[] = [];
  const put = (num: number, body: string): void => {
    if (o.objectStream) inStream.push({ num, body });
    else objects.push({ num, body });
  };
  const treeItems: { sort: string; item: string }[] = [];
  const af: string[] = [];
  const annots: string[] = [];
  o.attachments.forEach((a, i) => {
    const s = streamNum(i);
    const sp = specNum(i);
    const f = a.f === undefined ? `{{${a.name}}}` : a.f;
    const uf = a.uf === undefined ? `{{${a.name}}}` : a.uf;
    const rel = a.relationship === undefined ? 'Data' : a.relationship;
    const ef = (a.ef ?? `<< /F ${s} 0 R /UF ${s} 0 R >>`).replaceAll('$S', String(s));
    const spec = `<< /Type /Filespec${f === null ? '' : ` /F ${f}`}${uf === null ? '' : ` /UF ${uf}`}${rel === null ? '' : ` /AFRelationship /${rel}`} /Desc {{attachment}} /EF ${ef}${a.specExtra ? ` ${a.specExtra}` : ''} >>`;
    put(sp, spec);
    const media = a.mediaType === undefined ? 'text/xml' : a.mediaType;
    const content = a.content ?? INVOICE_XML;
    const bytes = typeof content === 'string' ? new Uint8Array(Buffer.from(content, 'utf8')) : content;
    const data = a.raw ?? (a.plain ? bytes : flate(bytes));
    const filter = (a.raw || !a.plain) && !/\/Filter\b/.test(a.streamExtra ?? '') ? ' /Filter /FlateDecode' : '';
    objects.push({
      num: s,
      dict: `/Type /EmbeddedFile${media === null ? '' : ` /Subtype ${mediaName(media)}`} /Params << /Size ${bytes.length} >>${filter}${a.streamExtra ? ` ${a.streamExtra}` : ''}`,
      stream: data,
      ...(a.streamGen === undefined ? {} : { gen: a.streamGen }),
      ...(a.lengthRef === undefined ? {} : { length: `${a.lengthRef} 0 R` }),
    });
    if (a.lengthRef !== undefined) objects.push({ num: a.lengthRef, body: String(data.length) });
    if (a.inNameTree ?? true) treeItems.push({ sort: a.name, item: `${a.key ?? `{{${a.name}}}`} ${sp} 0 R` });
    if (a.inAF ?? true) af.push(`${sp} 0 R`);
    if (a.onAnnotation) annots.push(`<< /Type /Annot /Subtype /FileAttachment /Rect [10 10 30 30] /Contents {{file}} /FS ${sp} 0 R >>`);
  });
  // Name-tree keys are sorted by their bytes, as the format requires.
  treeItems.sort((x, y) => Buffer.compare(Buffer.from(x.sort, 'latin1'), Buffer.from(y.sort, 'latin1')));
  put(10, `<< /Names [${treeItems.map((t) => t.item).join(' ')}] >>`);
  put(11, `[${af.join(' ')}]`);
  let catalog = o.catalog ?? '';
  if (!o.noNames) catalog += ' /Names << /EmbeddedFiles 10 0 R >>';
  if (!o.noAF) catalog += ' /AF 11 0 R';
  if (o.xmp !== null && o.xmp !== undefined) {
    // Written in UTF-8, as producers write XMP.
    objects.push({ num: 12, dict: '/Type /Metadata /Subtype /XML', stream: typeof o.xmp === 'string' ? new Uint8Array(Buffer.from(o.xmp, 'utf8')) : o.xmp });
    catalog += ' /Metadata 12 0 R';
  }
  const parts: DocParts = {
    catalog,
    page: annots.length ? `/Annots [${annots.join(' ')}]` : '',
    objects,
    objectStreams: inStream.length ? [{ num: 60, members: inStream } satisfies ObjectStream] : [],
    xref: o.xref ?? (o.objectStream ? 'stream' : 'table'),
    encrypt: o.encrypt,
    prefix: o.prefix,
  };
  return doc(parts);
}

export interface XmpOptions {
  /** The namespace of the invoice properties, or none. */
  ns?: string | null;
  prefix?: string;
  /** Properties as elements (default) or as attributes of rdf:Description. */
  form?: 'element' | 'attribute';
  props?: Partial<Record<'DocumentType' | 'DocumentFileName' | 'Version' | 'ConformanceLevel', string>>;
  /** PDF/A part declared (default 3) and conformance (default B); `null` for none. */
  pdfa?: { part: number; conformance: string } | null;
  /** Further rdf:Description elements, as text. */
  extra?: string;
}

/** An XMP packet with a PDF/A identification and an invoice extension schema's properties. */
export function invoiceXmp(o: XmpOptions = {}): string {
  const ns = o.ns === undefined ? FACTUR_X : o.ns;
  const p = o.prefix ?? 'fx';
  const props = o.props ?? { DocumentType: 'INVOICE', DocumentFileName: 'factur-x.xml', Version: '1.0', ConformanceLevel: 'EN 16931' };
  const pdfa = o.pdfa === undefined ? { part: 3, conformance: 'B' } : o.pdfa;
  let invoice = '';
  if (ns !== null) {
    const entries = Object.entries(props);
    invoice =
      o.form === 'attribute'
        ? `<rdf:Description rdf:about="" xmlns:${p}="${ns}" ${entries.map(([k, v]) => `${p}:${k}="${v}"`).join(' ')}/>`
        : `<rdf:Description rdf:about="" xmlns:${p}="${ns}">\n${entries.map(([k, v]) => `   <${p}:${k}>${v}</${p}:${k}>`).join('\n')}\n  </rdf:Description>`;
  }
  const id = pdfa ? `<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"><pdfaid:part>${pdfa.part}</pdfaid:part><pdfaid:conformance>${pdfa.conformance}</pdfaid:conformance></rdf:Description>` : '';
  const schema =
    ns === null
      ? ''
      : `<rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">` +
        `<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource"><pdfaSchema:schema>Invoice PDFA Extension Schema</pdfaSchema:schema>` +
        `<pdfaSchema:namespaceURI>${ns}</pdfaSchema:namespaceURI><pdfaSchema:prefix>${p}</pdfaSchema:prefix><pdfaSchema:property><rdf:Seq>` +
        ['DocumentFileName', 'DocumentType', 'Version', 'ConformanceLevel']
          .map((n) => `<rdf:li rdf:parseType="Resource"><pdfaProperty:name>${n}</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>${n}</pdfaProperty:description></rdf:li>`)
          .join('') +
        `</rdf:Seq></pdfaSchema:property></rdf:li></rdf:Bag></pdfaExtension:schemas></rdf:Description>`;
  return (
    `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n  ` +
    [id, invoice, schema, o.extra ?? ''].filter(Boolean).join('\n  ') +
    `\n </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end="w"?>`
  );
}

/** The usual e-invoice of each kind: file name, XMP namespace and properties, relationship. */
export const INVOICE_KINDS = [
  {
    name: 'Factur-X',
    file: 'factur-x.xml',
    ns: FACTUR_X,
    schema: 'factur-x',
    relationship: 'Data',
    props: { DocumentType: 'INVOICE', DocumentFileName: 'factur-x.xml', Version: '1.0', ConformanceLevel: 'EN 16931' },
  },
  {
    name: 'ZUGFeRD 2.0',
    file: 'zugferd-invoice.xml',
    ns: ZUGFERD_2,
    schema: 'zugferd-2.0',
    relationship: 'Alternative',
    props: { DocumentType: 'INVOICE', DocumentFileName: 'zugferd-invoice.xml', Version: '2p0', ConformanceLevel: 'BASIC' },
  },
  {
    name: 'ZUGFeRD 1.0',
    file: 'ZUGFeRD-invoice.xml',
    ns: ZUGFERD_1,
    schema: 'zugferd-1.0',
    relationship: 'Alternative',
    props: { DocumentType: 'INVOICE', DocumentFileName: 'ZUGFeRD-invoice.xml', Version: '1.0', ConformanceLevel: 'COMFORT' },
  },
  {
    name: 'XRechnung in Factur-X',
    file: 'xrechnung.xml',
    ns: FACTUR_X,
    schema: 'factur-x',
    relationship: 'Source',
    props: { DocumentType: 'INVOICE', DocumentFileName: 'xrechnung.xml', Version: '1.0', ConformanceLevel: 'XRECHNUNG' },
  },
] as const;

/** An e-invoice of `kind`: one attachment, listed in the name tree and /AF, with its XMP declaration. */
export function invoiceDoc(kind: (typeof INVOICE_KINDS)[number], more: Partial<AttachmentDocOptions> = {}): Uint8Array {
  return attachmentDoc({
    attachments: [{ name: kind.file, relationship: kind.relationship }],
    xmp: invoiceXmp({ ns: kind.ns, prefix: kind.ns === FACTUR_X ? 'fx' : 'zf', props: { ...kind.props } }),
    ...more,
  });
}

/** `text` as a UTF-16BE hex string with a byte order mark. */
export const utf16Hex = (text: string): string => {
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i += 1) hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `<${hex}>`;
};
