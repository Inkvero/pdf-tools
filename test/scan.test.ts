// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The work of the XML check and of the XMP reading is charged to one counter (src/scan.ts): these tests read it,
// so they assert work, not time.

import { readFileSync } from 'node:fs';
import { WORK_BASE, WORK_PER_CHAR, type Scan } from '../src/scan.ts';
import { checkXml } from '../src/xml.ts';
import { eInvoiceClaim } from '../src/xmp.ts';
import { FACTUR_X } from './support/attachments.ts';

const drive = <T>(g: Generator<void, T, void>): T => {
  let r = g.next();
  while (!r.done) r = g.next();
  return r.value;
};
const bytes = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'));

/** The work charged by every Scan the reading of `doc` made, and the length of the longest text. */
function work(doc: string, xmp: boolean): { units: number; length: number } {
  const scans: Scan[] = [];
  if (xmp) drive(eInvoiceClaim(bytes(doc), () => {}, (s) => scans.push(s)));
  drive(checkXml(bytes(doc), () => {}, (s) => scans.push(s)));
  return { units: Math.max(...scans.map((s) => s.count)), length: Math.max(...scans.map((s) => s.text.length)) };
}

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const packet = (inner: string): string =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${RDF}"><rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>INVOICE</fx:DocumentType>${inner}</rdf:Description></rdf:RDF></x:xmpmeta>`;

const SHAPES: [string, (n: number) => string, boolean][] = [
  ['sibling elements', (n) => `<r>${'<a/>'.repeat(n)}</r>`, false],
  ['attributes on many elements', (n) => `<r>${'<a b="1" c="2"/>'.repeat(n)}</r>`, false],
  ['namespace declarations on siblings', (n) => `<r>${'<a xmlns="urn:u"/>'.repeat(n)}</r>`, false],
  ['nested namespace declarations', (n) => `<r>${`<a xmlns:p="urn:p" xmlns:q="urn:q">${'<b xmlns:p="urn:p"/>'.repeat(n)}</a>`}</r>`, false],
  ['references in text', (n) => `<r>${'&#x41;'.repeat(n)}</r>`, false],
  ['references in an attribute value', (n) => `<r a="${'&amp;'.repeat(n)}"/>`, false],
  ['comments', (n) => `<r>${'<!--c-->'.repeat(n)}</r>`, false],
  ['one long comment', (n) => `<r><!--${'c'.repeat(n * 8)}--></r>`, false],
  ['CDATA sections', (n) => `<r>${'<![CDATA[x]]>'.repeat(n)}</r>`, false],
  ['processing instructions', (n) => `<r>${'<?p x?>'.repeat(n)}</r>`, false],
  ['long names', (n) => `<r>${`<${'a'.repeat(1000)}/>`.repeat(Math.ceil(n / 100))}</r>`, false],
  ['long attribute values', (n) => `<r a="${'v'.repeat(n * 8)}"/>`, false],
  ['white space', (n) => `<r>${' \n\t'.repeat(n)}</r>`, false],
  ['deep nesting, refused past the limit', (n) => `${'<a>'.repeat(n)}${'</a>'.repeat(n)}`, false],
  ['a document that fails at its very end', (n) => `<r>${'<a b="1">t</a>'.repeat(n)}</r`, false],
  ['an unended reference after many', (n) => `<r>${'&amp;'.repeat(n)}&amp</r>`, false],
  ['XMP: sibling namespace declarations', (n) => packet('<fx:o xmlns:a="urn:a"/>'.repeat(n)), true],
  ['XMP: references in rdf:about', (n) => packet(`</rdf:Description><rdf:Description rdf:about="urn:${'&#x41;'.repeat(n)}">`), true],
  ['XMP: references in a property value', (n) => packet(`<fx:Note>${'&#x41;'.repeat(n)}</fx:Note>`), true],
  ['XMP: references in rdf:resource', (n) => packet(`<fx:R rdf:resource="urn:${'&#x41;'.repeat(n)}"/>`), true],
  ['XMP: many properties', (n) => packet('<fx:Note>v</fx:Note>'.repeat(n)), true],
  ['XMP: comments outside rdf:RDF', (n) => `<x:xmpmeta xmlns:x="adobe:ns:meta/">${'<!--c-->'.repeat(n)}${packet('').slice(35)}`, true],
];

describe('the work of the XML check and the XMP reading: charged, bounded, linear', () => {
  it.each(SHAPES)('%s: within the budget, and four times the input costs about four times the work', (_name, make, xmp) => {
    const n = 2_000;
    const runs = [n, 2 * n, 4 * n].map((k) => work(make(k), xmp));
    for (const r of runs) expect(r.units).toBeLessThanOrEqual(WORK_PER_CHAR * r.length + WORK_BASE);
    expect(runs[2].units / runs[0].units).toBeLessThanOrEqual(4.4);
  });
});

describe('the text is read only through the Scan', () => {
  it('src/xml.ts and src/xmp.ts make no search, slice or pattern call of their own', () => {
    for (const file of ['../src/xml.ts', '../src/xmp.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      const raw = [...source.matchAll(/(\w+)\.(indexOf|lastIndexOf|includes|search|match|matchAll|replace|replaceAll|split|slice|substring|substr|test|exec)\(/g)].filter((m) => m[1] !== 'scan');
      expect(raw.map((m) => m[0]), file).toEqual([]);
    }
  });
});
