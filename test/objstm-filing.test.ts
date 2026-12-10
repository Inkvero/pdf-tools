// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A member of an object stream is filed under its own number and again under the number of every
// compressed-object entry that names its stream and index. Each such copy is a definition and counts against
// maxObjects like any other; a copy is filed once per number, however many entries or sections name it. Every
// file is made in code (support/filing.ts).

import { writeSync } from 'node:fs';
import { inspect } from '../src/index.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { Reader } from '../src/reader.ts';
import { Work } from '../src/work.ts';
import { copies, definitionsOf, filingPdf, MEMBER, repeatedEntry, type Entries, type Stream } from './support/filing.ts';
import { expectCode } from './support/tools.ts';

/** Inspects `bytes` and writes how long it took past the test runner's capture, so that slow runners show in CI logs. */
async function timedInspect(name: string, bytes: Uint8Array, maxObjects?: number) {
  const start = performance.now();
  try {
    return await inspect(bytes, maxObjects === undefined ? undefined : { limits: { maxObjects } });
  } finally {
    writeSync(1, `filing-shape name="${name}" bytes=${bytes.length} ms=${Math.round(performance.now() - start)}\n`);
  }
}

describe('copies filed under compressed-object entries count against maxObjects', () => {
  // streams x entries: every entry files a copy of every member.
  const refused: [number, number][] = [
    [50, 20_000],
    [100, 50_000],
    [200, 99_000],
    [400, 100_000],
    [5_000, 1_000],
    [50_000, 4],
    // Three definitions over the default limit of 250 000.
    [1_000, 248],
  ];
  for (const [streams, entries] of refused) {
    it(`${streams} object streams of one member, ${entries} entries naming it: refused, maxObjects`, async () => {
      const error = await expectCode(timedInspect(`${streams} x ${entries}`, copies(streams, entries)), 'LIMIT_EXCEEDED');
      expect(error.details.limit).toBe('maxObjects');
      expect(error.message).toContain('too many objects');
    });
  }

  const admitted: [number, number][] = [
    [1, 10],
    [10, 1_000],
    [20, 10_000],
    [2_000, 100],
    [20_000, 10],
    [1, 249_990],
  ];
  for (const [streams, entries] of admitted) {
    const n = definitionsOf(streams, entries);
    it(`${streams} object streams of one member, ${entries} entries naming it: inspected, ${n} definitions counted`, async () => {
      const bytes = copies(streams, entries);
      const result = await timedInspect(`${streams} x ${entries}`, bytes);
      expect(result.structure.objectStreams).toBe(true);
      // Exactly n definitions: read within maxObjects n, refused at one fewer. (With one stream the entries are
      // as many as the definitions, and their count may be the one that passes first.)
      await expect(inspect(bytes, { limits: { maxObjects: n } })).resolves.toEqual(result);
      const error = await expectCode(inspect(bytes, { limits: { maxObjects: n - 1 } }), 'LIMIT_EXCEEDED');
      expect(error.details.limit).toBe('maxObjects');
      if (streams > 1) expect(error.message).toContain('too many objects');
    });
  }

  it('100 000 object streams of one member and 1 000 sections each with an entry naming it: inspected', async () => {
    const result = await timedInspect('repeated entry, 100000 x 1000', repeatedEntry(100_000, 1_000));
    expect(result.structure.objectStreams).toBe(true);
    expect(result.structure.revisions).toBe(1_000);
  });
});

