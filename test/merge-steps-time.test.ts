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
//
// A step's time is its own: its wall time less the pauses of the garbage collector that fall inside it, as Node
// reports them (performance entries of type 'gc', each a pause of the main thread, on the performance.now() clock).
// A collection starts when the heap reaches a limit set from what is live, so where one lands depends on how much
// reading holds: holding less moves a collection of what the copy leaves behind into the copy, in both runs alike.
// Such a pause is not work of a step. Nothing else is taken off, so a step that itself runs long is still long (the
// last test checks that).

import { PerformanceObserver } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { copyInput } from '../src/copy.ts';
import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { checkDocument, InputRules, PAGE_DROPS } from '../src/mergeable.ts';
import { readArguments } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** The collector's pauses seen so far, as [start, end] on the performance.now() clock. */
const pauses: [number, number][] = [];
const observer = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) pauses.push([e.startTime, e.startTime + e.duration]);
});
beforeAll(() => observer.observe({ entryTypes: ['gc'] }));
afterAll(() => observer.disconnect());

/** Runs `steps` to the end: its value and when each step started and ended. */
function timed<T>(steps: Generator<void, T, void>): { value: T; spans: [number, number][] } {
  const spans: [number, number][] = [];
  for (;;) {
    const start = performance.now();
    const step = steps.next();
    spans.push([start, performance.now()]);
    if (step.done) return { value: step.value, spans };
  }
}

/**
 * Each step of `spans` with its wall time, the time of the collector's pauses the runtime reported inside it, and its
 * own time (the one less the other), in ms. (The observer reports pauses after the fact: the event loop gets a turn
 * first, and what is still queued is taken.) Only reported pauses are taken off: a step inside which no pause was
 * reported keeps all of its wall time.
 */
async function ownTimes(spans: [number, number][]): Promise<{ wall: number; paused: number; own: number }[]> {
  await sleep(0);
  for (const e of observer.takeRecords()) pauses.push([e.startTime, e.startTime + e.duration]);
  const inRun = pauses.filter(([, end]) => end >= spans[0][0]).sort((x, y) => x[0] - y[0]);
  pauses.length = 0;
  return spans.map(([start, end]) => {
    let paused = 0;
    for (const [ps, pe] of inRun) {
      if (ps >= end) break;
      paused += Math.max(0, Math.min(end, pe) - Math.max(start, ps));
    }
    return { wall: end - start, paused, own: end - start - paused };
  });
}

/** The longest own time and the longest wall time of the steps in `spans`, in ms. */
async function longestOwn(spans: [number, number][]): Promise<{ own: number; wall: number }> {
  let own = 0;
  let wall = 0;
  for (const t of await ownTimes(spans)) {
    own = Math.max(own, t.own);
    wall = Math.max(wall, t.wall);
  }
  return { own, wall };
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
  const { own } = await longestOwn([...checked.spans, ...copied.spans]);
  return own;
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

  it('count a step that is long by itself as long, and take off only a pause the runtime reports inside a step', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    // The longest of the steps, by wall time.
    const longestOf = async (spans: [number, number][]) => (await ownTimes(spans)).reduce((x, y) => (y.wall > x.wall ? y : x));

    // A step that spins for 100 ms on whole numbers, looking at the clock only every 100,000 rounds, so that it
    // allocates next to nothing, and a step that waits 100 ms without running at all. In neither is a collection
    // reported, and all of each is its own: well over the 50 ms the merge's steps are held to. (A collection still
    // under way from the tests before could end inside a step: one is run to its end first.)
    function* busy(): Generator<void, number, void> {
      yield;
      const until = performance.now() + 100;
      let x = 1;
      while (performance.now() < until) for (let k = 0; k < 100_000; k += 1) x = (x * 31 + k) | 0;
      yield;
      return x;
    }
    function* blocked(): Generator<void, number, void> {
      yield;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      yield;
      return 0;
    }
    for (const long of [busy, blocked]) {
      gc?.();
      const step = await longestOf(timed(long()).spans);
      expect(step.paused, long.name).toBe(0);
      expect(step.own, long.name).toBe(step.wall);
      expect(step.own, long.name).toBeGreaterThanOrEqual(95);
    }

    // A step that only collects a heap that holds much: the runtime reports the pause, and it is not the step's own.
    if (!gc) return;
    const held = Array.from({ length: 1_000_000 }, (_, i) => ({ i, name: `row ${i}` }));
    function* collect(): Generator<void, number, void> {
      yield;
      gc!();
      yield;
      return held.length;
    }
    const collected = await longestOf(timed(collect()).spans);
    expect(collected.paused).toBeGreaterThan(0);
    expect(collected.own).toBeLessThan(collected.wall);
  });
});
