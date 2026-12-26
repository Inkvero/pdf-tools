// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An XMP packet with many colons gives the reading a turn at least every 50 ms whether or not a prefix is bound
// to the PDF/A namespace before them (so that the loop for the properties runs over them too), and a stop (an
// abort, the time limit) that comes due while the reader runs over them takes effect within one step. The time bounds are those of the reference machine; a slower machine (see support/pace.ts) gets
// proportionally more, up to a ceiling.
//
// Each test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to its
// bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { PdfToolsError } from '../src/index.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { pdfaClaim } from '../src/pdfa.ts';
import { drive, Work } from '../src/work.ts';
import { COLONS } from './support/header-scan.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

const N = 19_000_000;
/** The packet's bytes, as the reader takes them. */
const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));
/** The third entry: whether the time-limit test runs for the shape (the reading of the first is too short for its limit at the 2 ms floor to tell a reader without a time check from one that finished first). */
const SHAPES: [string, () => Uint8Array, boolean][] = [
  ['a packet with many colons in a comment, no prefix bound', () => utf8(COLONS.inComment(N)), false],
  ['a packet with many colons in a comment after a prefix is bound to the PDF/A namespace', () => utf8(COLONS.afterBinding(N)), true],
];

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `claim-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

/** Reads the claim by hand; the longest step, in ms (the time between two turns). */
function longestStep(text: Uint8Array): number {
  const steps = pdfaClaim(text, () => {});
  let longest = 0;
  for (;;) {
    const start = performance.now();
    const step = steps.next();
    longest = Math.max(longest, performance.now() - start);
    if (step.done) return longest;
  }
}

describe('a packet with many colons gives a turn at least every 50 ms', () => {
  for (const [name, make] of SHAPES) {
    it(`${name}: the longest step is at most 50 ms on the reference machine`, () => {
      const text = make();
      const before = sample();
      const longest = Math.min(longestStep(text), longestStep(text), longestStep(text));
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      report(`longest step: ${name}`, longest / bound, factor);
      expect(longest).toBeLessThan(bound);
    });
  }
});

/** Runs the claim reader under the driver, with the checks of a call; how it ended and when. */
async function settle(text: Uint8Array, limits: typeof DEFAULT_LIMITS, signal?: AbortSignal): Promise<{ end: number; code?: string }> {
  const work = new Work(limits, signal);
  try {
    await drive(pdfaClaim(text, () => work.checkpoint()), work);
    return { end: performance.now() };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { end: performance.now(), code: error.code };
  }
}

describe('a stop that comes due while the reader runs over the colons of a packet takes effect within one step', () => {
  for (const [name, make, timeLimit] of SHAPES) {
    it(`${name}: an abort due at a quarter of the time of the reading ends it with ABORTED within 50 ms of being due, on the reference machine`, async () => {
      const text = make();
      const before = sample();
      let total = Infinity;
      for (let i = 0; i < 2; i += 1) {
        const start = performance.now();
        const { end, code } = await settle(text, { ...DEFAULT_LIMITS });
        expect(code).toBeUndefined();
        total = Math.min(total, end - start);
      }
      const controller = new AbortController();
      const delay = total / 4;
      const start = performance.now();
      setTimeout(() => controller.abort(), delay);
      const { end, code } = await settle(text, { ...DEFAULT_LIMITS }, controller.signal);
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      const late = end - (start + delay);
      report(`abort: ${name}`, late / bound, factor);
      expect(code === undefined || code === 'ABORTED').toBe(true);
      expect(late).toBeLessThan(bound);
    }, 60_000);
    it.runIf(timeLimit)(`${name}: a time limit at a quarter of the time of the reading ends it with TIMEOUT within 50 ms of the limit, on the reference machine`, async () => {
      const text = make();
      const before = sample();
      let total = Infinity;
      for (let i = 0; i < 2; i += 1) {
        const start = performance.now();
        const { end, code } = await settle(text, { ...DEFAULT_LIMITS });
        expect(code).toBeUndefined();
        total = Math.min(total, end - start);
      }
      const limit = Math.max(2, Math.floor(total / 4));
      const start = performance.now();
      const { end, code } = await settle(text, { ...DEFAULT_LIMITS, timeoutMs: limit });
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      const late = end - (start + limit);
      report(`time limit: ${name}`, late / bound, factor);
      // A reading that ends before the limit is due (the timed run was more than four times faster than the faster of the
      // two measuring runs, for example after the code warmed up between them) resolves with no code and is no fault;
      // its lateness is negative. A reading that ended with no code after the limit was due was not stopped by it: it may
      // be late by one slice of work at most, where one that stops with TIMEOUT is held to the bound of the step.
      expect(code === undefined || code === 'TIMEOUT').toBe(true);
      if (code === undefined) expect(late).toBeLessThan(allowance(10, factor, 30));
      else expect(late).toBeLessThan(bound);
    }, 60_000);
  }
});
