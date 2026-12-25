// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The PDF/A and PDF/UA claims are read from two forms only: an attribute of a top-level rdf:Description, or its child
// element with a plain value. A part or conformance written anywhere else (among the property attributes of a
// property element, in a nested description or a struct, on rdf:RDF, outside rdf:RDF) gives no claim; so does an
// rdf:RDF that is not a root. The same structures without the identification keep the claim.

import { inspect, merge } from '../src/index.ts';
import { pdfaClaim, pdfuaClaim } from '../src/pdfa.ts';
import { DC, desc, RDF, STATEMENTS, UAID } from './support/claim-cases.ts';
import { claimFileOf } from './support/claim-packets.ts';
import { pdfaInvoice } from './support/pdfa.ts';

const UA = `xmlns:pdfuaid="${UAID}"`;
const D = `xmlns:dc="${DC}"`;
const packet = (body: string): string => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${body}</rdf:RDF></x:xmpmeta>`;

const drive = <T>(g: Generator<void, T, void>): T => {
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));

describe('a part or conformance outside the two forms gives no claim', () => {
  for (const c of STATEMENTS) {
    it(c.name, async () => {
      expect(drive(pdfaClaim(bytes(c.text), () => {}))).toEqual(c.expected);
      expect((await inspect(claimFileOf(bytes(c.text)))).pdfa).toEqual(c.expected);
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
  it('gives no PDF/UA part from a nested description, and the PDF/A claim beside it', () => {
    const text = packet(desc(`${UA} ${D} pdfuaid:part="1" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="2"`, `<dc:relation><rdf:Description pdfuaid:part="1"/></dc:relation>`));
    expect(drive(pdfuaClaim(bytes(text), () => {}))).toBeNull();
    expect(drive(pdfaClaim(bytes(text), () => {}))).toEqual({ part: 2, conformance: null });
  });

  it('merge keeps no PDF/A claim from such a packet', async () => {
    const partner = pdfaInvoice({ title: 'Invoice 2001' });
    for (const c of STATEMENTS.filter((x) => x.expected === null).slice(0, 3)) {
      const result = await merge([partner, pdfaInvoice({ title: 'Invoice 2002', xmp: c.text })]);
      expect(result.pdfa, c.name).toBeNull();
    }
  });
});
