// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The steps of a merge's own work on an input stay short whatever one value of it holds: a string of 10 MB, an
// array of 40,000 short strings, or a page tree that is a long chain of nodes. Each step of the checks and of the
// copy is timed on its own, after the input is read and its page tree walked (the reader's own work, which reads one
// object in one step, is not timed here). If a value were written, decoded or hashed in one step, or each page looked
// up its attributes through the whole chain, one step would take tens of milliseconds. So would the checks of what a
// page reaches, if they looked at a large value in one step, or at many in one step: 19 arrays of 49,990 dictionaries
// that a page refers to (1.9 million values, inside the default limits), or one of 975,000 (with maxObjectValues
// raised). Those inputs make about a million objects each: each is copied twice from a collected heap and the
// shorter longest step counts, since a long step of the copy is there in every run and a collection that stops the
// process lands in one. The inputs are made in code.

import { copyInput } from '../src/copy.ts';
import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { checkDocument, InputRules, PAGE_DROPS } from '../src/mergeable.ts';
import { readArguments } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { drive, Work } from '../src/work.ts';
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

/** The longest step of the merge's own work on `bytes` once it is read and its pages found: the checks and the copy. */
async function longestStep(bytes: Uint8Array, limits: Partial<Limits> = {}): Promise<number> {
  const snapshot = readArguments(bytes, { limits });
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  const { regular } = await drive(readPages(reader, catalog, 0, leaves), work);
  const checked = timed(checkDocument(reader, analysis, catalog, leaves, regular, work));
  const { findings, inherited } = checked.value;
  const copied = timed(
    copyInput(reader, work, catalog, leaves, { count: 0, find: () => undefined }, {
      padToEven: false,
      pageDrops: PAGE_DROPS,
      rules: new InputRules(reader, leaves, findings),
      objects: { room: 2_000_000, limit: 2_000_000 },
      bytes: { room: 500_000_000, limit: 500_000_000 },
      inherited,
    }),
  );
  expect(copied.value.pages.length).toBe(leaves.length);
  return Math.max(checked.longest, copied.longest);
}

/** A one-page price list whose page reaches one object, `body`, through its resources. */
const listWith = (body: string): Uint8Array =>
  buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Properties << /MC0 4 0 R >> >> /Contents 5 0 R >>' },
      { num: 4, body },
      { num: 5, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Price list) Tj ET\n' },
    ],
  });

/** An array of `n` small dictionaries with associated files (left out by a merge, so each is made anew). */
const rows = (n: number): string => `[${'<</AF []>>'.repeat(n)}]`;

/** A one-page price list that refers, from its resources, to 19 arrays of 49,990 dictionaries: `how` they are listed. */
function referring(how: 'array' | 'entries' | 'annotations'): Uint8Array {
  const nums = Array.from({ length: 19 }, (_, i) => 10 + i);
  const list = nums.map((n) => `${n} 0 R`);
  const resources = how === 'array' ? `/Properties << /Rows [${list.join(' ')}] >>` : how === 'entries' ? `/Properties << ${list.map((r, i) => `/R${i} ${r}`).join(' ')} >>` : '';
  const annots = how === 'annotations' ? `/Annots [${list.join(' ')}]` : '';
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> ${annots} /Contents 5 0 R >>` },
    { num: 5, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Price list) Tj ET\n' },
    ...nums.map((num) => ({
      num,
      body: how === 'annotations' ? `<< /Type /Annot /Subtype /Square /Rect [0 0 10 10] /Rows ${rows(49_980)} >>` : rows(49_990),
    })),
  ];
  return buildPdf({ objects });
}

/** A one-page price list with one array of 975,000 dictionaries: referred to, on the page itself, or on the node above it. */
function holding(where: 'referred' | 'page' | 'node'): Uint8Array {
  const big = rows(975_000);
  const resources = where === 'referred' ? '<< /Properties << /Rows 10 0 R >> >>' : `<< /Properties << /Rows ${big} >> >>`;
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 ${where === 'node' ? `/Resources ${resources}` : ''} >>` },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ${where === 'node' ? '' : `/Resources ${resources}`} /Contents 5 0 R >>` },
    { num: 5, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Price list) Tj ET\n' },
  ];
  if (where === 'referred') objects.push({ num: 10, body: big });
  return buildPdf({ objects });
}

/** A registration form of 4 pages under a chain of `depth` nodes of the page tree, the media box and the resources at its top. */
function chain(depth: number): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 10 0 R >>' },
    { num: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Registration form) Tj ET\n' },
  ];
  const pages = [0, 1, 2, 3].map((k) => 10 + depth + k);
  for (let i = 0; i < depth; i += 1) {
    const kids = i < depth - 1 ? `${11 + i} 0 R` : pages.map((p) => `${p} 0 R`).join(' ');
    const top = i === 0 ? '/MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Rotate 90' : `/Parent ${9 + i} 0 R`;
    objects.push({ num: 10 + i, body: `<</Type/Pages/Kids[${kids}]/Count 4 ${top}>>` });
  }
  for (const p of pages) objects.push({ num: p, body: `<</Type/Page/Parent ${9 + depth} 0 R/Contents 4 0 R>>` });
  return buildPdf({ objects });
}

describe('the steps of a merge, inside one value', () => {
  it('stay short for a string of 10 MB, literal or hex, for 40,000 short strings, and for a deep page tree', async () => {
    const inputs: [string, Uint8Array][] = [
      ['a literal string of 10 MB with escapes', listWith(`<< /Note (${'Price per unit \\(net\\)\\n'.repeat(450_000)}) >>`)],
      ['a hex string of 10 MB', listWith(`<< /Note <${'4f6b'.repeat(2_500_000)}> >>`)],
      ['40,000 short strings', listWith(`[${Array.from({ length: 40_000 }, (_, i) => `(Item ${i}: ${'a'.repeat(180)})`).join(' ')}]`)],
      ['a chain of 150,000 nodes', chain(150_000)],
    ];
    const before = sample();
    const longest: number[] = [];
    for (const [, input] of inputs) longest.push(await longestStep(input));
    const factor = slowdown([...before, ...sample()]);
    for (let i = 0; i < inputs.length; i += 1) expect(longest[i], inputs[i][0]).toBeLessThan(allowance(15, factor, 50));
  });

  it('stay short for the checks of 19 arrays of 49,990 dictionaries that a page refers to, and of one of 975,000', async () => {
    const inputs: [string, () => Uint8Array, Partial<Limits>][] = [
      ['19 references in an array of the resources', () => referring('array'), {}],
      ['19 references as entries of the resources', () => referring('entries'), {}],
      ['19 annotations', () => referring('annotations'), {}],
      ['one array of 975,000 dictionaries referred to', () => holding('referred'), { maxObjectValues: 2_000_000 }],
      ['one array of 975,000 dictionaries on the page', () => holding('page'), { maxObjectValues: 2_000_000 }],
      ['one array of 975,000 dictionaries on the node above the page', () => holding('node'), { maxObjectValues: 2_000_000 }],
    ];
    const gc = (globalThis as { gc?: () => void }).gc;
    const before = sample();
    const longest: number[] = [];
    for (const [, make, limits] of inputs) {
      const bytes = make();
      let best = Infinity;
      for (let run = 0; run < 2; run += 1) {
        gc?.();
        best = Math.min(best, await longestStep(bytes, limits));
      }
      longest.push(best);
    }
    const factor = slowdown([...before, ...sample()]);
    for (let i = 0; i < inputs.length; i += 1) expect(longest[i], inputs[i][0]).toBeLessThan(allowance(15, factor, 50));
  });
});
