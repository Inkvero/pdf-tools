// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Packets for the claim reader's checkpoints: well-formed packets that state a claim, each with one long stretch
// that one loop of the reading passes (the XML check of xml.ts, or the walk over the tags of xmp.ts), and the fewest
// checkpoints the reading calls for it.

import { PDFAID } from './claim-packets.ts';

const N = 200_000;
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const DC = 'http://purl.org/dc/elements/1.1/';
/** A packet with `body` in rdf:RDF, `head` before the root. */
const packet = (body: string, head = ''): string => `${head}<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}">${body}</rdf:RDF></x:xmpmeta>`;
const CLAIM = `<rdf:Description rdf:about="" xmlns:pdfaid="${PDFAID}" pdfaid:part="2"/>`;
/** A description about the document with `attrs` and `inner`, before the claim. */
const beside = (attrs: string, inner: string): string => packet(`<rdf:Description rdf:about="" xmlns:dc="${DC}"${attrs}>${inner}</rdf:Description>${CLAIM}`);
/** `unit` repeated to fill about N characters. */
const fill = (unit: string): string => unit.repeat(Math.floor(N / unit.length));

export interface Shape {
  name: string;
  text: string;
  /** The fewest checkpoints the reading calls for the shape. */
  checks: number;
}

// Each floor is derived from the work the reading charges (src/scan.ts) and where it asks for a checkpoint, not
// copied from a run. A checkpoint comes once STEP = 16 384 units have been charged since the last one, and only
// where a loop asks for it; the stretch is N = 200 000 characters (199 950 to 200 000 where a unit is repeated).
//  - BASE = 3, every packet: the XML check first passes the text in chunks of 65 536 characters, asking for a
//    checkpoint before each and charging two units a character; the packets are longer than three chunks, so the
//    four asks after the first each find more than STEP charged: 4 - 1 = 3.
//  - A stretch one search or one run passes in a single charge (a comment, a processing instruction, white space
//    outside the root) gives no more than these, whatever its length: BASE.
//  - A long text or attribute value: the check passes it in runs of at most 16 384 characters (PLAIN_RUN in
//    xml.ts), each charging one unit a character and more, with an ask between two runs: floor(N / 16 384) - 1 = 11
//    more checkpoints, the first ask finding perhaps less than STEP. The walk takes the value in one step. So
//    BASE + 11 = 14. The same for a text of references, each read with an ask before it.
//  - Many elements: the check and the walk each ask for a checkpoint at every tag and charge at least one unit for
//    every character, so each calls at least floor(N / 16 384) - 2 = 10 checkpoints over the stretch (one STEP lost
//    at each end); BASE + 2 * 10 = 23.
const BASE = 3;
const RUNS = Math.floor(N / 16_384) - 1;
const TAGS = 2 * (Math.floor(N / 16_384) - 2);
export const SHAPES: Shape[] = [
  { name: 'a long comment before the root', text: packet(CLAIM, `<!--${'c'.repeat(N)}-->`), checks: BASE },
  { name: 'a long processing instruction before the root', text: packet(CLAIM, `<?p ${'c'.repeat(N)}?>`), checks: BASE },
  { name: 'white space before the root', text: packet(CLAIM, ' '.repeat(N)), checks: BASE },
  { name: 'a property whose text is long', text: beside('', `<dc:source>${'v'.repeat(N)}</dc:source>`), checks: BASE + RUNS },
  { name: 'a property whose text is references', text: beside('', `<dc:source>${fill('&amp;')}</dc:source>`), checks: BASE + RUNS },
  { name: 'a property attribute whose value is long', text: beside(` dc:source="${'v'.repeat(N)}"`, ''), checks: BASE + RUNS },
  { name: 'many property elements', text: beside('', fill('<dc:source>v</dc:source>')), checks: BASE + TAGS },
  { name: 'many descriptions that state the claim', text: packet(fill(CLAIM)), checks: BASE + TAGS },
];
