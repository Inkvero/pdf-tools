// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The PDF/A and PDF/UA claims are read from two forms only: an attribute of a node element about the document, or
// its child element with a plain value. A part or conformance written anywhere else where the statement could be
// about the document (among the property attributes of a property element with rdf:resource, on rdf:RDF, outside
// RDF content), or in an rdf:RDF nested in RDF content, gives no claim: it is never skipped, since it could be a
// second value of the claim. One about a blank node is not about the document.

import { inspect, merge } from '../src/index.ts';
import { pdfaClaim, pdfuaClaim } from '../src/pdfa.ts';
import { claimFileOf, PDFAID } from './support/claim-packets.ts';
import { pdfaInvoice } from './support/pdfa.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const UAID = 'http://www.aiim.org/pdfua/ns/id/';
const DC = 'http://purl.org/dc/elements/1.1/';
const A = `xmlns:pdfaid="${PDFAID}"`;
const UA = `xmlns:pdfuaid="${UAID}"`;
const D = `xmlns:dc="${DC}"`;
const CLAIM = 'pdfaid:part="2" pdfaid:conformance="B"';

/** A packet around `body` (the content of rdf:RDF), with `rdfAttrs` on rdf:RDF and `before` inside x:xmpmeta before it. */
const packet = (body: string, o: { rdfAttrs?: string; before?: string } = {}): string =>
  `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">${o.before ?? ''}<rdf:RDF xmlns:rdf="${RDF}"${o.rdfAttrs ?? ''}>${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
/** A description about the document with `attrs` and content `inner`. */
const desc = (attrs: string, inner = '', about = 'rdf:about=""'): string =>
  inner === '' ? `<rdf:Description ${about} ${attrs}/>` : `<rdf:Description ${about} ${attrs}>${inner}</rdf:Description>`;
/** An rdf:RDF written inside another one, holding a description that claims PDF/A-2B. */
const inner = `<rdf:RDF>${desc(`${A} ${CLAIM}`)}</rdf:RDF>`;

const drive = <T>(g: Generator<void, T, void>): T => {
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));

const NO_CLAIM: { name: string; text: string }[] = [
  // An empty property element with rdf:resource: its property attributes are statements about that resource.
  { name: 'a part among the property attributes of a property element that points at the document', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation rdf:resource="" pdfaid:part="3"/>')) },
  { name: 'a part among the property attributes of a property element that points at another resource', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation rdf:resource="uuid:6f0c1a2e-0000-4000-8000-000000000001" pdfaid:part="3"/>')) },
  { name: 'the same value among the property attributes of a property element with rdf:resource', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation rdf:resource="" pdfaid:part="2"/>')) },
  { name: 'a part among the property attributes of an rdf:li with rdf:resource in a container', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation><rdf:Bag><rdf:li rdf:resource="" pdfaid:part="3"/></rdf:Bag></dc:relation>')) },
  // rdf:RDF is neither a node element nor a property element: one inside RDF content is not a root.
  { name: 'an rdf:RDF inside a property element', text: packet(desc(D, `<dc:relation>${inner}</dc:relation>`)) },
  { name: 'an rdf:RDF directly inside rdf:RDF', text: packet(inner) },
  { name: 'an rdf:RDF as a child of a description', text: packet(desc(D, inner)) },
  { name: 'an x:xmpmeta with an rdf:RDF inside a property element', text: packet(desc(D, `<dc:relation><x:xmpmeta xmlns:x="adobe:ns:meta/">${inner}</x:xmpmeta></dc:relation>`)) },
  { name: 'an rdf:RDF inside a property element beside a claim of the outer root', text: packet(desc(`${A} ${D} ${CLAIM}`, `<dc:relation>${inner}</dc:relation>`)) },
  // Attributes other than namespace bindings and xml:lang are not allowed on rdf:RDF.
  { name: 'a part as an attribute of rdf:RDF', text: packet(desc(`${A} ${CLAIM}`), { rdfAttrs: ` ${A} pdfaid:part="3"` }) },
  { name: 'an attribute of another namespace on rdf:RDF', text: packet(desc(`${A} ${CLAIM}`), { rdfAttrs: ` ${D} dc:source="x"` }) },
  // A part outside every rdf:RDF is no RDF statement, but a reader that took it would see a second value.
  { name: 'a part on a description written outside rdf:RDF', text: packet(desc(`${A} ${CLAIM}`), { before: `<rdf:Description xmlns:rdf="${RDF}" rdf:about="" ${A} pdfaid:part="3"/>` }) },
  { name: 'a part as an element outside rdf:RDF', text: packet(desc(`${A} ${CLAIM}`), { before: `<pdfaid:part ${A}>3</pdfaid:part>` }) },
];

const STILL_CLAIM: { name: string; text: string }[] = [
  { name: 'two rdf:RDF in x:xmpmeta, each a root', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} ${CLAIM}`)}</rdf:RDF><rdf:RDF xmlns:rdf="${RDF}">${desc(D, '<dc:format>application/pdf</dc:format>')}</rdf:RDF></x:xmpmeta>` },
  { name: 'an rdf:RDF inside an element that is not RDF', text: `<x:xmpmeta xmlns:x="adobe:ns:meta/"><x:wrap><rdf:RDF xmlns:rdf="${RDF}">${desc(`${A} ${CLAIM}`)}</rdf:RDF></x:wrap></x:xmpmeta>` },
  { name: 'xml:lang on rdf:RDF', text: packet(desc(`${A} ${CLAIM}`), { rdfAttrs: ' xml:lang="en"' }) },
  { name: 'a property element with rdf:resource and property attributes of another namespace', text: packet(desc(`${A} ${D} ${CLAIM}`, `<dc:relation rdf:resource="uuid:1" dc:title="x"/>`)) },
  { name: 'a node element about the document nested in a property element', text: packet(desc(D, `<dc:relation>${desc(`${A} ${CLAIM}`, '', 'rdf:about="uuid:6f0c1a2e-0000-4000-8000-000000000001"')}</dc:relation>`)) },
];

// A statement about a blank node is not about the document: a part written there is neither read nor a reason to
// give no claim.
const BLANK_NODE: { name: string; text: string }[] = [
  { name: 'a part on a node element without rdf:about, nested in a property element', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation><rdf:Description pdfaid:part="3"/></dc:relation>')) },
  { name: 'a part as an element inside a property element of parseType Resource', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation rdf:parseType="Resource"><pdfaid:part>3</pdfaid:part></dc:relation>')) },
  { name: 'a part among the property attributes of an empty property element without rdf:resource', text: packet(desc(`${A} ${D} ${CLAIM}`, '<dc:relation pdfaid:part="3"/>')) },
  { name: 'a typed node named pdfaid:part (a type, not a value of part)', text: packet(desc(`${A} ${CLAIM}`) + `<pdfaid:part ${A} rdf:about="uuid:6f0c1a2e-0000-4000-8000-000000000001"/>`) },
];

describe('a part or conformance outside the two forms gives no claim', () => {
  for (const c of NO_CLAIM) {
    it(c.name, async () => {
      expect(drive(pdfaClaim(bytes(c.text), () => {}))).toBeNull();
      expect((await inspect(claimFileOf(bytes(c.text)))).pdfa).toBeNull();
    });
  }
  for (const c of STILL_CLAIM) {
    it(`still reads the claim: ${c.name}`, () => {
      expect(drive(pdfaClaim(bytes(c.text), () => {}))).toEqual({ part: 2, conformance: 'B' });
    });
  }

  for (const c of BLANK_NODE) {
    it(`reads the claim beside a statement about a blank node: ${c.name}`, () => {
      expect(drive(pdfaClaim(bytes(c.text), () => {}))).toEqual({ part: 2, conformance: 'B' });
    });
  }

  it('gives no PDF/UA part among the property attributes of a property element with rdf:resource', () => {
    const text = packet(desc(`${UA} ${D} pdfuaid:part="1"`, '<dc:relation rdf:resource="" pdfuaid:part="2"/>'));
    expect(drive(pdfuaClaim(bytes(text), () => {}))).toBeNull();
  });
  it('gives no PDF/UA part from an rdf:RDF nested in a property element', () => {
    const text = packet(desc(D, `<dc:relation><rdf:RDF>${desc(`${UA} pdfuaid:part="1"`)}</rdf:RDF></dc:relation>`));
    expect(drive(pdfuaClaim(bytes(text), () => {}))).toBeNull();
  });

  it('merge keeps no PDF/A claim from such a packet', async () => {
    const partner = pdfaInvoice({ title: 'Invoice 2001' });
    for (const c of NO_CLAIM.slice(0, 2).concat(NO_CLAIM.slice(4, 5))) {
      const result = await merge([partner, pdfaInvoice({ title: 'Invoice 2002', xmp: c.text })]);
      expect(result.pdfa, c.name).toBeNull();
    }
  });
});
