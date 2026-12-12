// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A file whose general-purpose filter stream is long (an ASCIIHex stream of 12 MB) is read by `open()` and by
// `inspect()` through each place where the reader decodes (an object stream, a cross-reference stream, the XMP
// stream, an embedded file), and an abort comes due while it is decoded, or just before the decode ends: the
// call rejects with `ABORTED` within a step of the abort being due, and never resolves with data. A call that
// is short, whose work ends within the time limit, does not reject with `TIMEOUT` for the turn it gives at its
// end. The time bounds are those of the reference machine; a slower machine (see support/pace.ts) gets
// proportionally more, up to a ceiling.
//
// Each test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to its
// bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { inspect, open, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { letters } from './support/encoders.ts';
import { filtered, type Caller } from './support/filtered.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

const CALLERS: Caller[] = ['objstm', 'xrefstm', 'xmp', 'embedded'];

/** A file whose stream is 6 MB of letters as ASCIIHex: 12 MB, a decode of about 200 ms on the reference machine in one step. */
const files = new Map<Caller, Uint8Array>();
const filler = letters(6_000_000, 21);
for (const caller of CALLERS) files.set(caller, filtered(caller, [{ name: 'ASCIIHexDecode' }], filler).bytes);

/** How the call ended and when. */
async function settle(call: typeof open | typeof inspect, bytes: Uint8Array, options?: OpenOptions): Promise<{ end: number; code?: string; resolved: boolean }> {
  try {
    await call(bytes, options);
    return { end: performance.now(), resolved: true };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { end: performance.now(), code: error.code, resolved: false };
  }
}

/** The shortest of three whole calls, in ms. */
async function whole(bytes: Uint8Array): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const start = performance.now();
    const { resolved } = await settle(open, bytes);
    expect(resolved).toBe(true);
    runs.push(performance.now() - start);
  }
  return Math.min(...runs);
}

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `filing-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

describe('an abort that comes due during a decode takes effect on time and is never followed by data', () => {
  const POINTS: [string, number][] = [
    ['inside the decode', 0.4],
    ['just before the decode ends', 0.85],
  ];
  const CALLS: [string, typeof open | typeof inspect][] = [
    ['open', open],
    ['inspect', inspect],
  ];
  for (const caller of CALLERS) {
    for (const [point, fraction] of POINTS) {
      for (const [name, call] of CALLS) {
        it(`${name}() through ${caller}: an abort due ${point} rejects with ABORTED within 50 ms of being due on the reference machine`, async () => {
          const bytes = files.get(caller)!;
          const before = sample();
          const ms = await whole(bytes);
          const controller = new AbortController();
          const start = performance.now();
          const due = start + fraction * ms;
          const timer = setTimeout(() => controller.abort(), fraction * ms);
          const settled = await settle(call, bytes, { signal: controller.signal });
          clearTimeout(timer);
          const factor = slowdown([...before, ...sample()]);
          const bound = allowance(50, factor, 150);
          report(`abort due ${point} in ${name} through ${caller}`, (settled.end - due) / bound, factor);
          expect(settled.resolved).toBe(false);
          expect(settled.code).toBe('ABORTED');
          expect(settled.end - due).toBeLessThan(bound);
        });
      }
    }
  }
});

describe('a call whose work ends within the time limit does not reject with TIMEOUT', () => {
  it('a small file, a limit with a known margin, and the event loop busy for longer than the margin when the call ends', async () => {
    // A small file: the whole call is a few ms of work, shorter than one slice, so the call gives no turn until its end.
    const bytes = filtered('objstm', [{ name: 'ASCIIHexDecode' }], letters(20_000, 31)).bytes;
    for (let i = 0; i < 3; i += 1) await settle(open, bytes);
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const start = performance.now();
      await settle(open, bytes);
      times.push(performance.now() - start);
    }
    const work = Math.max(...times);
    // The work takes `work` ms; the limit leaves it room several times over; a task that holds the event loop for
    // longer than the limit is queued before the call's last turn, so the clock is past the limit when that turn ends.
    const limit = Math.max(40, Math.ceil(8 * work));
    const holds = limit + 30;
    setImmediate(() => {
      const until = performance.now() + holds;
      while (performance.now() < until);
    });
    const settled = await settle(open, bytes, { limits: { timeoutMs: limit } });
    expect(settled.code).toBeUndefined();
    expect(settled.resolved).toBe(true);
  });
});
