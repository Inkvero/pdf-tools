// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The PDF/A and PDF/UA claims read from the structure of the XMP packet, case by case. A claim is read only when
// the packet is well-formed UTF-8 XML with no CDATA section and states `part` (and for PDF/A `conformance`) in the
// identification namespace, by the binding in scope, as an attribute of an rdf:Description with rdf:about or as its
// child element with a plain value, in any of its rdf:RDF elements; each property with one value in the packet. A
// declaration in a comment, a processing instruction, CDATA or text, or under a prefix bound to another namespace,
// is no claim; anything uncertain is no claim.

import { inspect, merge } from '../src/index.ts';
import { pdfaClaim, pdfuaClaim } from '../src/pdfa.ts';
import { eInvoiceClaim, XmpPacket } from '../src/xmp.ts';
import { claimFileOf, PDFAID } from './support/claim-packets.ts';
import { pdfaInvoice } from './support/pdfa.ts';

type Claim = null | { part: 1 | 2 | 3 | 4; conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null };

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const UAID = 'http://www.aiim.org/pdfua/ns/id/';
const DC = 'http://purl.org/dc/elements/1.1/';
const FX = 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#';
/** The binding of the usual prefix. */
const A = `xmlns:pdfaid="${PDFAID}"`;

/** A packet around `body` (the content of rdf:RDF); `head` before x:xmpmeta, `rdfAttrs` on rdf:RDF. */
const packet = (body: string, o: { head?: string; rdfAttrs?: string; tail?: string } = {}): string =>
  `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>${o.head ?? ''}<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}"${o.rdfAttrs ?? ''}>${body}</rdf:RDF></x:xmpmeta>${o.tail ?? ''}<?xpacket end="w"?>`;
/** A description about the document with `attrs` and content `inner`. */
const desc = (attrs: string, inner = '', about = 'rdf:about=""'): string =>
  inner === '' ? `<rdf:Description ${about} ${attrs}/>` : `<rdf:Description ${about} ${attrs}>${inner}</rdf:Description>`;
