// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that cost a lot: they must end quickly in a result or a PdfToolsError, under the default
// limits, and an abort must take effect within a bounded time. The time bounds are those of the reference
// machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.

import { inspect, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { REPRODUCERS } from './support/reproducers.ts';
import { expectCode } from './support/tools.ts';

/** Settles the call and returns the time it took and when it ended. */
async function settle(bytes: Uint8Array, options?: OpenOptions): Promise<{ ms: number; end: number; error?: PdfToolsError }> {
  const start = performance.now();
  try {
    await inspect(bytes, options);
    const end = performance.now();
    return { ms: end - start, end };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    const end = performance.now();
    return { ms: end - start, end, error };
  }
}

/**
 * Settles the call between timings of the workload (three runs before, three after), and returns the
 * slowdown over all six (their median) with the outcome.
 */
async function paced(bytes: Uint8Array, options?: OpenOptions, onStart?: () => void) {
  const before = sample();
  onStart?.();
  const outcome = await settle(bytes, options);
  return { ...outcome, factor: slowdown([...before, ...sample()]) };
}

describe('expensive small files, default limits', () => {
  for (const r of REPRODUCERS) {
    it(`${r.name}: ends by its own limits, within 3 s on the reference machine`, async () => {
      const bytes = r.make();
      expect(bytes.length).toBeLessThanOrEqual(20_000_000);
      const { ms, error, factor } = await paced(bytes);
      // A result or a limit of its own, never the default time limit running out.
      expect(error?.code).not.toBe('TIMEOUT');
      expect(ms).toBeLessThan(allowance(3_000, factor, 6_000));
    });

    it(`${r.name}: an abort at 200 ms settles the call by 500 ms on the reference machine`, async () => {
      const bytes = r.make();
      const controller = new AbortController();
      let abortedAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { ms, end, error, factor } = await paced(bytes, { signal: controller.signal }, () => {
        timer = setTimeout(() => {
          abortedAt = performance.now();
          controller.abort();
        }, 200);
      });
      clearTimeout(timer);
      // The abort must settle the call soon after it was due, however long the call would run: this bounds
      // both how late the timer ran (the call gives the event loop too few turns) and how long the call took
      // to notice the abort.
      expect(ms).toBeLessThan(200 + allowance(300, factor, 900));
      // The timer only runs while the call gives the event loop a turn, and the call checks the signal right
      // after each turn, so a call still running when the timer ran must end as ABORTED.
      if (abortedAt > 0) {
        expect(error?.code).toBe('ABORTED');
        expect(end - abortedAt).toBeLessThan(allowance(100, factor, 300));
      }
    });

    it(`${r.name}: timeoutMs 1000 ends the call by 1 150 ms on the reference machine`, async () => {
      const { ms, factor } = await paced(r.make(), { limits: { timeoutMs: 1_000 } });
      // Whether it stops as TIMEOUT or ends by itself first, it ends close to the limit, never past 1 300 ms.
      expect(ms).toBeLessThan(1_000 + allowance(150, factor, 300));
    });
  }

  it('counts the cross-reference entries of all sections against maxObjects', async () => {
    const error = await expectCode(inspect(REPRODUCERS[0].make()), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjects');
  });

  it('stops one object with too many values', async () => {
    const error = await expectCode(inspect(REPRODUCERS[2].make()), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjectValues');
  });
});
