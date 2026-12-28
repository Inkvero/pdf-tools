// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The checks of a stamp over the page tree and the contents, and the reading of a JPEG's markers, keep their steps
// short on shapes that make them repeat work: pages whose /Parent leads into one long chain outside the tree, one
// page reached through many nodes with equal (not shared) large /Resources, pages whose /Parent names another node
// with an equal large /Resources, pages with /Resources null at the bottom of a deep tree or of a comb, pages written
// directly after a long run of other /Kids entries, a page with tens of thousands of empty content streams, a page
// under a chain of 200,000 nodes without /Rotate, and a
// JPEG of 50 MB of fill bytes (the default maxBytes). Each would repeat a walk, a comparison or a scan for every page (or run one long scan) if
// nothing were kept or counted. The inputs are made in code.
//
// What is measured. The stamp's own steps are cut by a count, not by the clock (`TreeChecks.due()` gives way once
// every 4,096 calls of a loop over the tree), so what each step does is counted: the look-ups in a dictionary
// (`PdfDict.get`) and the references followed (`Reader.resolve`) between two turns of the stamp's generator. The
// count is the same on every machine, so a step that walks, compares or scans in proportion to the input shows as a
// count in the tens of thousands or more, whatever the speed of the runner. Each input has a cap on the most calls in
// one step (see CAPS). The count is taken with the clock held still (support/still-clock.ts), which also makes the
// split between the reading's steps and the stamp's exact.
//
// The reading's steps are still timed, on the real clock, and held to 50 ms (the reading is not part of the counted
// work). A step's time is its own: its wall time less the pauses of the garbage collector that fall inside it, as Node
// reports them (performance entries of type 'gc', each a pause of the main thread, on the performance.now() clock).
// The chains of 200,000 nodes make heaps on which a collection stops the process for tens of milliseconds. Such a
// pause is not work of a step. Nothing else is taken off, so a step that itself runs long is still long (the last
// test checks that). The longest own time of the stamp's steps is printed for each input, not asserted.

import { writeSync } from 'node:fs';
import { PerformanceObserver } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { analyse } from '../src/document.ts';
import { readJpeg } from '../src/jpeg.ts';
import { DEFAULT_IMAGE_LIMITS, DEFAULT_LIMITS, readStampArguments } from '../src/options.ts';
import { stampSteps } from '../src/stamp.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { Reader } from '../src/reader.ts';
import { PdfDict } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { withStillClock } from './support/still-clock.ts';

/** How many steps `steps` gives before it ends. */
function stepCount(steps: Generator<void, unknown, void>): number {
  let n = 0;
  while (!steps.next().done) n += 1;
  return n;
}

/** The collector's pauses seen so far, as [start, end] on the performance.now() clock. */
const pauses: [number, number][] = [];
const observer = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) pauses.push([e.startTime, e.startTime + e.duration]);
});
beforeAll(() => observer.observe({ entryTypes: ['gc'] }));
afterAll(() => observer.disconnect());