/** One description about the document: a packet. */
const one = (attrs: string, inner = ''): string => packet(desc(attrs, inner));
const claim = (part: 1 | 2 | 3 | 4, conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null = null): Claim => ({ part, conformance });
/** Two rdf:RDF elements in one x:xmpmeta, with the contents `first` and `second`. */
const twoRoots = (first: string, second: string): string =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${first}</rdf:RDF><rdf:RDF xmlns:rdf="${RDF}">${second}</rdf:RDF></x:xmpmeta>`;
/** The four properties of a Factur-X declaration, as child elements. */
const INVOICE = '<fx:DocumentType>INVOICE</fx:DocumentType><fx:DocumentFileName>factur-x.xml</fx:DocumentFileName><fx:Version>1.0</fx:Version><fx:ConformanceLevel>EN 16931</fx:ConformanceLevel>';

interface Case {
  name: string;
  /** The packet as text; written as UTF-8 unless `bytes` is given. */
  text: string;
  bytes?: Uint8Array;
  expected: Claim;
}

const utf16 = (text: string, order: 'be' | 'le'): Uint8Array => {
  const le = Buffer.from(text.replace(/^\uFEFF/, ''), 'utf16le');
  return new Uint8Array(order === 'le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), le]) : Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]));
};

const withBom = (text: string): Uint8Array => new Uint8Array(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]));
/** The packet as UTF-8 with its U+0001 turned into the byte 0xFF, which UTF-8 never has. */
const badByte = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8').map((b) => (b === 0x01 ? 0xff : b)));

const CASES: Case[] = [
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
  { name: 'gives no claim for a part with a raw carriage return in the element', text: one(A, '<pdfaid:part>2\r\n</pdfaid:part>'), expected: null },
  { name: 'gives no claim for a value longer than the cap', text: one(A, `<pdfaid:part>2${' '.repeat(5000)}</pdfaid:part>`), expected: null },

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
  { name: 'reads the claim when a comment stands inside rdf:RDF, before the description', text: packet(`<!-- note -->${desc(`${A} pdfaid:part="2"`)}`), expected: claim(2) },
  { name: 'reads the claim when a comment stands inside the description, before the property', text: one(A, '<!-- note --><pdfaid:part>2</pdfaid:part>'), expected: claim(2) },
  { name: 'reads the claim when a processing instruction stands between two properties', text: one(A, '<pdfaid:part>2</pdfaid:part><?pi x?><pdfaid:conformance>B</pdfaid:conformance>'), expected: claim(2, 'B') },
  { name: 'reads the claim after a run of comments and processing instructions with white space between them', text: one(A, '<!-- a -->\n <?pi?>\n<!-- b --> <pdfaid:part>3</pdfaid:part>'), expected: claim(3) },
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
  { name: 'reads the claim when the second rdf:RDF holds only a comment', text: twoRoots(desc(`${A} pdfaid:part="2"`), '<!-- note -->'), expected: claim(2) },
  { name: 'gives no claim from properties outside rdf:RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/" ${A}><pdfaid:part>2</pdfaid:part><rdf:RDF xmlns:rdf="${RDF}"></rdf:RDF></x:xmpmeta>`, expected: null },
  { name: 'gives no claim from an attribute of rdf:RDF itself', text: packet(desc(''), { rdfAttrs: ` ${A} pdfaid:part="2"` }), expected: null },
  { name: 'gives no claim for a property element holding an element', text: one(A, '<pdfaid:part><rdf:Bag><rdf:li>2</rdf:li></rdf:Bag></pdfaid:part>'), expected: null },
  { name: 'gives no claim for a property element with rdf:parseType Resource', text: one(A, '<pdfaid:part rdf:parseType="Resource"><rdf:value>2</rdf:value></pdfaid:part>'), expected: null },
  { name: 'gives no claim for a property element with rdf:datatype', text: one(A, `<pdfaid:part rdf:datatype="http://www.w3.org/2001/XMLSchema#integer">2</pdfaid:part>`), expected: null },
  { name: 'gives no claim for an empty property element', text: one(A, '<pdfaid:part/>'), expected: null },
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

const bytesOf = (c: Case): Uint8Array => c.bytes ?? new Uint8Array(Buffer.from(c.text, 'utf8'));

describe('the PDF/A claim read from the structure of the XMP packet', () => {
  it('has a table of at least 80 cases, each with its own name', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(80);
    expect(new Set(CASES.map((c) => c.name)).size).toBe(CASES.length);
  });

  for (const c of CASES) {
    it(c.name, async () => {
      expect((await inspect(claimFileOf(bytesOf(c)))).pdfa).toEqual(c.expected);
    });
  }
});

/** The PDF/UA part, read by the same rules (one digit from 1 to 9). */
const UA = `xmlns:pdfuaid="${UAID}"`;
const UA_CASES: { name: string; text: string; bytes?: Uint8Array; expected: number | null }[] = [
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

describe('the PDF/UA part read from the structure of the XMP packet', () => {
  const run = <T>(g: Generator<void, T, void>): T => {
    for (;;) {
      const s = g.next();
      if (s.done) return s.value;
    }
  };
  for (const c of UA_CASES) {
    it(c.name, () => {
      expect(run(pdfuaClaim(c.bytes ?? new Uint8Array(Buffer.from(c.text, 'utf8')), () => {}))).toBe(c.expected);
    });
  }
});

const drive = <T>(g: Generator<void, T, void>): T => {
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};
const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));

