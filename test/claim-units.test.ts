// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// No stretch of the XML check or of the reading of an XMP packet goes long without a check of the time limit, however
// the input-sized parts of the packet are placed: a long run of white space inside a start tag, between two
// attributes, in an end tag, in the text between tags or outside the root, a long attribute value, a long text, a
// long comment or processing instruction. Counted in the units of work the Scan charges between two checkpoints, not
// in time, so the test does not depend on the machine.

import { eInvoiceClaim } from '../src/xmp.ts';
import { checkText } from '../src/xml.ts';
import type { Scan } from '../src/scan.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const FX = 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#';
const DC = 'http://purl.org/dc/elements/1.1/';
const LONG = 2 * 1024 * 1024;
const S = ' '.repeat(LONG);
const DECLARATION = `xmlns:fx="${FX}" fx:DocumentType="INVOICE" fx:DocumentFileName="factur-x.xml" fx:Version="1.0" fx:ConformanceLevel="BASIC"`;
const wrap = (body: string, o: { before?: string; after?: string } = {}): string =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/">${o.before ?? ''}<rdf:RDF xmlns:rdf="${RDF}">${body}</rdf:RDF>${o.after ?? ''}</x:xmpmeta>`;
/** A declaration about the document, so that the reading goes to its end. */
const declaration = `<rdf:Description rdf:about="" ${DECLARATION}/>`;

/** Packets that each hold one input-sized part, and still declare the e-invoice. */
const SHAPES: { name: string; text: string }[] = [
  { name: 'white space inside a start tag, after its name', text: wrap(`<rdf:Description${S}rdf:about="" ${DECLARATION}/>`) },
  { name: 'white space between two attributes', text: wrap(`<rdf:Description rdf:about=""${S}${DECLARATION}/>`) },
  { name: 'white space around the equals sign of an attribute', text: wrap(`<rdf:Description rdf:about${S}=${S}"" ${DECLARATION}/>`) },
  { name: 'white space at the end of a start tag', text: wrap(`<rdf:Description rdf:about="" ${DECLARATION}${S}/>`) },
  { name: 'white space in an end tag', text: wrap(`<rdf:Description rdf:about="" ${DECLARATION}></rdf:Description${S}>`) },
  { name: 'white space between two elements', text: wrap(`${S}${declaration}${S}`) },
  { name: 'white space outside rdf:RDF', text: wrap(declaration, { before: S, after: S }) },
  { name: 'a long attribute value', text: wrap(`<rdf:Description rdf:about="" xmlns:dc="${DC}" dc:source="${'a'.repeat(LONG)}"/>${declaration}`) },
  { name: 'a long text in a property', text: wrap(`<rdf:Description rdf:about="" xmlns:dc="${DC}"><dc:source>${'a'.repeat(LONG)}</dc:source></rdf:Description>${declaration}`) },
  { name: 'a long comment', text: wrap(declaration, { before: `<!--${'a'.repeat(LONG)}-->` }) },
  { name: 'a long processing instruction', text: wrap(declaration, { before: `<?pi ${'a'.repeat(LONG)}?>` }) },
];

/** The most units the Scan may charge between two checkpoints: a few steps of 16 384, and one chunk of the check. */
const BOUND = 1 << 18;

/** Runs `steps` with a checkpoint that notes the units charged since the last one on the Scan `seen` gives. */
function longest<T>(make: (checkpoint: () => void, seen: (scan: Scan) => void) => Generator<void, T, void>): { value: T; units: number } {
  let scan: Scan | undefined;
  let last = 0;
  let units = 0;
  const note = (): void => {
    if (!scan) return;
    units = Math.max(units, scan.count - last);
    last = scan.count;
  };
  const steps = make(note, (s) => {
    scan = s;
    last = s.count;
  });
  let step = steps.next();
  while (!step.done) step = steps.next();
  note();
  return { value: step.value, units };
}

describe('the XML check and the XMP reading check the time limit within a bounded stretch of work', () => {
  for (const shape of SHAPES) {
    it(`checks within ${BOUND} units in the XML check: ${shape.name}`, () => {
      const r = longest((checkpoint, seen) => checkText(shape.text, checkpoint, seen));
      expect(r.value.wellFormed).toBe(true);
      expect(r.units).toBeLessThanOrEqual(BOUND);
    });
    it(`checks within ${BOUND} units in the reading of the declaration: ${shape.name}`, () => {
      const r = longest((checkpoint, seen) => eInvoiceClaim(new Uint8Array(Buffer.from(shape.text, 'utf8')), checkpoint, seen));
      expect(r.value?.conformanceLevel).toBe('BASIC');
      expect(r.units).toBeLessThanOrEqual(BOUND);
    });
  }
});
