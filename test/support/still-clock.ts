// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A clock that does not move while a function runs, for the tests that count how often a call reads its abort signal.
//
// `drive()` reads the signal after every time slice of the work, so how often a call reads it depends on how fast the
// machine runs it. With the clock held, no slice ever ends and the signal is read only at the fixed checks of the
// library (`checkpoint()`, `abortpoint()` and the turn at the end), so the count is the same on every machine at every
// load. A time limit cannot pass while the clock is held: a test that needs one runs on the real clock.

import { vi, type MockInstance } from 'vitest';

let held: MockInstance<() => number> | undefined;

/** Gives `performance.now` back, whatever state it is in. */
export function releaseClock(): void {
  held?.mockRestore();
  held = undefined;
}

// A failed test cannot leave the clock held for the next test or the next file.
afterEach(releaseClock);

/** Runs `fn` with `performance.now` held at the value it has now; the clock is given back when `fn` ends, however it ends. */
export async function withStillClock<T>(fn: () => Promise<T>): Promise<T> {
  releaseClock();
  const now = performance.now();
  held = vi.spyOn(performance, 'now').mockReturnValue(now);
  try {
    return await fn();
  } finally {
    releaseClock();
  }
}

/**
 * A signal whose `aborted` turns true after it has been read `n` times, and the number of times it was read. With
 * `Number.MAX_SAFE_INTEGER` it never turns true, which counts the reads of a whole call.
 */
export function abortAfter(n: number): { signal: AbortSignal; reads: () => number } {
  let reads = 0;
  const signal = {
    addEventListener() {},
    removeEventListener() {},
    get aborted() {
      reads += 1;
      return reads > n;
    },
  } as unknown as AbortSignal;
  return { signal, reads: () => reads };
}

/**
 * How often `run` reads its signal, counted twice with the clock held: the two counts must be equal, or the clock is not
 * held and the count would depend on the machine.
 */
export async function countReads(run: (signal: AbortSignal) => Promise<unknown>): Promise<number> {
  return withStillClock(async () => {
    const counts: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const counted = abortAfter(Number.MAX_SAFE_INTEGER);
      await run(counted.signal);
      counts.push(counted.reads());
    }
    expect(counts[1], 'the same number of reads on both counts').toBe(counts[0]);
    return counts[0];
  });
}
