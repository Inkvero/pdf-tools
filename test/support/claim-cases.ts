// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The cases of the PDF/A and PDF/UA claims read from the XMP packet, shared by the tests of the claim, of the shared
// handle and of merge. A claim is read only from a packet of the usual XMP form (src/xmp.ts); any other packet gives
// none.

import { PDFAID } from './claim-packets.ts';

export type Claim = null | { part: 1 | 2 | 3 | 4; conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null };

export const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
export const UAID = 'http://www.aiim.org/pdfua/ns/id/';
export const DC = 'http://purl.org/dc/elements/1.1/';
export const FX = 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#';
/** The binding of the usual prefix. */
export const A = `xmlns:pdfaid="${PDFAID}"`;

/** A packet around `body` (the content of rdf:RDF); `head` before x:xmpmeta, `rdfAttrs` on rdf:RDF. */
export const packet = (body: string, o: { head?: string; rdfAttrs?: string; tail?: string } = {}): string =>
  `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>${o.head ?? ''}<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}"${o.rdfAttrs ?? ''}>${body}</rdf:RDF></x:xmpmeta>${o.tail ?? ''}<?xpacket end="w"?>`;
/** A description about the document with `attrs` and content `inner`. */
export const desc = (attrs: string, inner = '', about = 'rdf:about=""'): string =>
  inner === '' ? `<rdf:Description ${about} ${attrs}/>` : `<rdf:Description ${about} ${attrs}>${inner}</rdf:Description>`;