/** Runs `steps` to the end: when each step started and ended, and the error it ended with, if any. */
function timed(steps: Generator<void, unknown, void>): { spans: [number, number][]; error: unknown } {
  const spans: [number, number][] = [];
  for (;;) {
    const start = performance.now();
    let done: boolean | undefined;
    try {
      done = steps.next().done;
    } catch (error) {
      spans.push([start, performance.now()]);
      return { spans, error };
    }
    spans.push([start, performance.now()]);
    if (done) return { spans, error: undefined };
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
  const inRun = spans.length > 0 ? pauses.filter(([, end]) => end >= spans[0][0]).sort((x, y) => x[0] - y[0]) : [];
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

/** The longest own time of the steps in `spans`, in ms (0 when there are none). */
async function longestOwn(spans: [number, number][]): Promise<number> {
  return (await ownTimes(spans)).reduce((longest, t) => Math.max(longest, t.own), 0);
}

/**
 * The longest own time of the reading's steps (the first `reading` steps of the call) and of the stamp's own work (the
 * steps after them; see stamp-steps-time.test.ts), in ms, on the real clock, and how the call ended.
 */
async function longestSteps(bytes: Uint8Array, reading: number): Promise<{ reading: number; stamp: number; error: unknown }> {
  const snapshot = readStampArguments(bytes, { text: 'Received 2026-12-23', missingGlyph: 'replace' });
  const { spans, error } = timed(stampSteps(snapshot, new Work(snapshot.limits, undefined)));
  const times = await ownTimes(spans);
  const longest = (from: number, to: number): number => times.slice(from, to).reduce((l, t) => Math.max(l, t.own), 0);
  return { reading: longest(0, reading), stamp: longest(reading, times.length), error };
}

/** The calls of `PdfDict.get` and of `Reader.resolve` made so far while the wrappers are in place. */
let calls = 0;
const originals = { get: PdfDict.prototype.get, resolve: Reader.prototype.resolve };

/** Gives `PdfDict.prototype.get` and `Reader.prototype.resolve` back, whatever state they are in. */
function uncount(): void {
  PdfDict.prototype.get = originals.get;
  Reader.prototype.resolve = originals.resolve;
}

// A failed test cannot leave the counters in place for the next test or the next file.
afterEach(uncount);

/**
 * The number of steps the reading takes, the most calls (of `PdfDict.get` and `Reader.resolve`) in one of the stamp's
 * own steps after them, and how the call ended. Counted with the clock held still, so that the reading's steps are
 * the same in number in every run and the split is exact. The wrappers (plain counters that call the originals, not
 * a spy that keeps every call) are in place only while the stamp's generator runs.
 */
async function countedSteps(bytes: Uint8Array): Promise<{ reading: number; most: number; error: unknown }> {
  return withStillClock(async () => {
    const snapshot = readStampArguments(bytes, { text: 'Received 2026-12-23', missingGlyph: 'replace' });
    const reading = stepCount(analyse({ bytes: snapshot.bytes, limits: snapshot.limits, signal: undefined, password: undefined }, new Work(snapshot.limits, undefined)));
    const steps = stampSteps(snapshot, new Work(snapshot.limits, undefined));
    const perStep: number[] = [];
    let error: unknown;
    PdfDict.prototype.get = function (this: PdfDict, key: string) {
      calls += 1;
      return originals.get.call(this, key);
    };
    Reader.prototype.resolve = function (this: Reader, v: Parameters<Reader['resolve']>[0]) {
      calls += 1;
      return originals.resolve.call(this, v);
    };
    try {
      for (;;) {
        calls = 0;
        let done: boolean | undefined;
        try {
          done = steps.next().done;
        } catch (e) {
          perStep.push(calls);
          error = e;
          break;
        }
        perStep.push(calls);
        if (done) break;
      }
    } finally {
      uncount();
    }
    return { reading, most: perStep.slice(reading).reduce((most, n) => Math.max(most, n), 0), error };
  });
}

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
const refs = (nums: number[]): string => nums.map((n) => `${n} 0 R`).join(' ');
const range = (n: number, from = 0, by = 1): number[] => Array.from({ length: n }, (_, i) => from + by * i);

/**
 * `n` pages whose /Parent names the first of a chain of 255 /Pages dictionaries outside the tree, the last with the
 * values the listing node gives (a /Parent that leads to none of them would be refused).
 */
function parentChains(n: number): Uint8Array {
  const first = 300;
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [${refs(range(n, first))}] /Count ${n} /MediaBox [0 0 300 200] /Resources << >> >>` },
  ];
  for (let i = 0; i < 255; i += 1) objects.push({ num: 3 + i, body: i < 254 ? `<< /Type /Pages /Parent ${4 + i} 0 R >>` : '<< /Type /Pages /MediaBox [0 0 300 200] /Resources << >> >>' });
  for (let i = 0; i < n; i += 1) objects.push({ num: first + i, body: '<< /Type /Page /Parent 3 0 R >>' });
  return buildPdf({ objects });
}

/** One page listed `per` times in each of `nodes` nodes, each with its own direct /Resources of `values` values, all equal. */
function equalResources(nodes: number, per: number, values: number): Uint8Array {
  const big = `<< /Font << /F1 3 0 R >> /Pad [${' 0'.repeat(values)} ] >>`;
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [${refs(range(nodes, 10))}] /Count ${nodes * per} /MediaBox [0 0 300 200] >>` },
    { num: 3, body: FONT },
    { num: 4, body: '<< /Type /Page /Parent 10 0 R >>' },
  ];
  for (let i = 0; i < nodes; i += 1) objects.push({ num: 10 + i, body: `<< /Type /Pages /Parent 2 0 R /Count ${per} /Resources ${big} /Kids [${' 4 0 R'.repeat(per)} ] >>` });
  return buildPdf({ objects });
}

