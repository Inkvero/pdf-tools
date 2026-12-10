// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The filing of object-stream members under the numbers of compressed-object entries is a loop over input-sized
// data: it gives the event loop a turn, and the time limit and an abort stop it on time, wherever the call is
// when they come. The file files 200 000 copies, within the default limits. The time bounds are those of the
// reference machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Each test writes one line past the test runner's capture, pass or fail: the largest ratio of a measured time
// to its bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { inspect, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import type { Reader } from '../src/reader.ts';
import { Work } from '../src/work.ts';
import { doc } from './support/build.ts';
import { copies, readerBeforeObjectStreams } from './support/filing.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** 20 000 object streams of one member, 10 entries naming it: 200 000 copies, 240 003 definitions. */
const bytes = copies(20_000, 10);

/** Points at which the call is stopped, as fractions of the whole call: 0.25 to 0.725, the part where the copies are filed. */
const POINTS = Array.from({ length: 20 }, (_, i) => 0.25 + 0.025 * i);

/** Settles the call and returns when it ended and how. */
async function settle(options?: OpenOptions): Promise<{ start: number; end: number; error?: PdfToolsError }> {
  const start = performance.now();
  try {
    await inspect(bytes, options);
    return { start, end: performance.now() };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { start, end: performance.now(), error };
  }
}

/** How long the whole call takes here (the median of three), with the slowdown of the machine. */
async function whole(): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const { start, end, error } = await settle();
    expect(error).toBeUndefined();
    runs.push(end - start);
  }
  return runs.sort((a, b) => a - b)[1];
}

const report = (name: string, ratios: number[], factor: number): void => {
  writeSync(1, `filing-timed test="${name}" points=${ratios.length} max-ratio=${Math.max(...ratios).toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

describe('the filing of copies under compressed-object entries can be stopped', () => {
  it('timeoutMs at 20 points across the filing: TIMEOUT within 100 ms of the limit on the reference machine', async () => {
    const before = sample();
    const ms = await whole();
    const outcomes: { limit: number; took: number; code?: string }[] = [];
    for (const point of POINTS) {
      const limit = Math.max(1, Math.round(point * ms));
      const { start, end, error } = await settle({ limits: { timeoutMs: limit } });
      outcomes.push({ limit, took: end - start, code: error?.code });
    }
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(100, factor, 300);
    report('timeout', outcomes.map((o) => (o.took - o.limit) / bound), factor);
    for (const o of outcomes) {
      expect(o.code, `timeoutMs ${o.limit}`).toBe('TIMEOUT');
      expect(o.took, `timeoutMs ${o.limit}`).toBeLessThan(o.limit + bound);
    }
  });

  it('an abort at 20 points across the filing: the call settles within 100 ms of it on the reference machine', async () => {
    const before = sample();
    const ms = await whole();
    const outcomes: { at: number; late: number; code?: string }[] = [];
    for (const point of POINTS) {
      const at = Math.max(1, Math.round(point * ms));
      const controller = new AbortController();
      let abortedAt = 0;
      const timer = setTimeout(() => {
        abortedAt = performance.now();
        controller.abort();
      }, at);
      const { start, end, error } = await settle({ signal: controller.signal });
      clearTimeout(timer);
      // From when the abort was due: this bounds both how late the timer ran (the call gives the event loop too
      // few turns) and how long the call took to notice the abort. A call that ended first is not counted.
      if (abortedAt > 0) outcomes.push({ at, late: end - (start + at), code: error?.code });
    }
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(100, factor, 300);
    report('abort', outcomes.map((o) => o.late / bound), factor);
    expect(outcomes.length).toBe(POINTS.length);
    for (const o of outcomes) {
      expect(o.code, `abort at ${o.at} ms`).toBe('ABORTED');
      expect(o.late, `abort at ${o.at} ms`).toBeLessThan(bound);
    }
  });

  it('the event loop gets a turn at least every 100 ms on the reference machine', async () => {
    const before = sample();
    const gaps: number[] = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
    }, 1);
    try {
      await inspect(bytes);
    } finally {
      clearInterval(timer);
    }
    gaps.push(performance.now() - last);
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(100, factor, 300);
    const gap = Math.max(...gaps);
    report('gap', [gap / bound], factor);
    expect(gap).toBeLessThan(bound);
  });
});

describe('the loops at the start of the reading of object streams can be stopped', () => {
  // The reading of object streams starts with three loops: over the cross-reference entries, over the definitions,
  // and over the definitions again to find the members of each object stream. 20 000 objects give each loop about
  // 20 000 items, nearly five times the steps between two checks. Without a cross-reference section the loops that
  // follow these three have nothing to look at, so a turn after the loop over the definitions is one the loop over
  // the members gives.
  const objects = Array.from({ length: 20_000 }, (_, i) => ({ num: 10 + i, body: 'null' }));
  const files = { entries: doc({ objects }), definitions: doc({ objects, xref: 'none' }), members: doc({ objects, xref: 'none' }) };

  type Loop = 'entries' | 'definitions' | 'members';
  /** Which of the three loops the reader is in at a turn: from how many definitions it has looked at for object streams. */
  const loopOf = (reader: Reader): Loop => {
    const seen = (reader as unknown as { readObjectStreamDefs: Set<unknown> }).readObjectStreamDefs.size;
    return seen === 0 ? 'entries' : seen < reader.defs.length ? 'definitions' : 'members';
  };

  /**
   * Reads the object streams of the file for `loop` up to the first turn it gives inside `loop`, then calls `stop` (an abort or
   * a time limit run out) and goes on: returns how the reading ended, how long after `stop` it took, and whether it
   * ended before giving another turn (so still inside the same loop: each loop has far more than one check's
   * worth of items left after its first turn).
   */
  function stopInside(loop: Loop, kind: 'abort' | 'timeout') {
    const limits = { ...DEFAULT_LIMITS };
    const controller = new AbortController();
    const reader = readerBeforeObjectStreams(files[loop], new Work(limits, controller.signal));
    const steps = reader.readObjectStreams();
    for (;;) {
      if (steps.next().done) return { reached: false };
      if (loopOf(reader) === loop) break;
    }
    const start = performance.now();
    if (kind === 'abort') controller.abort();
    else limits.timeoutMs = 0;
    let turns = 0;
    try {
      while (!steps.next().done) turns += 1;
    } catch (error) {
      return { reached: true, code: error instanceof PdfToolsError ? error.code : String(error), ms: performance.now() - start, turns };
    }
    return { reached: true, code: undefined, ms: performance.now() - start, turns };
  }

  for (const loop of ['entries', 'definitions', 'members'] as const) {
    for (const kind of ['abort', 'timeout'] as const) {
      it(`${kind === 'abort' ? 'an abort' : 'the time limit'} inside the loop over the ${loop} ends the reading at its next check, within 100 ms on the reference machine`, () => {
        const before = sample();
        const r = stopInside(loop, kind);
        const factor = slowdown([...before, ...sample()]);
        const bound = allowance(100, factor, 300);
        if (r.reached) report(`${kind} in the loop over the ${loop}`, [r.ms! / bound], factor);
        // The loop gives the event loop a turn: without one there is no point inside it at which to stop.
        expect(r.reached).toBe(true);
        expect(r.code).toBe(kind === 'abort' ? 'ABORTED' : 'TIMEOUT');
        expect(r.turns).toBe(0);
        expect(r.ms).toBeLessThan(bound);
      });
    }
  }
});
