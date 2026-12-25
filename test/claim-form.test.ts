// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The usual XMP form, beyond the table of claim-structure: the shapes found by review at earlier heads, fifty probes
// of the RDF/XML grammar, and the three constructs of real packets the form takes in (several rdf:RDF side by side,
// an array item that is a description with rdf:about, empty rdf:li elements with property attributes), each beside
// a near miss. Each expectation is what the form gives: inside it, the claim an RDF/XML reading gives; outside it,
// none. The e-invoice declaration is read by the same form.

import { open } from '../src/index.ts';
import { pdfaClaim, pdfuaClaim } from '../src/pdfa.ts';
import { eInvoiceClaim } from '../src/xmp.ts';
import { CONSTRUCTS, PROBES, SHAPES } from './support/claim-cases.ts';
import { claimFileOf } from './support/claim-packets.ts';

const drive = <T>(g: Generator<void, T, void>): T => {
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};
const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));
/** The packet with the PDF/A identification namespace renamed to the PDF/UA one. */
const asUa = (text: string): Uint8Array => bytes(text.replaceAll('http://www.aiim.org/pdfa/ns/id/', 'http://www.aiim.org/pdfua/ns/id/'));

describe('the shapes found by review give no claim', () => {
  for (const c of SHAPES) {
    it(c.name, async () => {
      expect(drive(pdfaClaim(bytes(c.text), () => {}))).toEqual(c.expected);
      expect((await open(claimFileOf(bytes(c.text)))).inspect().pdfa).toEqual(c.expected);
      // The same shape read as a PDF/UA identification.
      expect(drive(pdfuaClaim(asUa(c.text), () => {}))).toBe(c.expected?.part ?? null);
    });
  }
});

describe('fifty probes of the RDF/XML grammar', () => {
  it('has fifty probes, each with its own name', () => {
    expect(PROBES).toHaveLength(50);
    expect(new Set(PROBES.map((c) => c.name)).size).toBe(50);
  });
  for (const c of PROBES) {
    it(c.name, () => {
      expect(drive(pdfaClaim(bytes(c.text), () => {}))).toEqual(c.expected);
      expect(drive(pdfuaClaim(asUa(c.text), () => {}))).toBe(c.ua ?? c.expected?.part ?? null);
    });
  }
});

describe('the constructs of real packets the form takes in, and their near misses', () => {
  for (const c of CONSTRUCTS) {
    it(c.name, async () => {
      const doc = await open(claimFileOf(bytes(c.text)));
      expect(doc.inspect().pdfa).toEqual(c.pdfa);
      const eInvoice = doc.readMetadata().eInvoice;
      if (c.eInvoice === null) expect(eInvoice).toBeNull();
      else expect(eInvoice).toEqual({ ...c.eInvoice, documentType: 'INVOICE', documentFileName: 'factur-x.xml', version: '1.0' });
      expect(drive(eInvoiceClaim(bytes(c.text), () => {}))).toEqual(eInvoice);
    });
  }
});