/** One description about the document: a packet. */
export const one = (attrs: string, inner = ''): string => packet(desc(attrs, inner));
export const claim = (part: 1 | 2 | 3 | 4, conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null = null): Claim => ({ part, conformance });
/** Two rdf:RDF elements in one x:xmpmeta, with the contents `first` and `second`. */
export const twoRoots = (first: string, second: string): string =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${first}</rdf:RDF><rdf:RDF xmlns:rdf="${RDF}">${second}</rdf:RDF></x:xmpmeta>`;
/** The four properties of a Factur-X declaration, as child elements. */
export const INVOICE = '<fx:DocumentType>INVOICE</fx:DocumentType><fx:DocumentFileName>factur-x.xml</fx:DocumentFileName><fx:Version>1.0</fx:Version><fx:ConformanceLevel>EN 16931</fx:ConformanceLevel>';

export interface Case {
  name: string;
  /** The packet as text; written as UTF-8 unless `bytes` is given. */
  text: string;
  bytes?: Uint8Array;
  expected: Claim;
}

export const utf16 = (text: string, order: 'be' | 'le'): Uint8Array => {
  const le = Buffer.from(text.replace(/^\uFEFF/, ''), 'utf16le');
  return new Uint8Array(order === 'le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), le]) : Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]));
};

export const withBom = (text: string): Uint8Array => new Uint8Array(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
/** The packet as UTF-8 with its U+0001 turned into the byte 0xFF, which UTF-8 never has. */
export const badByte = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8').map((b) => (b === 0x01 ? 0xff : b)));

export const CASES: Case[] = [
  // ---- the two forms
  { name: 'reads part and conformance as attributes', text: one(`${A} pdfaid:part="2" pdfaid:conformance="B"`), expected: claim(2, 'B') },
  { name: 'reads part and conformance as elements', text: one(A, '<pdfaid:part>3</pdfaid:part><pdfaid:conformance>U</pdfaid:conformance>'), expected: claim(3, 'U') },
  { name: 'reads a part without conformance', text: one(`${A} pdfaid:part="1"`), expected: claim(1) },
  { name: 'reads the attribute form of part with the element form of conformance', text: one(`${A} pdfaid:part="2"`, '<pdfaid:conformance>A</pdfaid:conformance>'), expected: claim(2, 'A') },
  { name: 'reads part and conformance from two descriptions about the document', text: packet(desc(`${A} pdfaid:part="2"`) + desc(`${A} pdfaid:conformance="B"`)), expected: claim(2, 'B') },
  { name: 'reads the claim beside other schemas', text: packet(desc(`xmlns:dc="${DC}"`, '<dc:format>application/pdf</dc:format>') + desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`)), expected: claim(3, 'B') },
  { name: 'reads a conformance in lower case', text: one(`${A} pdfaid:part="2" pdfaid:conformance="b"`), expected: claim(2, 'B') },
  { name: 'reads conformance A', text: one(`${A} pdfaid:part="1" pdfaid:conformance="A"`), expected: claim(1, 'A') },
  { name: 'reads conformance U', text: one(`${A} pdfaid:part="2" pdfaid:conformance="U"`), expected: claim(2, 'U') },
  { name: 'reads conformance F', text: one(`${A} pdfaid:part="3" pdfaid:conformance="F"`), expected: claim(3, 'F') },
  { name: 'reads conformance E', text: one(`${A} pdfaid:part="4" pdfaid:conformance="E"`), expected: claim(4, 'E') },
  { name: 'reads an empty conformance as none', text: one(`${A} pdfaid:part="2" pdfaid:conformance=""`), expected: claim(2) },
  { name: 'reads a conformance of spaces as none', text: one(`${A} pdfaid:part="2" pdfaid:conformance="  "`), expected: claim(2) },
  { name: 'drops spaces around an attribute value', text: one(`${A} pdfaid:part=" 2 " pdfaid:conformance=" b "`), expected: claim(2, 'B') },
  { name: 'drops white space and line feeds around an element value', text: one(A, '<pdfaid:part>\n  2\n</pdfaid:part><pdfaid:conformance> u </pdfaid:conformance>'), expected: claim(2, 'U') },
  { name: 'reads a property element with xml:lang', text: one(A, '<pdfaid:part xml:lang="en">2</pdfaid:part>'), expected: claim(2) },
  { name: 'reads an attribute in single quotes', text: one(`${A} pdfaid:part='2' pdfaid:conformance='B'`), expected: claim(2, 'B') },
  { name: 'ignores other properties of the namespace', text: one(`${A} pdfaid:part="2" pdfaid:conformance="B" pdfaid:amd="2005"`), expected: claim(2, 'B') },

  // ---- values
  { name: 'gives no claim for part 5', text: one(`${A} pdfaid:part="5"`), expected: null },
  { name: 'gives no claim for part 0', text: one(`${A} pdfaid:part="0"`), expected: null },
  { name: 'gives no claim for a part of two digits', text: one(`${A} pdfaid:part="12"`), expected: null },
  { name: 'gives no claim for an empty part', text: one(`${A} pdfaid:part=""`), expected: null },
  { name: 'gives no claim for a part with space inside', text: one(`${A} pdfaid:part="2 3"`), expected: null },
  { name: 'gives no claim for conformance AB', text: one(`${A} pdfaid:part="2" pdfaid:conformance="AB"`), expected: null },
  { name: 'gives no claim for conformance Q', text: one(`${A} pdfaid:part="2" pdfaid:conformance="Q"`), expected: null },
  { name: 'gives no claim for a conformance whose upper case is two letters', text: one(`${A} pdfaid:part="2" pdfaid:conformance="ß"`), expected: null },
  { name: 'reads a character reference in an attribute value as the character', text: one(`${A} pdfaid:part="&#50;"`), expected: claim(2) },
  { name: 'reads a hexadecimal character reference in an element value', text: one(A, '<pdfaid:part>&#x33;</pdfaid:part><pdfaid:conformance>&#65;</pdfaid:conformance>'), expected: claim(3, 'A') },
  { name: 'gives no claim for a value holding an escaped less-than sign', text: one(A, '<pdfaid:part>2&lt;</pdfaid:part>'), expected: null },
  { name: 'gives no claim for a property name in another case', text: one(`${A} pdfaid:Part="2"`), expected: null },
  { name: 'gives no claim for a part with a raw tab in the attribute', text: one(`${A} pdfaid:part="\t2"`), expected: null },
  { name: 'gives no claim for a part with a raw line feed in the attribute', text: one(`${A} pdfaid:part="2\n"`), expected: null },
  { name: 'gives no claim for a part with a raw carriage return in the attribute', text: one(`${A} pdfaid:part="2\r"`), expected: null },
  { name: 'gives no claim for a part with a raw carriage return in the element', text: one(A, '<pdfaid:part>2\r\n</pdfaid:part>'), expected: null },
  { name: 'reads a part with a tab written as a reference in the attribute', text: one(`${A} pdfaid:part="&#9;2"`), expected: claim(2) },
  { name: 'reads a part with a raw line feed in the element', text: one(A, '<pdfaid:part>2\n</pdfaid:part>'), expected: claim(2) },
  { name: 'gives no claim for a value longer than the cap', text: one(A, `<pdfaid:part>2${' '.repeat(5000)}</pdfaid:part>`), expected: null },
  { name: 'gives no claim for another property of the namespace longer than the cap', text: one(`${A} pdfaid:part="2" pdfaid:amd="${'x'.repeat(4097)}"`), expected: null },
  { name: 'reads the claim beside a value of another namespace longer than the cap', text: one(`${A} pdfaid:part="2" xmlns:dc="${DC}" dc:description="${'x'.repeat(5000)}"`), expected: claim(2) },
  { name: 'reads an rdf:about of exactly 4 096 characters as written', text: packet(desc(`${A} pdfaid:part="2"`, '', `rdf:about="http://example.com/${'a'.repeat(4096 - 19)}"`)), expected: claim(2) },
  { name: 'gives no claim for an rdf:about of 4 097 characters as written, though shorter decoded', text: packet(desc(`${A} pdfaid:part="2"`, '', `rdf:about="http://example.com/${'a'.repeat(4097 - 19 - 5)}&#97;"`)), expected: null },
  { name: 'gives no claim for an rdf:resource of 4 097 characters as written, though shorter decoded', text: one(`${A} pdfaid:part="2" xmlns:dc="${DC}"`, `<dc:relation rdf:resource="http://example.com/${'a'.repeat(4097 - 19 - 5)}&#97;"/>`), expected: null },

  // ---- prefixes and namespaces
  { name: 'reads a claim under another prefix bound to the namespace', text: one(`xmlns:id="${PDFAID}" id:part="2" id:conformance="B"`), expected: claim(2, 'B') },
  { name: 'reads an element in the namespace by the default binding', text: one('', `<part xmlns="${PDFAID}">2</part>`), expected: claim(2) },
  { name: 'gives no claim for an unqualified attribute under a default binding', text: one(`xmlns="${PDFAID}" part="2"`), expected: null },
  { name: 'reads the binding made on rdf:RDF', text: packet(desc('pdfaid:part="2"'), { rdfAttrs: ` ${A}` }), expected: claim(2) },
  { name: 'reads the binding made on x:xmpmeta', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" ${A}><rdf:RDF xmlns:rdf="${RDF}">${desc('pdfaid:part="2"')}</rdf:RDF></x:xmpmeta>`, expected: claim(2) },
  { name: 'reads the binding made on the property element itself', text: one('', `<pdfaid:part ${A}>2</pdfaid:part>`), expected: claim(2) },
  { name: 'gives no claim for a prefix bound to another namespace in an inner scope', text: one(A, '<pdfaid:part xmlns:pdfaid="urn:example:other">2</pdfaid:part>'), expected: null },
  { name: 'reads a prefix bound to the namespace in an inner scope', text: one('xmlns:pdfaid="urn:example:other"', `<pdfaid:part ${A}>2</pdfaid:part>`), expected: claim(2) },
  { name: 'gives no claim for a prefix used before it is bound (on a later element)', text: packet(desc('', '<pdfaid:part>2</pdfaid:part>') + desc(A)), expected: null },
  { name: 'gives no claim for an unbound prefix beside a bound one', text: one(`xmlns:id="${PDFAID}" pdfaid:part="2"`), expected: null },
  { name: 'gives no claim for a namespace without its closing slash', text: one('xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id" pdfaid:part="2"'), expected: null },
  { name: 'gives no claim for a namespace in another case', text: one('xmlns:pdfaid="HTTP://www.aiim.org/pdfa/ns/id/" pdfaid:part="2"'), expected: null },
  { name: 'reads the real property after a foreign attribute that ends with the prefix (xa:part)', text: one(`${A} xmlns:xa="urn:example:a" xa:part="3" pdfaid:part="2"`), expected: claim(2) },
  { name: 'reads the real property before a foreign attribute that ends with the prefix', text: one(`${A} xmlns:xa="urn:example:a" pdfaid:part="2" xa:part="5"`), expected: claim(2) },
  { name: 'reads the real property beside xid:part of another namespace', text: one(`${A} xmlns:xid="urn:example:x" xid:part="4" pdfaid:part="1" xid:conformance="Q"`), expected: claim(1) },
  { name: 'gives no claim from a foreign xa:part alone', text: one(`${A} xmlns:xa="urn:example:a" xa:part="2"`), expected: null },
  { name: 'gives no claim from a longer prefix of another namespace that ends with the bound one', text: one(`xmlns:a="${PDFAID}" xmlns:pdfa="${DC}" pdfa:part="2" pdfa:conformance="B"`), expected: null },
  { name: 'gives no claim from a foreign element ending with the prefix', text: one(`${A} xmlns:xpdfaid="urn:example:a"`, '<xpdfaid:part>2</xpdfaid:part>'), expected: null },
  { name: 'reads two prefixes bound to the namespace with one value', text: one(`${A} xmlns:id="${PDFAID}" pdfaid:part="2" id:conformance="B"`), expected: claim(2, 'B') },

  // ---- comments, processing instructions, CDATA, text
  { name: 'gives no claim for a declaration in a comment only', text: packet(desc(A, '<dc:format xmlns:dc="http://purl.org/dc/elements/1.1/">application/pdf</dc:format>'), { head: '<!-- <pdfaid:part>2</pdfaid:part> -->' }), expected: null },
  { name: 'reads the real claim beside a comment before the root that states another', text: packet(desc(`${A} pdfaid:part="2"`), { head: `<!-- <rdf:Description ${A} pdfaid:part="4"/> -->` }), expected: claim(2) },
  { name: 'reads the real claim beside a comment after the root', text: packet(desc(`${A} pdfaid:part="2"`), { tail: '<!-- pdfaid:part="4" -->' }), expected: claim(2) },
  { name: 'gives no claim when a comment stands inside rdf:RDF, before the description', text: packet(`<!-- note -->${desc(`${A} pdfaid:part="2"`)}`), expected: null },
  { name: 'gives no claim when a comment stands inside the description, before the property', text: one(A, '<!-- note --><pdfaid:part>2</pdfaid:part>'), expected: null },
  { name: 'gives no claim when a processing instruction stands between two properties', text: one(A, '<pdfaid:part>2</pdfaid:part><?pi x?><pdfaid:conformance>B</pdfaid:conformance>'), expected: null },
  { name: 'gives no claim after a run of comments and processing instructions inside a description', text: one(A, '<!-- a -->\n <?pi?>\n<!-- b --> <pdfaid:part>3</pdfaid:part>'), expected: null },
  { name: 'reads the claim beside a comment between x:xmpmeta and rdf:RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"> <!-- note --> <rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF><?pi x?></x:xmpmeta>`, expected: claim(2) },
  { name: 'gives no claim for text beside a comment in x:xmpmeta', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><!-- note -->x<rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'gives no claim for text after a comment in a description', text: one(A, '<!-- note -->2<pdfaid:part>2</pdfaid:part>'), expected: null },
  { name: 'gives no claim for text between two comments in rdf:RDF', text: packet(`<!-- a -->x<!-- b -->${desc(`${A} pdfaid:part="2"`)}`), expected: null },
  { name: 'gives no claim when a processing instruction splits a property value', text: one(A, '<pdfaid:part>2<?pi?></pdfaid:part>'), expected: null },
  { name: 'gives no claim when a comment splits a property value', text: one(A, '<pdfaid:part>2<!-- x --></pdfaid:part>'), expected: null },
  { name: 'gives no claim for a declaration in a processing instruction', text: packet(desc(A), { head: '<?note pdfaid:part="2"?>' }), expected: null },
  { name: 'gives no claim when a processing instruction stands in a property', text: one(A, '<pdfaid:part><?x?>2</pdfaid:part>'), expected: null },
  { name: 'gives no claim for a value in a CDATA section', text: one(A, '<pdfaid:part><![CDATA[2]]></pdfaid:part>'), expected: null },
  { name: 'gives no claim when a CDATA section stands anywhere in the packet', text: one(`${A} pdfaid:part="2" xmlns:dc="${DC}"`, '<dc:format><![CDATA[application/pdf]]></dc:format>'), expected: null },
  { name: 'gives no claim for a declaration written as text of another property', text: one(`${A} xmlns:dc="${DC}"`, '<dc:format>pdfaid:part="2"</dc:format>'), expected: null },
  { name: 'gives no claim for escaped markup in text', text: one(`${A} xmlns:dc="${DC}"`, '<dc:format>&lt;pdfaid:part&gt;2&lt;/pdfaid:part&gt;</dc:format>'), expected: null },
  { name: 'gives no claim for a declaration in an attribute value of another property', text: one(`${A} xmlns:dc="${DC}" dc:format='pdfaid:part="2"'`), expected: null },

  // ---- one value per property
  { name: 'reads the same part from two descriptions', text: packet(desc(`${A} pdfaid:part="2"`) + desc(`${A} pdfaid:part="2" pdfaid:conformance="B"`)), expected: claim(2, 'B') },
  { name: 'gives no claim for two different parts in two descriptions', text: packet(desc(`${A} pdfaid:part="2"`) + desc(`${A} pdfaid:part="3"`)), expected: null },
  { name: 'gives no claim for an attribute and an element with different parts', text: one(`${A} pdfaid:part="2"`, '<pdfaid:part>3</pdfaid:part>'), expected: null },
  { name: 'reads an attribute and an element with the same part', text: one(`${A} pdfaid:part="2"`, '<pdfaid:part>2</pdfaid:part>'), expected: claim(2) },
  { name: 'gives no claim for two different conformances', text: packet(desc(`${A} pdfaid:part="2" pdfaid:conformance="A"`) + desc(`${A} pdfaid:conformance="B"`)), expected: null },
  { name: 'gives no claim for two values that differ only in white space', text: packet(desc(`${A} pdfaid:part="2"`) + desc(`${A} pdfaid:part=" 2"`)), expected: null },
  { name: 'gives no claim for part under two prefixes of the namespace on one element (one attribute twice)', text: one(`${A} xmlns:id="${PDFAID}" pdfaid:part="2" id:part="3"`), expected: null },
  { name: 'gives no claim for one value in two languages', text: packet(desc(A, '<pdfaid:part xml:lang="en">2</pdfaid:part>') + desc(A, '<pdfaid:part xml:lang="de">2</pdfaid:part>')), expected: null },
  { name: 'gives no claim for one value with and without a language', text: one(`${A} pdfaid:part="2"`, '<pdfaid:part xml:lang="en">2</pdfaid:part>'), expected: null },
  { name: 'reads one value twice in the language of its description', text: one(`${A} xml:lang="en" pdfaid:part="2"`, '<pdfaid:part>2</pdfaid:part>'), expected: claim(2) },
  { name: 'gives no claim for a language tag not of the plain form', text: one(A, '<pdfaid:part xml:lang="e n">2</pdfaid:part>'), expected: null },
  { name: 'gives no claim for a language tag written with a reference', text: one(A, '<pdfaid:part xml:lang="&#101;n">2</pdfaid:part>'), expected: null },
  { name: 'gives no claim for a namespace written only with a character reference', text: one(`xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id&#47;" pdfaid:part="2"`), expected: null },

  // ---- which descriptions count
  { name: 'reads a description with a non-empty rdf:about', text: packet(desc(`${A} pdfaid:part="2"`, '', 'rdf:about="uuid:6f0c1a2e-0000-4000-8000-000000000001"')), expected: claim(2) },
  { name: 'gives no claim for two different values in descriptions with different rdf:about', text: packet(desc(`${A} pdfaid:part="2"`) + desc(`${A} pdfaid:part="3"`, '', 'rdf:about="uuid:6f0c1a2e-0000-4000-8000-000000000001"')), expected: null },
  { name: 'gives no claim from a description whose rdf:about is a relative reference other than empty', text: packet(desc(`${A} pdfaid:part="2"`, '', 'rdf:about="doc"')), expected: null },
  { name: 'gives no claim from a description without rdf:about', text: packet(desc(`${A} pdfaid:part="2"`, '', '')), expected: null },
  { name: 'gives no claim from a description with rdf:ID', text: packet(desc(`${A} pdfaid:part="2"`, '', 'rdf:ID="d1"')), expected: null },
  { name: 'gives no claim from a description with rdf:nodeID', text: packet(desc(`${A} pdfaid:part="2"`, '', 'rdf:nodeID="n1"')), expected: null },
  { name: 'gives no claim from a description nested as the value of another property', text: one(`xmlns:dc="${DC}"`, `<dc:source><rdf:Description ${A} pdfaid:part="2"/></dc:source>`), expected: null },
  { name: 'reads the claim in the first of two rdf:RDF elements', text: twoRoots(desc(`${A} pdfaid:part="2"`), ''), expected: claim(2) },
  { name: 'reads the claim in the second of two rdf:RDF elements', text: twoRoots('', desc(`${A} pdfaid:part="2"`)), expected: claim(2) },
  { name: 'reads the claim stated with equal values in two rdf:RDF elements', text: twoRoots(desc(`${A} pdfaid:part="2" pdfaid:conformance="B"`), desc(`${A} pdfaid:part="2" pdfaid:conformance="B"`)), expected: claim(2, 'B') },
  { name: 'gives no claim for different values in two rdf:RDF elements', text: twoRoots(desc(`${A} pdfaid:part="2" pdfaid:conformance="B"`), desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`)), expected: null },
  { name: 'reads part and conformance from two rdf:RDF elements, one property in each', text: twoRoots(desc(`${A} pdfaid:part="2"`), desc(`${A} pdfaid:conformance="U"`)), expected: claim(2, 'U') },
  { name: 'reads the claim in the first rdf:RDF and the e-invoice in the second', text: twoRoots(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`), desc(`xmlns:fx="${FX}"`, INVOICE)), expected: claim(3, 'B') },
  { name: 'gives no claim when the second rdf:RDF holds only a comment', text: twoRoots(desc(`${A} pdfaid:part="2"`), '<!-- note -->'), expected: null },
  { name: 'reads the claim from eight rdf:RDF elements', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/">${`<rdf:RDF xmlns:rdf="${RDF}"></rdf:RDF>`.repeat(7)}<rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF></x:xmpmeta>`, expected: claim(2) },
  { name: 'gives no claim from nine rdf:RDF elements', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/">${`<rdf:RDF xmlns:rdf="${RDF}"></rdf:RDF>`.repeat(8)}<rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'gives no claim from an x:xmpmeta without rdf:RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" ${A}/>`, expected: null },
  { name: 'gives no claim when x:xmpmeta holds another element beside rdf:RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF><x:other/></x:xmpmeta>`, expected: null },
  { name: 'reads the claim from rdf:RDF as the root', text: `<rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF>`, expected: claim(2) },
  { name: 'gives no claim when the root is neither x:xmpmeta nor rdf:RDF', text: `<x:wrap xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} pdfaid:part="2"`)}</rdf:RDF></x:wrap>`, expected: null },
  { name: 'gives no claim from properties outside rdf:RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" ${A}><pdfaid:part>2</pdfaid:part><rdf:RDF xmlns:rdf="${RDF}"></rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'gives no claim from an attribute of rdf:RDF itself', text: packet(desc(''), { rdfAttrs: ` ${A} pdfaid:part="2"` }), expected: null },
  { name: 'gives no claim for a property element holding an element', text: one(A, '<pdfaid:part><rdf:Bag><rdf:li>2</rdf:li></rdf:Bag></pdfaid:part>'), expected: null },
  { name: 'gives no claim for a property element with rdf:parseType Resource', text: one(A, '<pdfaid:part rdf:parseType="Resource"><rdf:value>2</rdf:value></pdfaid:part>'), expected: null },
  { name: 'gives no claim for a property element with rdf:datatype', text: one(A, `<pdfaid:part rdf:datatype="http://www.w3.org/2001/XMLSchema#integer">2</pdfaid:part>`), expected: null },
  { name: 'gives no claim for an empty part element', text: one(A, '<pdfaid:part/>'), expected: null },
  { name: 'gives no claim for an empty conformance element tag', text: one(`${A} pdfaid:part="2"`, '<pdfaid:conformance/>'), expected: null },
  { name: 'reads an empty conformance element with an end tag as none', text: one(`${A} pdfaid:part="2"`, '<pdfaid:conformance></pdfaid:conformance>'), expected: claim(2) },
  { name: 'gives no claim when xml:base is set', text: one(`${A} xml:base="http://example.com/" pdfaid:part="2"`), expected: null },

  // ---- the packet as a whole
  { name: 'reads a packet in UTF-8 with a byte order mark', text: '', bytes: withBom(one(`${A} pdfaid:part="2" pdfaid:conformance="B"`)), expected: claim(2, 'B') },
  { name: 'reads a packet in UTF-16 big-endian with a byte order mark', text: '', bytes: utf16(one(`${A} pdfaid:part="2" pdfaid:conformance="B"`), 'be'), expected: claim(2, 'B') },
  { name: 'reads a packet in UTF-16 little-endian with a byte order mark', text: '', bytes: utf16(one(`${A} pdfaid:part="2" pdfaid:conformance="B"`), 'le'), expected: claim(2, 'B') },
  { name: 'reads a packet in UTF-16 whose XML declaration names UTF-16', text: '', bytes: utf16(`<?xml version="1.0" encoding="UTF-16"?>${one(`${A} pdfaid:part="3" pdfaid:conformance="U"`)}`, 'be'), expected: claim(3, 'U') },
  { name: 'gives no claim for a packet in UTF-16 whose XML declaration names UTF-8', text: '', bytes: utf16(`<?xml version="1.0" encoding="UTF-8"?>${one(`${A} pdfaid:part="2"`)}`, 'le'), expected: null },
  { name: 'gives no claim for a packet in UTF-16 with an odd number of bytes', text: '', bytes: new Uint8Array([...utf16(one(`${A} pdfaid:part="2"`), 'be'), 0x20]), expected: null },
  { name: 'gives no claim for a packet in UTF-16 with a lone surrogate', text: '', bytes: utf16(one(`${A} pdfaid:part="2" xmlns:dc="${DC}"`, '<dc:format>\ud800</dc:format>'), 'le'), expected: null },
  { name: 'gives no claim for a packet in UTF-16 without a byte order mark', text: '', bytes: utf16(one(`${A} pdfaid:part="2"`), 'le').subarray(2), expected: null },
  { name: 'gives no claim for a packet in UTF-16 with different values in two rdf:RDF elements', text: '', bytes: utf16(twoRoots(desc(`${A} pdfaid:part="2"`), desc(`${A} pdfaid:part="3"`)), 'be'), expected: null },
  { name: 'gives no claim for a packet that is not valid UTF-8', text: '', bytes: badByte(packet(desc(`${A} pdfaid:part="2"`), { head: '<!-- \u0001 -->' })), expected: null },
  { name: 'gives no claim for a packet with an unclosed element', text: one(`${A} pdfaid:part="2"`).replace('</rdf:RDF>', ''), expected: null },
  { name: 'gives no claim for a packet with a mismatched end tag', text: one(A, '<pdfaid:part>2</pdfaid:Part>'), expected: null },
  { name: 'gives no claim for a packet with a DOCTYPE', text: `<!DOCTYPE x:xmpmeta>${packet(desc(`${A} pdfaid:part="2"`)).replace(/^<\?xpacket[^>]*>/, '')}`, expected: null },
  { name: 'gives no claim for a packet with a raw ampersand', text: one(`${A} pdfaid:part="2" xmlns:dc="${DC}"`, '<dc:format>a & b</dc:format>'), expected: null },
  { name: 'gives no claim for a packet with an undefined entity', text: one(A, '<pdfaid:part>&two;</pdfaid:part>'), expected: null },
  { name: 'gives no claim for a packet with a repeated attribute', text: one(`${A} pdfaid:part="2" pdfaid:part="2"`), expected: null },
  { name: 'gives no claim in a packet that holds no identification', text: one(`xmlns:dc="${DC}"`, '<dc:format>application/pdf</dc:format>'), expected: null },
  { name: 'reads the claim beside an e-invoice declaration', text: packet(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`) + desc(`xmlns:fx="${FX}"`, INVOICE)), expected: claim(3, 'B') },
];