describe('the sets of the filing are bounded by the existing limits', () => {
  it('the copies filed: one more definition each, refused at one fewer than all of them', async () => {
    // 2 streams x 50 entries: 100 copies, 107 definitions. The set that finds a copy already filed holds one key
    // per definition read from an object stream or filed, so it is bounded by maxObjects.
    const bytes = copies(2, 50);
    await expect(inspect(bytes, { limits: { maxObjects: 107 } })).resolves.toBeDefined();
    const error = await expectCode(inspect(bytes, { limits: { maxObjects: 106 } }), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjects');
    expect(error.message).toContain('too many objects');
  });

  it('the entries already walked: bounded by the entries of all sections, which count against maxObjects', async () => {
    // 100 sections, each with entries 5 to 54 naming members of their own number (nothing is filed): 100 x 55
    // entries in all, the first 4 numbers and the stream of each section included, 5 500 + 100 x 4 = 5 900.
    const entries: Entries = {};
    for (let i = 0; i < 50; i += 1) entries[5 + i] = [4, i];
    const bytes = filingPdf([{ num: 4, members: Array.from({ length: 50 }, (_, i) => 5 + i) }], Array.from({ length: 100 }, () => entries));
    const listed = 100 * (5 + 50);
    await expect(inspect(bytes, { limits: { maxObjects: listed } })).resolves.toBeDefined();
    const error = await expectCode(inspect(bytes, { limits: { maxObjects: listed - 1 } }), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjects');
    expect(error.message).toContain('too many cross-reference entries');
  });
});

describe('a copy is filed once per number', () => {
  /** A reader of `bytes` that has read the object streams, through the steps of the analysis before them. */
  function readerAfterObjectStreams(bytes: Uint8Array): Reader {
    const reader = new Reader(bytes, new Work({ ...DEFAULT_LIMITS }, undefined), 0);
    const run = <T,>(steps: Generator<void, T, void>): T => {
      for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
      }
    };
    run(reader.scan());
    run(reader.walk());
    run(reader.readXrefStreams());
    run(reader.readScannedHeaders());
    run(reader.readAllTrailers());
    for (;;) {
      const found = run(reader.checkXrefOffsets());
      if (found === 0 && run(reader.readXrefStreams()) === 0) break;
    }
    run(reader.rereadStreams());
    run(reader.classifyObjWords());
    reader.buildChain();
    run(reader.checkTrailers());
    reader.openEncryption(undefined);
    run(reader.readObjectStreams());
    return reader;
  }

  /** The definitions of each number: how many, and the (object stream order, index) of each one read from a stream. */
  function filed(streams: Stream[], sections: Entries[], nums: number[]): Record<number, string[]> {
    const reader = readerAfterObjectStreams(filingPdf(streams, sections));
    const order = new Map(reader.defs.filter((d) => d.value !== null && typeof d.value === 'object' && 'stream' in d.value && d.num === 4).map((d, i) => [d, i]));
    const out: Record<number, string[]> = {};
    for (const num of nums) out[num] = reader.definitionsOf(num).map((d) => (d.container ? `stream ${order.get(d.container)} index ${d.index}` : 'direct'));
    return out;
  }

  const one: Stream[] = [{ num: 4, members: [MEMBER] }];
  const two: Stream[] = [
    { num: 4, members: [MEMBER] },
    { num: 4, members: [MEMBER] },
  ];

  it('one member named by two entries of one section: one copy under each number', () => {
    expect(filed(one, [{ 5: [4, 0], 6: [4, 0] }], [5, 6, MEMBER])).toEqual({ 5: ['stream 0 index 0'], 6: ['stream 0 index 0'], [MEMBER]: ['stream 0 index 0'] });
  });

  it('one member named by the same entry in two sections: one copy', () => {
    expect(filed(one, [{ 5: [4, 0] }, { 5: [4, 0] }], [5, MEMBER])).toEqual({ 5: ['stream 0 index 0'], [MEMBER]: ['stream 0 index 0'] });
  });

  it('two object streams of one number: one copy of each member', () => {
    expect(filed(two, [{ 5: [4, 0] }], [5, MEMBER])).toEqual({ 5: ['stream 0 index 0', 'stream 1 index 0'], [MEMBER]: ['stream 0 index 0', 'stream 1 index 0'] });
  });

  it('two object streams of one number, named by two entries in each of two sections: one copy of each under each number', () => {
    const entries: Entries = { 5: [4, 0], 6: [4, 0] };
    expect(filed(two, [entries, entries], [5, 6])).toEqual({ 5: ['stream 0 index 0', 'stream 1 index 0'], 6: ['stream 0 index 0', 'stream 1 index 0'] });
  });

  it('a member already of the entry\'s number at that index: no copy of it, a copy of the other stream\'s member', () => {
    const streams: Stream[] = [
      { num: 4, members: [5] },
      { num: 4, members: [MEMBER] },
    ];
    expect(filed(streams, [{ 5: [4, 0] }, { 5: [4, 0] }], [5, MEMBER])).toEqual({ 5: ['stream 0 index 0', 'stream 1 index 0'], [MEMBER]: ['stream 1 index 0'] });
  });
});
