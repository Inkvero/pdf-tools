// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An abort that comes while a merge checks what a page refers to is seen inside those checks: the copy of a page that
// refers to 19 arrays of 49,990 dictionaries (inside the default limits), or to one of 975,000 (with maxObjectValues
// raised), ends with ABORTED soon after the abort, not once every array has been looked at. The checks used to look at
// one array, or at all those one step of the writer met, without a checkpoint: about 150 ms here. Each copy makes
// about a million objects, so each runs twice from a collected heap and the earlier end counts: a late end is there
// in every run, a collection that stops the process in one. The inputs are made in code.

import { copyInput } from '../src/copy.ts';
import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { PdfToolsError } from '../src/errors.ts';
import { checkDocument, InputRules, PAGE_DROPS } from '../src/mergeable.ts';
import { readArguments } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** A one-page price list whose resources refer to `count` arrays of `size` small dictionaries with associated files. */
function priceList(count: number, size: number): Uint8Array {
  const nums = Array.from({ length: count }, (_, i) => 10 + i);
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Properties << /Rows [${nums.map((n) => `${n} 0 R`).join(' ')}] >> >> /Contents 5 0 R >>` },
    { num: 5, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Price list) Tj ET\n' },
    ...nums.map((num) => ({ num, body: `[${'<</AF []>>'.repeat(size)}]` })),
  ];
  return buildPdf({ objects });
}

/**
 * Reads `bytes` and checks it as a merger does, with one budget for the whole add (as `Merger.add` has), then copies
 * its pages and aborts 5 ms after the copy starts: the error and how long after the abort was due it came, in ms.
 */
async function abortedCopy(bytes: Uint8Array, limits: Partial<Limits>): Promise<{ code: string; late: number }> {
  const controller = new AbortController();
  const snapshot = readArguments(bytes, { limits });
  const work = new Work(snapshot.limits, controller.signal);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  const { regular } = await drive(readPages(reader, catalog, 0, leaves), work);
  const { findings, inherited } = await drive(checkDocument(reader, analysis, catalog, leaves, regular, work), work);
  const copy = copyInput(reader, work, catalog, leaves, { count: 0, find: () => undefined }, {
    padToEven: false,
    pageDrops: PAGE_DROPS,
    rules: new InputRules(reader, leaves, findings),
    objects: { room: 2_000_000, limit: 2_000_000 },
    bytes: { room: 500_000_000, limit: 500_000_000 },
    inherited,
  });
  const due = performance.now() + 5;
  const timer = setTimeout(() => controller.abort(), 5);
  try {
    await drive(copy, work);
  } catch (error) {
    clearTimeout(timer);
    return { code: error instanceof PdfToolsError ? error.code : String(error), late: performance.now() - due };
  }
  clearTimeout(timer);
  return { code: 'finished', late: performance.now() - due };
}

describe('an abort during the checks of what a page refers to', () => {
  it('ends the copy soon after it comes, for 19 arrays of 49,990 dictionaries and for one of 975,000', async () => {
    const cases: [string, Uint8Array, Partial<Limits>][] = [
      ['19 arrays of 49,990 dictionaries', priceList(19, 49_990), {}],
      ['one array of 975,000 dictionaries', priceList(1, 975_000), { maxObjectValues: 2_000_000 }],
    ];
    const gc = (globalThis as { gc?: () => void }).gc;
    const before = sample();
    const results: { code: string; late: number }[] = [];
    for (const [, bytes, limits] of cases) {
      const runs: { code: string; late: number }[] = [];
      for (let run = 0; run < 2; run += 1) {
        gc?.();
        runs.push(await abortedCopy(bytes, limits));
      }
      results.push(runs.reduce((a, b) => (b.code === 'ABORTED' && (a.code !== 'ABORTED' || b.late < a.late) ? b : a)));
    }
    const factor = slowdown([...before, ...sample()]);
    for (let i = 0; i < cases.length; i += 1) {
      expect(results[i].code, cases[i][0]).toBe('ABORTED');
      expect(results[i].late, cases[i][0]).toBeLessThan(allowance(15, factor, 50));
    }
  });
});