describe('the e-invoice declaration keeps its own rules beside the identification', () => {
  const fx = desc(`xmlns:fx="${FX}"`, INVOICE);
  it('reads the declaration in one rdf:RDF about the document', () => {
    expect(drive(eInvoiceClaim(utf8(packet(fx)), () => {}))?.schema).toBe('factur-x');
  });
  it('gives no declaration in a packet with two rdf:RDF elements', () => {
    expect(drive(eInvoiceClaim(utf8(twoRoots(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`), fx)), () => {}))).toBeNull();
  });
  it('gives no declaration from a packet in UTF-16, which it does not read, beside a PDF/A claim it does', () => {
    const bytes = utf16(packet(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`) + fx), 'be');
    expect(drive(eInvoiceClaim(bytes, () => {}))).toBeNull();
    expect(drive(pdfaClaim(bytes, () => {}))).toEqual(claim(3, 'B'));
  });
    it('gives no declaration when a comment stands inside rdf:RDF, where the identification reads its claim', () => {
    const bytes = utf8(packet(`<!-- note -->${desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`)}${fx}`));
    expect(drive(eInvoiceClaim(bytes, () => {}))).toBeNull();
    expect(drive(pdfaClaim(bytes, () => {}))).toEqual(claim(3, 'B'));
  });
  it('gives no declaration from a description with a non-empty rdf:about', () => {
    expect(drive(eInvoiceClaim(utf8(packet(desc(`xmlns:fx="${FX}"`, INVOICE, 'rdf:about="uuid:6f0c1a2e-0000-4000-8000-000000000001"'))), () => {}))).toBeNull();
  });
});

describe('one well-formedness check for all the claims of a packet', () => {
  // Large enough for the check to reach its checkpoint (it is called after some thousands of units of work).
  const both = packet(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`) + desc(`xmlns:fx="${FX}"`, INVOICE) + desc(`xmlns:dc="${DC}"`, `<dc:format>${'x'.repeat(200_000)}</dc:format>`));
  const refuse = (): void => {
    throw new Error('checked again');
  };
  it('keeps the result of the first check for the next reader', () => {
    const shared = new XmpPacket(utf8(both));
    expect(drive(pdfaClaim(shared, () => {}))).toEqual(claim(3, 'B'));
    // The check is not made again: a checkpoint that throws is never reached by it.
    expect(drive(shared.wellFormed(refuse))).toBe(true);
    expect(drive(eInvoiceClaim(shared, () => {}))?.schema).toBe('factur-x');
    expect(drive(pdfuaClaim(shared, () => {}))).toBeNull();
  });
  it('keeps a packet that is not well-formed as such', () => {
    const shared = new XmpPacket(utf8(both.replace('</rdf:RDF>', '')));
    expect(drive(eInvoiceClaim(shared, () => {}))).toBeNull();
    expect(drive(shared.wellFormed(refuse))).toBe(false);
    expect(drive(pdfaClaim(shared, () => {}))).toBeNull();
  });
  it('keeps nothing when the check is ended by the checkpoint', () => {
    const shared = new XmpPacket(utf8(both));
    expect(() => drive(shared.wellFormed(refuse))).toThrow('checked again');
    expect(drive(shared.wellFormed(() => {}))).toBe(true);
  });
  it('gives the same claims from the bytes and from the shared handle', () => {
    for (const c of CASES) {
      const bytes = bytesOf(c);
      const shared = new XmpPacket(bytes);
      expect([drive(pdfaClaim(shared, () => {})), drive(eInvoiceClaim(shared, () => {}))]).toEqual([drive(pdfaClaim(bytes, () => {})), drive(eInvoiceClaim(bytes, () => {}))]);
    }
  });
});

describe('merge keeps a PDF/A claim only where the packet makes one', () => {
  // Each case's packet as an input's metadata, merged with a file that claims PDF/A-2b: the output keeps a claim
  // only when the reading gives one (and drops it, for other reasons, when the parts differ).
  const partner = pdfaInvoice({ title: 'Invoice 2001' });
  for (const c of CASES.filter((x) => x.bytes === undefined)) {
    it(c.name, async () => {
      const input = pdfaInvoice({ title: 'Invoice 2002', xmp: c.text });
      const result = await merge([partner, input]);
      if (c.expected === null) expect(result.pdfa).toBeNull();
    });
  }
});
