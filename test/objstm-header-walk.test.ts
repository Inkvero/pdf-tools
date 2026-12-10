// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A stream may be an object stream whatever its /Type, so the reader looks at every candidate of its /N and /First,
// following a reference through every definition of the object it names. Those walks are counted with the other
// steps of the reading of object streams: the event loop gets its turns, and the time limit and an abort stop the
// reading on time, however many streams refer to however many definitions. The time bounds are those of the
// reference machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Each timed test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to
// its bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { PdfToolsError } from '../src/index.ts';
import { PdfRef } from '../src/values.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import type { Reader } from '../src/reader.ts';
import { Work } from '../src/work.ts';
import { filingPdf, hubHeaders, longestWalk, readerBeforeObjectStreams, referredHeaders } from './support/filing.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

const report = (name: string, ratios: number[], factor: number): void => {
  writeSync(1, `filing-timed test="${name}" points=${ratios.length} max-ratio=${Math.max(...ratios).toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

/** Reads the object streams of `reader` to the end; returns the longest step (the time between two turns), in ms, and the number of turns. */
function longestStep(reader: Reader): { longest: number; turns: number } {
  const steps = reader.readObjectStreams();
  let longest = 0;
  let turns = 0;
  for (;;) {
    const start = performance.now();
    const step = steps.next();
    longest = Math.max(longest, performance.now() - start);
    if (step.done) return { longest, turns };
    turns += 1;
  }
}

describe('streams whose /N and /First refer to objects with many definitions', () => {
  const shapes: [string, () => Uint8Array][] = [
    // Each reading takes about 1 s on the reference machine, so that a slow runner stays far from the time limit.
    ['8 000 streams and 8 000 definitions of the object they refer to', () => referredHeaders(8_000, 8_000)],
    ['3 500 streams, each through an object of its own to one object of 3 500 definitions', () => hubHeaders(3_500, 3_500)],
  ];
  for (const [name, make] of shapes) {
    it(`${name}: the reading of object streams gives a turn at least every 100 ms on the reference machine`, () => {
      const reader = readerBeforeObjectStreams(make());
      const before = sample();
      const { longest } = longestStep(reader);
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(100, factor, 300);
      report(`turns: ${name}`, [longest / bound], factor);
      expect(longest).toBeLessThan(bound);
    });
  }

  it('one stream with 8 candidates of its /N and a /First that leads to 110 000 definitions: no step longer than 50 ms on the reference machine', () => {
    const reader = readerBeforeObjectStreams(longestWalk('references', 110_000));
    const before = sample();
    const { longest } = longestStep(reader);
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(50, factor, 150);
    report('the longest walk', [longest / bound], factor);
    expect(longest).toBeLessThan(bound);
  });

  it('one stream with 8 candidates of its /N: the definitions its /First leads to are looked at once, not once for each candidate', () => {
    // Object 7 (/N) has the 8 candidates; object 5 (/First) has the other 9 988 definitions, each `null`.
    const reader = readerBeforeObjectStreams(longestWalk('null', 10_000));
    const fives = reader.definitionsOf(5).length;
    const lookup = reader.definitionsOf.bind(reader);
    let looked = 0;
    reader.definitionsOf = (num: number) => {
      const list = lookup(num);
      if (num === 5) looked += list.length;
      return list;
    };
    longestStep(reader);
    expect(fives).toBe(9_988);
    // One walk: each definition of object 5 once.
    expect(looked).toBe(fives);
  });

  // 20 000 streams after 20 000 definitions of object 5: the definitions loop reaches the streams once it has looked
  // at the 20 002 objects before them (the catalog, the page tree and the definitions).
  for (const kind of ['abort', 'timeout'] as const) {
    it(`${kind === 'abort' ? 'an abort' : 'the time limit'} at a turn among the walks ends the reading at its next check, within 100 ms on the reference machine`, () => {
      const limits = { ...DEFAULT_LIMITS };
      const controller = new AbortController();
      const reader = readerBeforeObjectStreams(referredHeaders(20_000, 20_000), new Work(limits, controller.signal));
      const seen = (): number => (reader as unknown as { readObjectStreamDefs: Set<unknown> }).readObjectStreamDefs.size;
      const before = sample();
      const steps = reader.readObjectStreams();
      let reached = false;
      for (;;) {
        if (steps.next().done) break;
        if (seen() > 20_002 && seen() < reader.defs.length) {
          reached = true;
          break;
        }
      }
      const start = performance.now();
      if (kind === 'abort') controller.abort();
      else limits.timeoutMs = 0;
      let code: string | undefined;
      let turns = 0;
      try {
        while (!steps.next().done) turns += 1;
      } catch (error) {
        code = error instanceof PdfToolsError ? error.code : String(error);
      }
      const ms = performance.now() - start;
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(100, factor, 300);
      report(`${kind} among the walks`, [ms / bound], factor);
      expect(reached).toBe(true);
      expect(code).toBe(kind === 'abort' ? 'ABORTED' : 'TIMEOUT');
      expect(turns).toBe(0);
      expect(ms).toBeLessThan(bound);
    });
  }
});

describe('one walk through the definitions of an object', () => {
  it('counts each definition at most once, however many paths reach it', () => {
    // Object 5 refers to about 70 objects, each of which refers to the same 70 objects: about 5 000 definitions,
    // each reached by about 70 paths.
    const reader = readerBeforeObjectStreams(longestWalk('paths', 5_000));
    const cost = { n: 0 };
    reader.numbers(new PdfRef(5, 0), cost);
    expect(cost.n).toBeGreaterThan(4_900);
    expect(cost.n).toBeLessThanOrEqual(reader.defs.length);
  });
});

describe('a member of an object stream: a turn between its value and the rest of its slot', () => {
  it('each member gives two turns: one before its value is read, one after', () => {
    const turns = (members: number): number => {
      const reader = readerBeforeObjectStreams(filingPdf([{ num: 4, members: Array.from({ length: members }, (_, i) => 100 + i) }], [{}]));
      return longestStep(reader).turns;
    };
    expect(turns(1_001) - turns(1)).toBe(2 * 1_000);
  });
});
