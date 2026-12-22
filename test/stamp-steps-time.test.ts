// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The steps of a stamp stay short on large inputs at the default limits: 300 pages, 10,000 pages, 20 MB of page
// contents, one page whose resources hold 50,000 fonts (one value each, so the page stays under maxObjectValues), a
// 500-character text broken into 3 lines, a repaired file of 5,000 pages (written again whole) and a form of 50,000
// signature fields. Every step of
// the call is timed on its own (the reading included); a loop over pages, objects, entries or content bytes that ran
// without a step would take tens of milliseconds here. The inputs are made in code.

import { readStampArguments } from '../src/options.ts';
import { stampSteps } from '../src/stamp.ts';
import { Work } from '../src/work.ts';
import { buildPdf, lastStartxref, text, type PdfObject } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** Runs `steps` to the end, each step timed: its value and the longest step, in ms. */
function timed<T>(steps: Generator<void, T, void>): { value: T; longest: number } {
  let longest = 0;
  for (;;) {
    const start = performance.now();
    const step = steps.next();
    longest = Math.max(longest, performance.now() - start);
    if (step.done) return { value: step.value, longest };
  }
}

function longestStep(bytes: Uint8Array, line: string): number {
  const snapshot = readStampArguments(bytes, { text: line, missingGlyph: 'replace' });
  const work = new Work(snapshot.limits, undefined);
  const { value, longest } = timed(stampSteps(snapshot, work));
  expect(value.bytes.length).toBeGreaterThan(bytes.length);
  return longest;
}

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

/** `n` pages of text, each with its own content stream of `bytes` bytes or so, under one /Kids. */
function textPages(n: number, bytes: number): Uint8Array {
  const line = 'BT /F1 9 Tf 40 700 Td (Item 0001 - delivery note, quantity 12, unit price 4.50) Tj ET\n';
  const content = line.repeat(Math.max(1, Math.round(bytes / line.length)));
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${10 + 2 * i} 0 R`).join(' ')}] /Count ${n} /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> >>` },
    { num: 3, body: FONT },
  ];
  for (let i = 0; i < n; i += 1) {
    objects.push({ num: 10 + 2 * i, body: `<< /Type /Page /Parent 2 0 R /Contents ${11 + 2 * i} 0 R >>` }, { num: 11 + 2 * i, dict: '', stream: content });
  }
  return buildPdf({ objects });
}

/** One page whose /Font holds `n` entries. */
function manyFonts(n: number): Uint8Array {
  const fonts = Array.from({ length: n }, (_, i) => `/F${i} 3 0 R`).join(' ');
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>' },
      { num: 3, body: FONT },
      { num: 4, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << ${fonts} >> >> /Contents 5 0 R >>` },
      { num: 5, dict: '', stream: 'BT /F0 12 Tf 72 760 Td (Fonts) Tj ET\n' },
    ],
  });
}

/** `bytes` with its last startxref pointing nowhere: the reading repairs it, and the stamp writes every object again. */
function repaired(bytes: Uint8Array): Uint8Array {
  const t = text(bytes);
  const at = t.lastIndexOf(`startxref\n${lastStartxref(bytes)}`);
  return new Uint8Array(Buffer.from(`${t.slice(0, at)}startxref\n9\n%%EOF\n`, 'latin1'));
}

/** One page and a form of `parents` fields with `kids` signature fields each, none signed. */
function manyFields(parents: number, kids: number): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${Array.from({ length: parents }, (_, p) => `${100 + p} 0 R`).join(' ')}] >> >>` },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
  ];
  let next = 100 + parents;
  for (let p = 0; p < parents; p += 1) {
    const first = next;
    next += kids;
    objects.push({ num: 100 + p, body: `<< /FT /Sig /T (Group ${p}) /Kids [${Array.from({ length: kids }, (_, k) => `${first + k} 0 R`).join(' ')}] >>` });
    for (let k = 0; k < kids; k += 1) objects.push({ num: first + k, body: `<< /Parent ${100 + p} 0 R /T (F${k}) >>` });
  }
  return buildPdf({ objects });
}

describe('the steps of a stamp', () => {
  it('stay short on 300 pages, 10,000 pages, 20 MB, 50,000 fonts on a page, a 500-character text, a large repaired file and a large form', { timeout: 300_000 }, () => {
    const words = 'Beleg Ayşe Yılmaz durch Đorđe Čolić Rechnung Nummer 2026';
    const long = Array.from({ length: 60 }, () => words.split(' ')).flat().join(' ').slice(0, 500);
    const inputs: [string, Uint8Array, string][] = [
      ['300 pages', textPages(300, 2_000), 'Beleg · 2026-12-22'],
      ['10,000 pages', textPages(10_000, 100), 'Beleg · 2026-12-22'],
      ['20 MB of contents', textPages(20, 950_000), 'Beleg · 2026-12-22'],
      ['50,000 fonts on a page', manyFonts(50_000), 'Beleg · 2026-12-22'],
      ['a 500-character text', textPages(1, 2_000), long],
      ['a repaired file of 5,000 pages, written again whole', repaired(textPages(5_000, 1_000)), 'Beleg · 2026-12-22'],
      ['a form of 50,000 signature fields', manyFields(50, 1_000), 'Beleg · 2026-12-22'],
    ];
    const before = sample();
    const longest = inputs.map(([, input, text]) => longestStep(input, text));
    const factor = slowdown([...before, ...sample()]);
    for (let i = 0; i < inputs.length; i += 1) expect(longest[i], inputs[i][0]).toBeLessThan(allowance(15, factor, 50));
  });
});
