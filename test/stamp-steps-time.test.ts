// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The steps of a stamp stay short on large inputs at the default limits: 300 pages, 10,000 pages, 20 MB of page
// contents, one page whose resources hold 50,000 fonts, and a 500-character text broken into 3 lines. Every step of
// the call is timed on its own (the reading included); a loop over pages, objects, entries or content bytes that ran
// without a step would take tens of milliseconds here. The inputs are made in code.

import { readStampArguments } from '../src/options.ts';
import { stampSteps } from '../src/stamp.ts';
import { Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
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

function longestStep(bytes: Uint8Array, text: string): number {
  const snapshot = readStampArguments(bytes, { text, missingGlyph: 'replace' });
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

describe('the steps of a stamp', () => {
  it('stay short on 300 pages, 10,000 pages, 20 MB, 50,000 fonts on a page, and a 500-character text', { timeout: 300_000 }, () => {
    const words = 'Beleg Ayşe Yılmaz durch Đorđe Čolić Rechnung Nummer 2026';
    const long = Array.from({ length: 60 }, () => words.split(' ')).flat().join(' ').slice(0, 500);
    const inputs: [string, Uint8Array, string][] = [
      ['300 pages', textPages(300, 2_000), 'Beleg · 2026-12-22'],
      ['10,000 pages', textPages(10_000, 100), 'Beleg · 2026-12-22'],
      ['20 MB of contents', textPages(20, 950_000), 'Beleg · 2026-12-22'],
      ['50,000 fonts on a page', manyFonts(50_000), 'Beleg · 2026-12-22'],
      ['a 500-character text', textPages(1, 2_000), long],
    ];
    const before = sample();
    const longest = inputs.map(([, input, text]) => longestStep(input, text));
    const factor = slowdown([...before, ...sample()]);
    for (let i = 0; i < inputs.length; i += 1) expect(longest[i], inputs[i][0]).toBeLessThan(allowance(15, factor, 50));
  });
});