/** The PDF/UA part, read by the same rules (one digit from 1 to 9). */
export const UA = `xmlns:pdfuaid="${UAID}"`;
export const UA_CASES: { name: string; text: string; bytes?: Uint8Array; expected: number | null }[] = [
  { name: 'reads the part as an attribute', text: one(`${UA} pdfuaid:part="1"`), expected: 1 },
  { name: 'reads the part as an element', text: one(UA, '<pdfuaid:part>2</pdfuaid:part>'), expected: 2 },
  { name: 'reads part 9', text: one(`${UA} pdfuaid:part="9"`), expected: 9 },
  { name: 'gives no part of two digits', text: packet(desc(`${UA} pdfuaid:part="10"`)), expected: null },
  { name: 'gives no part for a declaration in a comment', text: packet(desc(UA), { head: '<!-- <pdfuaid:part>1</pdfuaid:part> -->' }), expected: null },
  { name: 'gives no part from a foreign prefix ending with the bound one', text: one(`${UA} xmlns:xpdfuaid="urn:example:a" xpdfuaid:part="1"`), expected: null },
  { name: 'gives no part for two different values', text: packet(desc(`${UA} pdfuaid:part="1"`) + desc(`${UA} pdfuaid:part="2"`)), expected: null },
  { name: 'gives no part for a packet that is not well-formed', text: one(`${UA} pdfuaid:part="1"`).replace('</rdf:RDF>', ''), expected: null },
  { name: 'gives no part from the PDF/A namespace', text: one(`${A} pdfaid:part="1"`), expected: null },
  { name: 'reads the part from a description with a non-empty rdf:about', text: packet(desc(`${UA} pdfuaid:part="1"`, '', 'rdf:about="uuid:6f0c1a2e-0000-4000-8000-000000000001"')), expected: 1 },
  { name: 'reads the part in the second of two rdf:RDF elements', text: twoRoots('', desc(`${UA} pdfuaid:part="1"`)), expected: 1 },
  { name: 'reads the part from a packet in UTF-16 with a byte order mark', text: '', bytes: utf16(one(`${UA} pdfuaid:part="1"`), 'le'), expected: 1 },
  { name: 'gives no part for different values in two rdf:RDF elements', text: twoRoots(desc(`${UA} pdfuaid:part="1"`), desc(`${UA} pdfuaid:part="2"`)), expected: null },
];