/** `n` pages under a node with a large direct /Resources, each with a /Parent naming another node whose /Resources is an equal object. */
function parentOtherNode(n: number, values: number): Uint8Array {
  const big = `<< /Font << /F1 5 0 R >> /Pad [${' 0'.repeat(values)} ] >>`;
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids [${refs(range(n, 100, 2))}] /Count ${n} /MediaBox [0 0 300 200] /Resources ${big} >>` },
    { num: 3, body: '<< /Type /Pages /Kids [] /Count 0 /Resources 8 0 R /MediaBox [0 0 300 200] >>' },
    { num: 5, body: FONT },
    { num: 8, body: big },
  ];
  for (let i = 0; i < n; i += 1) {
    objects.push({ num: 100 + 2 * i, body: `<< /Type /Page /Parent 3 0 R /Contents ${101 + 2 * i} 0 R >>` }, { num: 101 + 2 * i, dict: '', stream: 'BT /F1 18 Tf 72 150 Td (Page) Tj ET' });
  }
  return buildPdf({ objects });
}

/** A chain of `depth` nodes, the last holding `n` pages with /Resources null; no /Resources anywhere above. */
function deepNullResources(depth: number, n: number): Uint8Array {
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 10 0 R >>' }];
  const last = 10 + depth - 1;
  const pages = last + 1;
  for (let i = 0; i < depth; i += 1) {
    const num = 10 + i;
    const kids = num === last ? refs(range(n, pages)) : `${num + 1} 0 R`;
    objects.push({ num, body: `<< /Type /Pages${i === 0 ? ' /MediaBox [0 0 300 200]' : ` /Parent ${num - 1} 0 R`} /Kids [${kids}] /Count ${n} >>` });
  }
  for (let k = 0; k < n; k += 1) objects.push({ num: pages + k, body: `<< /Type /Page /Parent ${last} 0 R /Resources null >>` });
  return buildPdf({ objects });
}

/**
 * A comb of `n` nodes: node k holds page k and node k + 1; every page has /Resources null, no node has /Resources.
 * With `outside`, each page's /Parent names one node outside the tree with the root's /MediaBox, so the /Parent chain
 * is one link and the page is stamped; without it, each names the node that lists it, and a page more than 255 links
 * below the root's /MediaBox is refused.
 */
function combNullResources(n: number, outside: boolean): Uint8Array {
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }];
  const other = 2 + 2 * n;
  if (outside) objects.push({ num: other, body: '<< /Type /Pages /MediaBox [0 0 300 200] >>' });
  for (let k = 0; k < n; k += 1) {
    const node = 2 + 2 * k;
    const next = k < n - 1 ? ` ${node + 2} 0 R` : '';
    objects.push(
      { num: node, body: `<< /Type /Pages${k > 0 ? ` /Parent ${node - 2} 0 R` : ' /MediaBox [0 0 300 200]'} /Count ${n - k} /Kids [${node + 1} 0 R${next}] >>` },
      { num: node + 1, body: `<< /Type /Page /Parent ${outside ? other : node} 0 R /Resources null >>` },
    );
  }
  return buildPdf({ objects });
}

/** A node whose /Kids holds `nulls` nulls, then `n` pages written directly in it, each with its /Parent. */
function directPagesLongKids(nulls: number, n: number): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [${' null'.repeat(nulls)}${' << /Type /Page /Parent 2 0 R /Contents 3 0 R >>'.repeat(n)} ] /Count ${n} /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> >>` },
      { num: 3, dict: '', stream: 'BT /F1 18 Tf 72 150 Td (Direct page) Tj ET' },
      { num: 5, body: FONT },
    ],
  });
}

