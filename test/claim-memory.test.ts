// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Reading the claims of an XMP packet keeps nothing per comment or processing instruction: on a packet of millions
// of them, the heap the reading adds stays small and does not grow with their number. The heap is sampled at every
// step of the reading (each call of the generator's `next()`), after the packet's text is decoded, so that neither
// the runner's own memory nor the text itself is counted.

import { pdfaClaim } from '../src/pdfa.ts';
import { eInvoiceClaim, XmpPacket } from '../src/xmp.ts';
import { PDFAID } from './support/claim-packets.ts';

const FACTUR_X = 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#';
const MANY = 3_900_000;
/** The most the reading may add to the heap, in bytes: a few MB in practice; one string per item is about 100 MB. */
const BOUND = 24e6;

const wrap = (rootAttributes: string, body: string): string =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"${rootAttributes}>` +
  `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

const SHAPES: { name: string; text: () => string }[] = [
  { name: 'processing instructions inside rdf:RDF, invoice namespace bound', text: () => wrap(` xmlns:fx="${FACTUR_X}"`, '<?a?>'.repeat(MANY)) },
  { name: 'processing instructions with white space between, inside rdf:RDF', text: () => wrap(` xmlns:fx="${FACTUR_X}"`, '<?a?>\n'.repeat(MANY)) },
  {
    name: 'comments inside a property, identification namespace bound',
    text: () => wrap('', `<rdf:Description rdf:about="" xmlns:pdfaid="${PDFAID}"><pdfaid:part>2${'<!---->'.repeat(MANY / 2)}</pdfaid:part></rdf:Description>`),
  },
];

/** Drives `g` to its end and returns how much the heap grew at most, sampled at every step. */
function peakGrowth<T>(g: Generator<void, T, void>): { grew: number; value: T } {
  const base = process.memoryUsage().heapUsed;
  let peak = base;
  for (;;) {
    const s = g.next();
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    if (s.done) return { grew: peak - base, value: s.value };
  }
}

describe('the claim readers keep nothing per comment or processing instruction', () => {
  for (const shape of SHAPES) {
    it(`${shape.name}: the heap the reading adds stays under ${BOUND / 1e6} MB`, () => {
      const packet = new XmpPacket(new TextEncoder().encode(shape.text()));
      // The text decoded first, as the reading would: only what the reading adds is counted.
      packet.decoded(true);
      const invoice = peakGrowth(eInvoiceClaim(packet, () => {}));
      const pdfa = peakGrowth(pdfaClaim(packet, () => {}));
      expect(invoice.grew).toBeLessThan(BOUND);
      expect(pdfa.grew).toBeLessThan(BOUND);
    });
  }
});