// ---- Statements outside the two forms read: a wanted name anywhere but as an attribute of a top-level description or
// its child element with a plain value gives no claim for that reading.

const D = `xmlns:dc="${DC}"`;
const B2 = 'pdfaid:part="2" pdfaid:conformance="B"';
/** A packet around `body`, with `rdfAttrs` on rdf:RDF and `before` inside x:xmpmeta before it. */
const around = (body: string, o: { rdfAttrs?: string; before?: string } = {}): string =>
  `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">${o.before ?? ''}<rdf:RDF xmlns:rdf="${RDF}"${o.rdfAttrs ?? ''}>${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
/** An rdf:RDF written inside another one, holding a description that claims PDF/A-2B. */
const nested = `<rdf:RDF>${desc(`${A} ${B2}`)}</rdf:RDF>`;
const OTHER = 'rdf:about="http://example.com/other"';

export const STATEMENTS: { name: string; text: string; expected: Claim }[] = [
  // An empty property element with rdf:resource: its property attributes are statements about that resource.
  { name: 'gives no claim for a part among the property attributes of a property element that points at the document', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation rdf:resource="" pdfaid:part="3"/>')), expected: null },
  { name: 'gives no claim for a part among the property attributes of a property element that points at another resource', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation rdf:resource="http://example.com/r" pdfaid:part="3"/>')), expected: null },
  { name: 'gives no claim for the same value among the property attributes of a property element with rdf:resource', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation rdf:resource="" pdfaid:part="2"/>')), expected: null },
  { name: 'gives no claim for a part among the property attributes of an rdf:li with rdf:resource', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation><rdf:Bag><rdf:li rdf:resource="" pdfaid:part="3"/></rdf:Bag></dc:relation>')), expected: null },
  { name: 'gives no claim for property attributes of another namespace beside rdf:resource', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation rdf:resource="http://example.com/r" dc:title="x"/>')), expected: null },
  // rdf:RDF is neither a node element nor a property element.
  { name: 'gives no claim for an rdf:RDF inside a property element', text: around(desc(D, `<dc:relation>${nested}</dc:relation>`)), expected: null },
  { name: 'gives no claim for an rdf:RDF directly inside rdf:RDF', text: around(nested), expected: null },
  { name: 'gives no claim for an rdf:RDF as a child of a description', text: around(desc(D, nested)), expected: null },
  { name: 'gives no claim for an x:xmpmeta with an rdf:RDF inside a property element', text: around(desc(D, `<dc:relation><x:xmpmeta xmlns:x="adobe:ns:meta/">${nested}</x:xmpmeta></dc:relation>`)), expected: null },
  { name: 'gives no claim for an rdf:RDF inside a property element beside a claim of the outer root', text: around(desc(`${A} ${D} ${B2}`, `<dc:relation>${nested}</dc:relation>`)), expected: null },
  { name: 'gives no claim for an rdf:RDF inside an element that is not RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><x:wrap><rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} ${B2}`)}</rdf:RDF></x:wrap></x:xmpmeta>`, expected: null },
  // rdf:RDF takes namespace bindings only.
  { name: 'gives no claim for a part as an attribute of rdf:RDF', text: around(desc(`${A} ${B2}`), { rdfAttrs: ` ${A} pdfaid:part="3"` }), expected: null },
  { name: 'gives no claim for an attribute of another namespace on rdf:RDF', text: around(desc(`${A} ${B2}`), { rdfAttrs: ` ${D} dc:source="x"` }), expected: null },
  { name: 'gives no claim for xml:lang on rdf:RDF', text: around(desc(`${A} ${B2}`), { rdfAttrs: ' xml:lang="en"' }), expected: null },
  // Outside every rdf:RDF.
  { name: 'gives no claim for a part on a description written outside rdf:RDF', text: around(desc(`${A} ${B2}`), { before: `<rdf:Description xmlns:rdf="${RDF}" rdf:about="" ${A} pdfaid:part="3"/>` }), expected: null },
  { name: 'gives no claim for a part as an element outside rdf:RDF', text: around(desc(`${A} ${B2}`), { before: `<pdfaid:part ${A}>3</pdfaid:part>` }), expected: null },
  // A wanted name in a node nested in a property, in a struct, or among the attributes of an empty property element.
  { name: 'gives no claim for a description about the document nested in a property element', text: around(desc(D, `<dc:relation>${desc(`${A} ${B2}`, '', OTHER)}</dc:relation>`)), expected: null },
  { name: 'gives no claim for a part on a node without rdf:about nested in a property element', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation><rdf:Description pdfaid:part="3"/></dc:relation>')), expected: null },
  { name: 'gives no claim for a part as an element of a struct of parseType Resource', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation rdf:parseType="Resource"><pdfaid:part>3</pdfaid:part></dc:relation>')), expected: null },
  { name: 'gives no claim for a part among the property attributes of an empty property element', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation pdfaid:part="3"/>')), expected: null },
  { name: 'gives no claim for a typed node named pdfaid:part', text: around(desc(`${A} ${B2}`) + `<pdfaid:part ${A} rdf:about="http://example.com/other"/>`), expected: null },
  { name: 'gives no claim for another property of the namespace as a struct', text: around(desc(`${A} ${D} ${B2}`, '<pdfaid:amd rdf:parseType="Resource"><dc:x>y</dc:x></pdfaid:amd>')), expected: null },
  // The same forms without a wanted name keep the claim.
  { name: 'reads the claim from two rdf:RDF in x:xmpmeta, each a root', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} ${B2}`)}</rdf:RDF><rdf:RDF xmlns:rdf="${RDF}">${desc(D, '<dc:format>application/pdf</dc:format>')}</rdf:RDF></x:xmpmeta>`, expected: claim(2, 'B') },
  { name: 'reads the claim beside a description with rdf:about nested in a property element', text: around(desc(`${A} ${D} ${B2}`, `<dc:relation>${desc('dc:title="t"', '', OTHER)}</dc:relation>`)), expected: claim(2, 'B') },
  { name: 'reads the claim beside a struct and an array', text: around(desc(`${A} ${D} ${B2}`, '<dc:a rdf:parseType="Resource"><dc:b>c</dc:b><rdf:value>v</rdf:value></dc:a><dc:d><rdf:Description dc:e="f"><dc:g>h</dc:g></rdf:Description></dc:d><dc:subject><rdf:Bag><rdf:li>x</rdf:li><rdf:li rdf:resource="http://example.com/y"/></rdf:Bag></dc:subject>')), expected: claim(2, 'B') },
  { name: 'reads the claim beside an empty property element with property attributes of another namespace', text: around(desc(`${A} ${D} ${B2}`, '<dc:relation dc:title="x"/>')), expected: claim(2, 'B') },
  { name: 'reads the claim beside another property of the namespace as a plain value', text: around(desc(`${A} ${B2}`, '<pdfaid:amd>2005</pdfaid:amd>')), expected: claim(2, 'B') },
];

// ---- The shapes of the two reviews at the earlier heads: each gives no claim, but for the control.

const SHAPE = (body: string, rdfAttrs = ''): string =>
  `<rdf:RDF xmlns:rdf="${RDF}" ${A} xmlns:dc="${DC}"${rdfAttrs}>${body}</rdf:RDF>`;

export const SHAPES: { name: string; text: string; expected: Claim }[] = [
  { name: 'the control', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="2" pdfaid:conformance="B"/>'), expected: claim(2, 'B') },
  { name: 'an attribute under a prefix beginning with xml', text: SHAPE(`<rdf:Description rdf:about="" xmlns:xmlp="${PDFAID}" xmlp:part="2" xmlp:conformance="B"/>`), expected: null },
  { name: 'a conformance under a prefix beginning with XML beside a part', text: SHAPE(`<rdf:Description rdf:about="" pdfaid:part="2" xmlns:XMLp="${PDFAID}" XMLp:conformance="A"/>`), expected: null },
  { name: 'rdf:about under a prefix beginning with xml', text: SHAPE(`<rdf:Description xmlns:xmlrdf="${RDF}" xmlrdf:about="" pdfaid:part="2"/>`), expected: null },
  { name: 'rdf:datatype on a property element holding a node', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="3"><dc:relation rdf:datatype="http://www.w3.org/2001/XMLSchema#string"><rdf:Description rdf:about="http://example.com/other"/></dc:relation></rdf:Description>'), expected: null },
  { name: 'rdf:datatype on a property element holding a node that claims', text: SHAPE('<rdf:Description rdf:about="http://example.com/x"><dc:relation rdf:datatype="http://www.w3.org/2001/XMLSchema#string"><rdf:Description rdf:about="" pdfaid:part="2" pdfaid:conformance="B"/></dc:relation></rdf:Description>'), expected: null },
  { name: 'rdf:datatype beside rdf:resource', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="3"><dc:relation rdf:datatype="http://www.w3.org/2001/XMLSchema#string" rdf:resource="http://example.com/other"/></rdf:Description>'), expected: null },
  { name: 'white space in a property element with rdf:resource', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="2"><dc:x rdf:resource="http://example.com/r"> </dc:x></rdf:Description>'), expected: null },
  { name: 'a line feed in a property element with property attributes', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="2"><dc:x dc:y="v">\n</dc:x></rdf:Description>'), expected: null },
  { name: 'a part among the property attributes beside rdf:resource', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="2" pdfaid:conformance="B"><dc:relation rdf:resource="" pdfaid:part="3"/></rdf:Description>'), expected: null },
  { name: 'an rdf:RDF nested in a property element', text: SHAPE('<rdf:Description rdf:about=""><dc:x><rdf:RDF><rdf:Description rdf:about="" pdfaid:part="2"/></rdf:RDF></dc:x></rdf:Description>'), expected: null },
  { name: 'a part as an attribute of rdf:RDF', text: SHAPE('<rdf:Description rdf:about="" pdfaid:part="2"/>', ' pdfaid:part="3"'), expected: null },
];

// ---- Fifty probes of the RDF/XML grammar, each with the claim of the usual XMP form.

const DCB = `xmlns:dc="${DC}"`;
const probe = (body: string, rdfAttrs = ''): string =>
  `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}" ${DCB}${rdfAttrs}>${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
