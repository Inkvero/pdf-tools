// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Time bounds that follow the speed of the machine. A fixed workload, close to what the reader does (scanning
// bytes, building small strings and objects), is timed in the same process; a machine on which it runs
// twice as slowly as on the reference machine gets twice the time, up to a ceiling set by each test.

import { checkXml } from './xml-yardstick.ts';

/**
 * What one run of the workload takes on the reference machine, in ms: an Apple M2 laptop with nothing else
 * running, where the budget tests' bounds were set. A faster machine keeps those bounds (the factor is at
 * least 1), so that no machine gets less room than the bounds were written for.
 */
const REFERENCE_MS = 16;

const data = new Uint8Array(1 << 20);
for (let i = 0, s = 1; i < data.length; i += 1) {
  s = (s * 1103515245 + 12345) % 2147483648;
  data[i] = s >>> 16;
}

/** The fixed workload; returns a value that depends on all of it, so none of it can be left out. */
function workload(): number {
  let sum = 0;
  for (let round = 0; round < 2; round += 1) {
    let token = '';
    const tokens: { text: string; at: number }[] = [];
    for (let i = 0; i < data.length; i += 1) {
      const c = data[i];
      if (c < 0x30) {
        if (token.length > 0) tokens.push({ text: token, at: i });
        token = '';
      } else if (token.length < 8) {
        token += String.fromCharCode(c);
      }
    }
    for (const t of tokens) sum = (sum + t.text.length + t.at) % 1_000_003;
  }
  return sum;
}

/** Times `n` runs of the workload, in ms each. */
export function sample(n = 3): number[] {
  const times: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const start = performance.now();
    if (workload() < 0) throw new Error('unreachable');
    times.push(performance.now() - start);
  }
  return times;
}

// The first runs compile the workload; they are not counted.
sample(2);

/** How many times slower than the reference machine this one was over `times` (the median), at least 1. */
export function slowdown(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.max(1, median / REFERENCE_MS);
}

// A second workload, for a call that is almost all the XML check: a fixed copy of the released check (see
// xml-yardstick.ts, never updated with src) run on 1 MB of elements with one attribute each. Such a call does not
// follow the first workload from one machine and Node version to the next: on CI runners it took 106 to 208 times
// the first workload, depending on the runner and the Node version, but 87 to 110 times the released check on this
// 1 MB. Because the copy is not the library's code, a slower check in the library does not slow it down.
//
// The workload is driven the way the reader drives its own work: the check's steps run until a slice of
// XML_SLICE_MS has passed, then the event loop gets a turn (setImmediate) before the next slice. On a machine
// busy with other processes, the work after each such turn runs markedly slower than the same work run in one
// go (with four busy processes on an eight-core machine, a 1 MB check took 30 to 38 ms driven this way and 21.6 to
// 21.9 ms in one go, of which only about 2 ms was spent waiting for the turns), and the reader's call slows down
// with it. A workload timed in one go never pays that cost and would leave the call's bound where it is on an
// idle machine.

/**
 * The slice after which the workload gives the event loop a turn, in ms. It mirrors the slice of the reader's
 * drive loop (SLICE_MS in src/work.ts) and must be changed with it. It is written out here rather than imported,
 * so that a change to the reader cannot move its own yardstick.
 */
const XML_SLICE_MS = 8;

/** Runs of the check timed together in one sample: about 130 ms and 15 turns on the reference machine. */
const XML_RUNS = 6;

/**
 * One sample of the XML workload on the reference machine, in ms per run: the median of the samples taken there
 * with nothing else running. A faster machine keeps the bound (the factor is at least 1).
 */
const XML_REFERENCE_MS = 20.5;

let xml: Uint8Array | undefined;

/** Times XML_RUNS runs of the XML workload driven in slices, as described above; returns the ms per run. */
export async function sampleXml(): Promise<number> {
  if (xml === undefined) {
    xml = new Uint8Array(Buffer.from(`<r>${'<a b="c"/>'.repeat(99_999)}</r>`));
    // The first runs compile the check; they are not counted.
    for (let i = 0; i < 2; i += 1) {
      const steps = checkXml(xml, () => {});
      while (!steps.next().done);
    }
  }
  const start = performance.now();
  let slice = start;
  for (let run = 0; run < XML_RUNS; run += 1) {
    const steps = checkXml(xml, () => {});
    for (;;) {
      const step = steps.next();
      if (step.done) {
        // The document is well-formed; the check cannot be left out.
        if (!step.value.wellFormed) throw new Error('unreachable');
        break;
      }
      if (performance.now() - slice > XML_SLICE_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        slice = performance.now();
      }
    }
  }
  return (performance.now() - start) / XML_RUNS;
}

/**
 * How many times slower than the reference machine this one was at the XML workload, at least 1. From the smaller
 * of `samples` (one taken before the call, one after): a sample slowed by something passing must not widen the
 * bound.
 */
export function xmlSlowdown(samples: number[]): number {
  return Math.max(1, Math.min(...samples) / XML_REFERENCE_MS);
}

/** `ms` on the reference machine, scaled by `factor` (from `slowdown` or `xmlSlowdown`), and never more than `ceiling`. */
export function allowance(ms: number, factor: number, ceiling: number): number {
  return Math.min(ms * factor, ceiling);
}
