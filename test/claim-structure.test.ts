// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The PDF/A and PDF/UA claims read from the structure of the XMP packet, case by case (the cases are in
// support/claim-cases.ts). A claim is read only from a packet of the usual XMP form, and then only from `part` (and
// for PDF/A `conformance`) in the identification namespace, by the binding in scope, as an attribute of a top-level
// rdf:Description or as its child element with a plain value, in any of its rdf:RDF elements; each property with
// one value in the packet. Any other packet gives no claim.

import { inspect, merge } from '../src/index.ts';
import { pdfaClaim, pdfuaClaim } from '../src/pdfa.ts';
import { eInvoiceClaim, XmpPacket } from '../src/xmp.ts';
import { A, CASES, type Case, claim, DC, desc, FX, INVOICE, packet, twoRoots, UA_CASES, utf16 } from './support/claim-cases.ts';
import { claimFileOf } from './support/claim-packets.ts';
import { pdfaInvoice } from './support/pdfa.ts';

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
  it('reads the declaration in the second of two rdf:RDF elements, beside the identification in the first', () => {
    const bytes = utf8(twoRoots(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`), fx));
    expect(drive(eInvoiceClaim(bytes, () => {}))?.schema).toBe('factur-x');
    expect(drive(pdfaClaim(bytes, () => {}))).toEqual(claim(3, 'B'));
  });
  it('gives no declaration from a packet in UTF-16, which it does not read, beside a PDF/A claim it does', () => {
    const bytes = utf16(packet(desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`) + fx), 'be');
    expect(drive(eInvoiceClaim(bytes, () => {}))).toBeNull();
    expect(drive(pdfaClaim(bytes, () => {}))).toEqual(claim(3, 'B'));
  });
  it('gives no declaration and no claim when a comment stands inside rdf:RDF', () => {
    const bytes = utf8(packet(`<!-- note -->${desc(`${A} pdfaid:part="3" pdfaid:conformance="B"`)}${fx}`));
    expect(drive(eInvoiceClaim(bytes, () => {}))).toBeNull();
    expect(drive(pdfaClaim(bytes, () => {}))).toBeNull();
  });
  it('gives no declaration when a declaration property stands in a nested description, where the identification reads its claim', () => {
    const bytes = utf8(packet(desc(`${A} pdfaid:part="3" pdfaid:conformance="B" xmlns:dc="${DC}"`, `<dc:relation><rdf:Description rdf:about="" xmlns:fx="${FX}" fx:Version="1.0"/></dc:relation>`) + fx));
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
