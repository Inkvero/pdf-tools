// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The work of the XML check and of the XMP reading is charged to one counter (src/scan.ts): these tests read it,
// so they assert work, not time.

import { readFileSync } from 'node:fs';
import { OverBudget, Scan, WORK_BASE, WORK_PER_CHAR } from '../src/scan.ts';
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

/** Methods that read or search a string; outside the Scan only on the allowed lines below. */
const METHODS = 'indexOf|lastIndexOf|includes|search|match|matchAll|replace|replaceAll|split|slice|substring|substr|test|exec|startsWith|endsWith|charCodeAt|codePointAt|charAt|at|trim|trimStart|trimEnd|toLowerCase|toUpperCase|normalize|padStart|padEnd|call|apply|localeCompare|concat|repeat';
/** Names the two files give to strings of the text. */
const STRINGS = 'xmp|text|raw|s|value|v|t|name|tag|key|uri|ref|digits|target|qname|local|prefix|packet';

/** The lines of `source` (comments removed, a call split over lines joined) that read a string other than through the Scan. */
function rawReads(source: string): string[] {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\s+(\??\.)/g, '$1');
  const lineOf = (i: number): string => src.slice(src.lastIndexOf('\n', i) + 1, src.indexOf('\n', i) < 0 ? undefined : src.indexOf('\n', i)).trim();
  const hits: string[] = [];
  for (const m of src.matchAll(new RegExp(`(\\??\\.)(${METHODS})\\(`, 'g'))) {
    // `scan.method(` is the Scan itself; `.at(-1)` reads the last entry of an array.
    if (/(^|[^\w.$])scan$/.test(src.slice(0, m.index))) continue;
    if (m[2] === 'at' && src.startsWith('(-1)', m.index + m[0].length - 1)) continue;
    hits.push(lineOf(m.index));
  }
  const others = [new RegExp(`\\b(${STRINGS})\\s*\\[`, 'g'), new RegExp(`\\.\\.\\.\\s*(${STRINGS})\\b`, 'g'), /\bArray\.from\(/g, /\bnew RegExp\(/g, new RegExp(`for\\s*\\(\\s*(?:const|let|var)\\s+\\w+\\s+of\\s+(?:${STRINGS})\\s*\\)`, 'g')];
  for (const re of others) for (const m of src.matchAll(re)) hits.push(lineOf(m.index));
  return hits;
}

/** Lines allowed to read a string directly, each on a string already taken through the Scan and short. */
const ALLOWED: [RegExp, string][] = [
  [/^if \(ref\.startsWith\('#'\)\) \{$|^const hex = ref\.startsWith\('#x'\);$/, 'a reference, at most 64 characters, taken'],
  [/^while \(first < digits\.length - 1 && digits\.charCodeAt\(first\) === 0x30\) first \+= 1;$/, 'the digits of a reference, at most 64'],
  [/^const c = raw\.charCodeAt\(k\);$|^if \(raw\.charCodeAt\(k \+ 1\) === 0x0a\) k \+= 1;$/, 'xmlValue: one character per step, each charged before it is read'],
  [/^const qualified = \(s: string\): boolean => \(s\.charCodeAt\(0\) !== 0x3a/, 'one character of a name'],
  [/^const encoding = \(m\[1\] \?\? m\[2\]\)\?\.toLowerCase\(\);$/, 'an encoding name inside a declaration of at most 256 characters'],
  [/target\.toLowerCase\(\) === 'xml'/, 'a processing-instruction target of at most 1 024 bytes'],
  [/(key|k|tag)\.startsWith\('xmlns:'\)/, 'a name of at most 1 024 bytes, six characters compared'],
  [/uri\.startsWith\(':'\)/, 'a namespace name of at most 2 048 bytes, one character compared'],
  [/^if \(v !== null && v !== v\.trim\(\)\) return null;$/, 'a namespace name of at most 2 048 bytes'],
  [/scan\.take\(lt \+ 2, end\)\.trim\(\)/, 'an end tag, taken and charged'],
  [/^if \(tag\.name\.startsWith\('\/'\)\) \{$/, 'a tag name, taken and charged, one character compared'],
];

describe('the text is read only through the Scan', () => {
  it('src/xml.ts and src/xmp.ts read no string directly but on the allowed lines', () => {
    for (const file of ['../src/xml.ts', '../src/xmp.ts']) {
      const raw = rawReads(readFileSync(new URL(file, import.meta.url), 'utf8')).filter((line) => !ALLOWED.some(([re]) => re.test(line)));
      expect(raw, file).toEqual([]);
    }
  });

  it.each([
    "xmp.indexOf('<', i)", "scan.text.indexOf('<', i)", 'text.slice(a, b)', "scan.take(0, n).indexOf(';')", "xmp?.indexOf('<')", '/[<]/.test(xmp)', 'RE.exec(xmp)',
    "xmp['indexOf']('<')", "String.prototype.indexOf.call(xmp, '<')", "xmp.startsWith('<', i)", "xmp.endsWith('>')", 'while (xmp.charCodeAt(i) !== 60) i++',
    'for (const c of xmp) {}', "xmp[i] === '<'", 'xmp.at(i)', 'xmp.trim()', 'xmp.toLowerCase()', 'xmp.codePointAt(i)', '[...xmp].length', 'Array.from(xmp)',
    '(xmp).slice(1)', 'xmp\n.slice(1)', 'xmp .slice(1)', "scan.text.split('<')", "new RegExp('<').test(xmp)",
  ])('the guard catches %j', (line) => {
    expect(rawReads(line).length).toBeGreaterThan(0);
  });
});

describe('the budget stops every way of reading the text', () => {
  const text = 'abc de<f>&g; ]]x'.repeat(4);
  const calls: [string, (s: Scan) => unknown, number][] = [
    ['code', (s) => s.code(3), 1],
    ['at', (s) => s.at('de', 4), 2],
    ['find', (s) => s.find('x', 0, text.length), text.length],
    ['take', (s) => s.take(0, 8), 8],
    ['run', (s) => s.run(0, 8, () => true), 9],
    ['spaces', (s) => s.spaces(3, 8), 9],
    ['nameEnd', (s) => s.nameEnd(0, 8), 9],
    ['plainEnd', (s) => s.plainEnd(0, 8), 9],
    ['index', (s) => s.index('abcdef', 'f'), 6],
    ['part', (s) => s.part('abcdef', 1, 5), 4],
    ['match', (s) => s.match(/c/, 'abcdef', 16), 6],
    ['fits', (s) => s.fits(/c/, 'abcdef', 16), 6],
  ];

  it.each(calls)('%s: called again and again, it ends with OverBudget, the count never far past the budget', (_name, call, largest) => {
    const scan = new Scan(text, () => {});
    let thrown: unknown;
    for (let k = 0; k < 10_000_000 && thrown === undefined; k += 1) {
      try {
        call(scan);
      } catch (error) {
        thrown = error;
      }
      expect(scan.count).toBeLessThanOrEqual(scan.budget + largest);
    }
    expect(thrown).toBeInstanceOf(OverBudget);
  });
});

describe('past the budget the reading ends, failing closed', () => {
  it('an XMP packet whose reading would pass the budget (properties full of references) gives no declaration', () => {
    const value = '&#9;'.repeat(1000);
    const doc = packet(`<fx:DocumentType>${value}</fx:DocumentType>`.repeat(50)).replace('<fx:DocumentType>INVOICE</fx:DocumentType>', '');
    const scans: Scan[] = [];
    expect(drive(eInvoiceClaim(bytes(doc), () => {}, (s) => scans.push(s)))).toBeNull();
    expect(scans[0].count).toBeGreaterThan(scans[0].budget);
    // The same packet with half as many references per property stays within the budget and is read.
    const half = packet(`<fx:DocumentType>${'&#9;'.repeat(500)}${'x'.repeat(2000)}</fx:DocumentType>`.repeat(50)).replace('<fx:DocumentType>INVOICE</fx:DocumentType>', '');
    expect(drive(eInvoiceClaim(bytes(half), () => {}))).not.toBeNull();
  });
});