/** One page whose /Contents holds one stream of text and `n` empty streams. */
function manyEmptyStreams(n: number): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents [4 0 R ${refs(range(n, 10))}] >>` },
    { num: 4, dict: '', stream: 'BT /F1 18 Tf 72 150 Td (Many streams) Tj ET' },
    { num: 5, body: FONT },
  ];
  for (let i = 0; i < n; i += 1) objects.push({ num: 10 + i, dict: '', stream: '' });
  return buildPdf({ objects });
}

/**
 * One page under a chain of `depth` /Pages nodes: the look-up of the nearest /Rotate key walks it. With `outside`, the
 * only /Rotate is on the root, and the page's /Parent names one node outside the tree with the same /Rotate (the
 * /Parent chain one link, the page stamped); without it, there is no /Rotate anywhere and the page's /Parent names
 * the node that lists it (a chain past 255 links with /CropBox and /Rotate not found: refused).
 */
function deepChain(depth: number, outside: boolean): Uint8Array {
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }];
  for (let k = 2; k < depth + 2; k += 1) objects.push({ num: k, body: `<</Type/Pages/Kids[${k + 1} 0 R]${k > 2 ? `/Parent ${k - 1} 0 R` : outside ? '/Rotate 0' : ''}/Count 1>>` });
  const other = depth + 4;
  if (outside) objects.push({ num: other, body: '<< /Type /Pages /Rotate 0 >>' });
  objects.push({ num: depth + 2, body: `<< /Type /Page /Parent ${outside ? other : depth + 1} 0 R /MediaBox [0 0 300 200] /Resources << >> /Contents ${depth + 3} 0 R >>` }, { num: depth + 3, dict: '', stream: '0 0 1 rg 100 100 50 50 re f' });
  return buildPdf({ objects });
}

/**
 * The most calls of `PdfDict.get` and `Reader.resolve` allowed in one step of the stamp's own work, for each input of
 * the test below in its order: twice the most counted in one step on the library as it stands. Counted by running
 * the test's own `countedSteps` on each input (clock held, a counter on those two methods, the most per step taken
 * over the steps after the reading's) on Node 22, 24 and 26, which agree exactly: 10,012; 3,190; 4,236; 10,008;
 * 3,729; 50,012; 7,172; 8,192; 3,944; 4,096 in that order. A step that stopped giving way (a loop over the tree
 * without its step, or a look-up whose result is not kept and so walks a whole chain again) counts in the tens of
 * thousands to the millions on the chains of 200,000 nodes and 33,785 on the 10,000 pages under one chain of 255,
 * against these caps; a count of zero fails too, so that a counter that counts nothing cannot pass. A change in the
 * library that moves the work of a step changes the counts on purpose, and these numbers with them.
 */
const CAPS = [20_024, 6_380, 8_472, 20_016, 7_458, 100_024, 14_344, 16_384, 7_888, 8_192];

describe('the page-tree and contents checks of a stamp', () => {
  it('keep their steps short on chains, equal resources, deep trees, long /Kids and many empty streams', { timeout: 300_000 }, async () => {
    const inputs: [string, Uint8Array][] = [
      ['10,000 pages whose /Parent leads into one chain of 255 nodes', parentChains(10_000)],
      ['one page reached 10,000 times through 10 nodes with equal /Resources of 50,000 values', equalResources(10, 1_000, 50_000)],
      ['3,000 pages whose /Parent names a node with an equal /Resources of 50,000 values', parentOtherNode(3_000, 50_000)],
      ['10,000 pages with /Resources null under a chain of 20,000 nodes', deepNullResources(20_000, 10_000)],
      ['a comb of 5,000 pages with /Resources null, their /Parent outside', combNullResources(5_000, true)],
      ['10,000 direct pages after 40,000 other /Kids entries', directPagesLongKids(40_000, 10_000)],
      ['one page with 95,000 empty content streams', manyEmptyStreams(95_000)],
      ['one page under a chain of 200,000 /Pages nodes, /Rotate on the root only, its /Parent outside', deepChain(200_000, true)],
      ['a comb of 5,000 pages with /Resources null, refused past 255 /Parent links', combNullResources(5_000, false)],
      ['one page under a chain of 200,000 /Pages nodes without /Rotate, refused past 255 /Parent links', deepChain(200_000, false)],
    ];
    expect(inputs.length).toBe(CAPS.length);
    // Each input runs once counted (clock held), which gives the reading's step count and the work of each of the
    // stamp's steps, and twice on the real clock, which times the reading's steps and the stamp's own (printed, not
    // asserted).
    const gc = (globalThis as { gc?: () => void }).gc;
    const counted: Awaited<ReturnType<typeof countedSteps>>[] = [];
    const longest: Awaited<ReturnType<typeof longestSteps>>[] = [];
    for (const [, input] of inputs) {
      gc?.();
      const c = await countedSteps(input);
      counted.push(c);
      // The reading's steps are timed twice after a collection and the shorter counts: a pause of the garbage
      // collector that the runtime does not report as one falls into whichever step is running, while a step that
      // really grew is long both times.
      let best: Awaited<ReturnType<typeof longestSteps>> | undefined;
      for (let run = 0; run < 2; run += 1) {
        gc?.();
        const got = await longestSteps(input, c.reading);
        best = best ? { reading: Math.min(best.reading, got.reading), stamp: Math.min(best.stamp, got.stamp), error: got.error } : got;
      }
      longest.push(best!);
    }
    for (let i = 0; i < inputs.length; i += 1) {
      expect.soft(counted[i].most, `${inputs[i][0]}: the calls of PdfDict.get and Reader.resolve in the stamp's busiest step`).toBeLessThanOrEqual(CAPS[i]);
      expect.soft(counted[i].most, `${inputs[i][0]}: the counter saw calls in the stamp's steps`).toBeGreaterThan(0);
      expect.soft(longest[i].reading, `${inputs[i][0]}: the reading's steps`).toBeLessThan(50);
      writeSync(1, `stamp-tree test="${inputs[i][0]}" most-calls=${counted[i].most} cap=${CAPS[i]} reading-ms=${longest[i].reading.toFixed(1)} stamp-ms=${longest[i].stamp.toFixed(1)}\n`);
    }
    // The shapes that readers read alike are stamped, up to the limits on what the stamp writes, which are met after
    // the checks have run: the pages whose /Parent names a node with an equal /Resources (equal values, not the same
    // object) each get their own copy of that large /Resources, past maxAddedBytes; the node holding 10,000 direct
    // pages, each stamped, would have more values than maxObjectValues.
    const limits: Record<number, string> = { 2: 'maxAddedBytes', 5: 'maxObjectValues' };
    // A page whose /Parent chain goes on past 255 links while one of the inherited keys is still not found along it is
    // refused, the chain not followed further: the deep tree and the second comb (their /MediaBox on the root, more
    // than 255 links up from the deepest pages) and the second 200,000-node chain (no /CropBox or /Rotate anywhere).
    const parent: Record<number, number> = { 3: 1, 8: 256, 9: 1 };
    // Both runs of each input end as stated.
    for (const [which, runs] of [['counted run', counted], ['timed run', longest]] as const) {
      runs.forEach((l, i) => {
        const name = `${inputs[i][0]} (${which})`;
        if (limits[i]) expect(l.error, name).toMatchObject({ code: 'LIMIT_EXCEEDED', details: { limit: limits[i] } });
        else if (parent[i]) expect(l.error, name).toMatchObject({ code: 'DAMAGED', details: { reason: PAGE_TREE_REASONS.parent, page: parent[i] } });
        else expect(l.error, name).toBeUndefined();
      });
    }
  });

  it('keeps the steps of reading a JPEG short over a long run of fill bytes', { timeout: 120_000 }, async () => {
    const bytes = new Uint8Array(50_000_000).fill(0xff);
    bytes[1] = 0xd8;
    const before = sample();
    const { spans, error } = timed(readJpeg(bytes, DEFAULT_IMAGE_LIMITS, new Work({ ...DEFAULT_LIMITS, timeoutMs: DEFAULT_IMAGE_LIMITS.timeoutMs }, undefined)));
    const longest = await longestOwn(spans);
    const factor = slowdown([...before, ...sample()]);
    // Fill bytes up to the end, with no marker after them.
    expect(error).toMatchObject({ code: 'IMAGE_INVALID', details: { reason: 'jpeg-markers' } });
    expect(longest).toBeLessThan(allowance(15, factor, 50));
  });

  it('count a step that is long by itself as long, and take off only a pause the runtime reports inside a step', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    // The longest of the steps, by wall time.
    const longestOf = async (spans: [number, number][]) => (await ownTimes(spans)).reduce((x, y) => (y.wall > x.wall ? y : x));

    // A step that spins for 100 ms on whole numbers, looking at the clock only every 100,000 rounds, so that it
    // allocates next to nothing, and a step that waits 100 ms without running at all. In neither is a collection
    // reported, and all of each is its own: well over the 50 ms the stamp's steps are held to at most. (A collection
    // still under way from the tests before could end inside a step: one is run to its end first.)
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