const GOOD = `<rdf:Description rdf:about="" ${A} pdfaid:part="2" pdfaid:conformance="B"/>`;
const P2 = `rdf:about="" ${A} pdfaid:part="2"`;

/** `ua`: the PDF/UA part of the probe with the namespace renamed, where it is not the PDF/A part (no conformance read). */
export const PROBES: { name: string; text: string; expected: Claim; ua?: number }[] = [
  { name: 'plain attributes', text: probe(GOOD), expected: claim(2, 'B') },
  { name: 'attributes under a prefix beginning with xml', text: probe(`<rdf:Description rdf:about="" xmlns:xmlp="${PDFAID}" xmlp:part="2" xmlp:conformance="B"/>`), expected: null },
  { name: 'an attribute under a prefix beginning with XML', text: probe(`<rdf:Description rdf:about="" xmlns:XMLp="${PDFAID}" XMLp:part="3"/>`), expected: null },
  { name: 'attributes under a prefix beginning with xMl', text: probe(`<rdf:Description rdf:about="" xmlns:xMlp="${PDFAID}" xMlp:part="1" xMlp:conformance="A"/>`), expected: null },
  { name: 'a second value under a prefix beginning with xml', text: probe(`<rdf:Description ${P2} xmlns:xmlp="${PDFAID}" xmlp:part="3"/>`), expected: null },
  { name: 'an element under a prefix beginning with xml', text: probe(`<rdf:Description rdf:about="" xmlns:xmlp="${PDFAID}"><xmlp:part>2</xmlp:part></rdf:Description>`), expected: claim(2) },
  { name: 'rdf:about under a prefix beginning with xml', text: probe(`<rdf:Description xmlns:xmlrdf="${RDF}" xmlrdf:about="" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'rdf:resource under a prefix beginning with xml beside a part', text: probe(`<rdf:Description ${P2}><dc:relation xmlns:xmlrdf="${RDF}" xmlrdf:resource="" pdfaid:part="3"/></rdf:Description>`), expected: null },
  { name: 'white space in a property element with property attributes', text: probe(`<rdf:Description ${P2}><dc:x dc:y="v"> </dc:x></rdf:Description>`), expected: null },
  { name: 'white space in a property element with rdf:resource', text: probe(`<rdf:Description ${P2}><dc:x rdf:resource="http://example.com/r"> </dc:x></rdf:Description>`), expected: null },
  { name: 'a line feed in a property element with rdf:resource', text: probe(`<rdf:Description ${P2}><dc:x rdf:resource="http://example.com/r">\n</dc:x></rdf:Description>`), expected: null },
  { name: 'a part among the attributes of a property element with white space', text: probe(`<rdf:Description rdf:about="" ${A}><dc:x pdfaid:part="2"> </dc:x></rdf:Description>`), expected: null },
  { name: 'an empty property element with rdf:datatype', text: probe(`<rdf:Description ${P2}><dc:x rdf:datatype="http://www.w3.org/2001/XMLSchema#string"/></rdf:Description>`), expected: null },
  { name: 'rdf:datatype beside property attributes', text: probe(`<rdf:Description ${P2}><dc:x rdf:datatype="urn:t" dc:y="v"/></rdf:Description>`), expected: null },
  { name: 'a struct of parseType Resource with white space only', text: probe(`<rdf:Description ${P2}><dc:x rdf:parseType="Resource"> </dc:x></rdf:Description>`), expected: claim(2) },
  { name: 'a struct of parseType Resource with text', text: probe(`<rdf:Description ${P2}><dc:x rdf:parseType="Resource">t</dc:x></rdf:Description>`), expected: null },
  { name: 'rdf:li outside a container', text: probe(`<rdf:Description ${P2}><rdf:li>x</rdf:li></rdf:Description>`), expected: null },
  { name: 'a node in a property element with rdf:resource', text: probe(`<rdf:Description ${P2}><dc:x rdf:resource="http://example.com/u"><rdf:Description/></dc:x></rdf:Description>`), expected: null },
  { name: 'a description with rdf:about and rdf:nodeID', text: probe(`<rdf:Description rdf:about="" rdf:nodeID="b" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'a language tag not of the plain form on x:xmpmeta', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" xml:lang="e n"><rdf:RDF xmlns:rdf="${RDF}">${GOOD}</rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'xml:space and xml:id on a description', text: probe(`<rdf:Description rdf:about="" xml:space="preserve" xml:id="a" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'xml:foo on a description', text: probe(`<rdf:Description rdf:about="" xml:foo="x" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'an unqualified attribute beginning with xml', text: probe(`<rdf:Description rdf:about="" xmlfoo="x" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'a typed node rdf:Statement', text: probe(`<rdf:Statement ${P2}/>`), expected: null },
  { name: 'a property element named rdf:about', text: probe(`<rdf:Description ${P2}><rdf:about>x</rdf:about></rdf:Description>`), expected: null },
  { name: 'a property element named rdf:RDF', text: probe(`<rdf:Description ${P2}><rdf:RDF/></rdf:Description>`), expected: null },
  { name: 'the same part on a nested description with another rdf:about', text: probe(`<rdf:Description ${P2}><dc:x><rdf:Description rdf:about="http://example.com/s" pdfaid:part="2"/></dc:x></rdf:Description>`), expected: null },
  { name: 'a nested description with rdf:ID', text: probe(`<rdf:Description ${P2}><dc:x><rdf:Description rdf:ID="i" pdfaid:part="3"/></dc:x></rdf:Description>`), expected: null },
  { name: 'two property elements with the same rdf:ID', text: probe(`<rdf:Description ${P2}><dc:x rdf:ID="i">a</dc:x><dc:y rdf:ID="i">b</dc:y></rdf:Description>`), expected: null },
  { name: 'an element value with a leading byte order mark', text: probe(`<rdf:Description rdf:about="" ${A}><pdfaid:part>\uFEFF2</pdfaid:part></rdf:Description>`), expected: claim(2) },
  { name: 'an element value with a next-line character', text: probe(`<rdf:Description rdf:about="" ${A}><pdfaid:part>2\u0085</pdfaid:part></rdf:Description>`), expected: null },
  { name: 'an attribute value with a next-line reference', text: probe(`<rdf:Description rdf:about="" ${A} pdfaid:part="2&#x85;"/>`), expected: null },
  { name: 'a conformance of long s', text: probe(`<rdf:Description ${P2} pdfaid:conformance="\u017f"/>`), expected: null, ua: 2 },
  { name: 'a conformance of dotless i', text: probe(`<rdf:Description ${P2} pdfaid:conformance="\u0131"/>`), expected: null, ua: 2 },
  { name: 'a conformance of fullwidth b', text: probe(`<rdf:Description ${P2} pdfaid:conformance="\uff42"/>`), expected: null, ua: 2 },
  { name: 'an element value ending in carriage return and line feed references', text: probe(`<rdf:Description rdf:about="" ${A}><pdfaid:part>2&#13;&#10;</pdfaid:part></rdf:Description>`), expected: claim(2) },
  { name: 'rdf:about of a space written as a reference', text: probe(`<rdf:Description rdf:about="&#32;" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'an absolute rdf:about with a fragment', text: probe(`<rdf:Description rdf:about="http://e.com/#x" ${A} pdfaid:part="2"/>`), expected: claim(2) },
  { name: 'a part on x:xmpmeta', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" ${A} pdfaid:part="3"><rdf:RDF xmlns:rdf="${RDF}">${GOOD}</rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'a part under a prefix beginning with xml on x:xmpmeta', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" xmlns:xmlp="${PDFAID}" xmlp:part="3"><rdf:RDF xmlns:rdf="${RDF}">${GOOD}</rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'rdf:RDF as the root', text: `<rdf:RDF xmlns:rdf="${RDF}">${GOOD}</rdf:RDF>`, expected: claim(2, 'B') },
  { name: 'a description as the root', text: `<rdf:Description xmlns:rdf="${RDF}" ${P2}/>`, expected: null },
  { name: 'a description in x:xmpmeta outside rdf:RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description xmlns:rdf="${RDF}" ${P2}/></x:xmpmeta>`, expected: null },
  { name: 'a comment in a part element', text: probe(`<rdf:Description rdf:about="" ${A}><pdfaid:part>2<!--x--></pdfaid:part></rdf:Description>`), expected: null },
  { name: 'a bag about the document with a part', text: probe(`<rdf:Bag ${P2}><rdf:li>x</rdf:li></rdf:Bag>`), expected: null },
  { name: 'an alternative about the document with a part element', text: probe(`<rdf:Alt rdf:about="" ${A}><pdfaid:part>2</pdfaid:part></rdf:Alt>`), expected: null },
  { name: 'a property of parseType Literal', text: probe(`<rdf:Description ${P2}><dc:x rdf:parseType="Literal"><b/></dc:x></rdf:Description>`), expected: null },
  { name: 'rdf:type as an attribute', text: probe(`<rdf:Description rdf:about="" rdf:type="urn:t" ${A} pdfaid:part="2"/>`), expected: null },
  { name: 'rdf:value as a property of a top-level description', text: probe(`<rdf:Description ${P2}><rdf:value>x</rdf:value></rdf:Description>`), expected: null },
  { name: 'rdf:_1 as a property', text: probe(`<rdf:Description ${P2}><rdf:_1>x</rdf:_1></rdf:Description>`), expected: null },
];

// ---- The three constructs of real packets the usual form takes in, each beside its near miss.

const EXTENSION = 'xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#"';
/** An extension schema of the invoice namespace, its properties written as `property(name)`. */
const extension = (property: (name: string) => string): string =>
  `<rdf:Description rdf:about="" ${EXTENSION}><pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource"><pdfaSchema:schema>Factur-X PDFA Extension Schema</pdfaSchema:schema><pdfaSchema:namespaceURI>${FX}</pdfaSchema:namespaceURI><pdfaSchema:prefix>fx</pdfaSchema:prefix><pdfaSchema:property><rdf:Seq>${['DocumentFileName', 'DocumentType', 'Version', 'ConformanceLevel'].map(property).join('')}</rdf:Seq></pdfaSchema:property></rdf:li></rdf:Bag></pdfaExtension:schemas></rdf:Description>`;
const asStruct = (name: string): string =>
  `<rdf:li rdf:parseType="Resource"><pdfaProperty:name>${name}</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>${name} of the invoice</pdfaProperty:description></rdf:li>`;
const asAttributes = (name: string): string =>
  `<rdf:li pdfaProperty:name="${name}" pdfaProperty:valueType="Text" pdfaProperty:category="external" pdfaProperty:description="${name} of the invoice"/>`;
/** The four properties of a Factur-X declaration at `level`. */
const declaration = (level: string): string =>
  `<rdf:Description rdf:about="" xmlns:fx="${FX}"><fx:DocumentType>INVOICE</fx:DocumentType><fx:DocumentFileName>factur-x.xml</fx:DocumentFileName><fx:Version>1.0</fx:Version><fx:ConformanceLevel>${level}</fx:ConformanceLevel></rdf:Description>`;
const IDENTIFICATION = `<rdf:Description rdf:about="" ${A} pdfaid:part="3" pdfaid:conformance="B"/>`;
const meta = (...roots: string[]): string =>
  `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n${roots.map((r) => `<rdf:RDF xmlns:rdf="${RDF}">\n${r}\n</rdf:RDF>`).join('\n')}\n</x:xmpmeta>\n<?xpacket end="w"?>`;
const HISTORY = 'xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"';
/** An xmpMM:History whose one event is the node `node`. */
const history = (node: string): string => `<rdf:Description rdf:about="" ${HISTORY}><xmpMM:History><rdf:Seq><rdf:li>${node}</rdf:li></rdf:Seq></xmpMM:History></rdf:Description>`;
const EVENT = '<stEvt:action>converted</stEvt:action><stEvt:when>2014-01-01T10:00:00+01:00</stEvt:when><stEvt:softwareAgent>Example Converter 1.0</stEvt:softwareAgent>';

export interface Construct {
  name: string;
  text: string;
  pdfa: Claim;
  /** The e-invoice declaration's schema and conformance level, or null. */
  eInvoice: { schema: 'factur-x'; conformanceLevel: string } | null;
}

export const CONSTRUCTS: Construct[] = [
  // Several rdf:RDF side by side: the identification in the first, the declaration and its extension schema in the second.
  { name: 'two rdf:RDF, the identification in the first and the declaration in the second', text: meta(IDENTIFICATION, declaration('EXTENDED') + extension(asStruct)), pdfa: claim(3, 'B'), eInvoice: { schema: 'factur-x', conformanceLevel: 'EXTENDED' } },
  { name: 'two rdf:RDF, the declaration at EN 16931', text: meta(IDENTIFICATION, declaration('EN 16931') + extension(asStruct)), pdfa: claim(3, 'B'), eInvoice: { schema: 'factur-x', conformanceLevel: 'EN 16931' } },
  { name: 'three rdf:RDF, one property in each', text: meta(IDENTIFICATION, declaration('BASIC'), extension(asStruct)), pdfa: claim(3, 'B'), eInvoice: { schema: 'factur-x', conformanceLevel: 'BASIC' } },
  { name: 'near miss: two rdf:RDF with a comment inside the second', text: meta(IDENTIFICATION, `<!-- invoice -->${declaration('EXTENDED')}`), pdfa: null, eInvoice: null },
  { name: 'near miss: two rdf:RDF, the second with an attribute', text: meta(IDENTIFICATION, declaration('EXTENDED')).replace(/<rdf:RDF ([^>]*)>\n<rdf:Description rdf:about="" xmlns:fx/, `<rdf:RDF $1 xml:lang="en">\n<rdf:Description rdf:about="" xmlns:fx`), pdfa: null, eInvoice: null },
  { name: 'near miss: two rdf:RDF with text between them', text: meta(IDENTIFICATION, declaration('EXTENDED')).replace('</rdf:RDF>\n<rdf:RDF', '</rdf:RDF>x<rdf:RDF'), pdfa: null, eInvoice: null },
  // An array item that is a description about the document.
  { name: 'an xmpMM:History event that is a description about the document', text: meta(IDENTIFICATION + history(`<rdf:Description rdf:about="">${EVENT}</rdf:Description>`) + declaration('EN 16931')), pdfa: claim(3, 'B'), eInvoice: { schema: 'factur-x', conformanceLevel: 'EN 16931' } },
  { name: 'an xmpMM:History event that is a description with attributes about another resource', text: meta(IDENTIFICATION + history('<rdf:Description rdf:about="uuid:00000000-0000-4000-8000-000000000001" stEvt:action="converted"/>')), pdfa: claim(3, 'B'), eInvoice: null },
  { name: 'near miss: the event with rdf:ID', text: meta(IDENTIFICATION + history(`<rdf:Description rdf:ID="e1">${EVENT}</rdf:Description>`)), pdfa: null, eInvoice: null },
  { name: 'near miss: the event with a relative rdf:about', text: meta(IDENTIFICATION + history(`<rdf:Description rdf:about="event">${EVENT}</rdf:Description>`)), pdfa: null, eInvoice: null },
  { name: 'near miss: the event holding a part', text: meta(IDENTIFICATION + history(`<rdf:Description rdf:about="">${EVENT}<pdfaid:part ${A}>3</pdfaid:part></rdf:Description>`)), pdfa: null, eInvoice: null },
  { name: 'near miss: the event holding a declaration property', text: meta(IDENTIFICATION + history(`<rdf:Description rdf:about="" xmlns:fx="${FX}" fx:DocumentType="INVOICE"/>`) + declaration('EN 16931')), pdfa: claim(3, 'B'), eInvoice: null },
  { name: 'near miss: the event as a typed node', text: meta(IDENTIFICATION + history(`<stEvt:Event rdf:about="">${EVENT}</stEvt:Event>`)), pdfa: null, eInvoice: null },
  // Empty rdf:li elements with the extension schema's property attributes.
  { name: 'an extension schema whose properties are empty rdf:li with attributes', text: meta(IDENTIFICATION + declaration('EN 16931') + extension(asAttributes)), pdfa: claim(3, 'B'), eInvoice: { schema: 'factur-x', conformanceLevel: 'EN 16931' } },
  { name: 'near miss: an rdf:li with attributes holding white space', text: meta(IDENTIFICATION + declaration('EN 16931') + extension((n) => asAttributes(n).replace('/>', '> </rdf:li>'))), pdfa: null, eInvoice: null },
  { name: 'near miss: an rdf:li with attributes and rdf:resource', text: meta(IDENTIFICATION + declaration('EN 16931') + extension((n) => asAttributes(n).replace('/>', ' rdf:resource="http://example.com/p"/>'))), pdfa: null, eInvoice: null },
  { name: 'near miss: an rdf:li with an attribute of the identification namespace', text: meta(IDENTIFICATION + declaration('EN 16931') + extension((n) => asAttributes(n).replace('/>', ` ${A} pdfaid:part="3"/>`))), pdfa: null, eInvoice: { schema: 'factur-x', conformanceLevel: 'EN 16931' } },
  { name: 'near miss: an rdf:li with an attribute of the invoice namespace', text: meta(IDENTIFICATION + declaration('EN 16931') + extension((n) => asAttributes(n).replace('/>', ` xmlns:fx="${FX}" fx:Version="1.0"/>`))), pdfa: claim(3, 'B'), eInvoice: null },
  { name: 'near miss: an rdf:li with attributes and an unqualified one', text: meta(IDENTIFICATION + declaration('EN 16931') + extension((n) => asAttributes(n).replace('/>', ' name="x"/>'))), pdfa: null, eInvoice: null },
];
