// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that cost a lot: they must end quickly in a result or a PdfToolsError, under the default
// limits, and an abort must take effect within a bounded time. The time bounds are those of a typical
// developer machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.

import { defaultLimits, inspect, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { allowance, slowdown } from './support/pace.ts';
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

/** Settles the call between two timings of the workload, and returns the larger slowdown with the outcome. */
async function paced(bytes: Uint8Array, options?: OpenOptions, onStart?: () => void) {
  const before = slowdown();
  onStart?.();
  const outcome = await settle(bytes, options);
  return { ...outcome, factor: Math.max(before, slowdown()) };
}

describe('expensive small files, default limits', () => {
  for (const r of REPRODUCERS) {
    it(`${r.name}: ends by its own limits, within 3 s on a typical machine`, async () => {
      const bytes = r.make();
      expect(bytes.length).toBeLessThanOrEqual(20_000_000);
      const { ms, error, factor } = await paced(bytes);
      // A result or a limit of its own, never the default time limit running out.
      expect(error?.code).not.toBe('TIMEOUT');
      expect(ms).toBeLessThan(allowance(3_000, factor, defaultLimits.timeoutMs));
    });

    it(`${r.name}: an abort at 200 ms settles the call within 300 ms on a typical machine`, async () => {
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
      // The timer only runs while the call gives the event loop a turn. If it never ran, the call must have
      // ended before it was due; if it ran, the call was still going and must end as ABORTED, soon after.
      const slack = allowance(300, factor, 1_000);
      if (abortedAt === 0) {
        expect(ms, 'the call never gave the abort a chance to arrive').toBeLessThan(200 + slack);
        return;
      }
      expect(error?.code).toBe('ABORTED');
      expect(end - abortedAt).toBeLessThan(slack);
    });

    it(`${r.name}: timeoutMs 1000 holds within 1 300 ms on a typical machine`, async () => {
      const { ms, error, factor } = await paced(r.make(), { limits: { timeoutMs: 1_000 } });
      expect(ms).toBeLessThan(1_000 + allowance(300, factor, 1_000));
      // A call that did not stop as TIMEOUT must have ended by itself before the limit (give or take the
      // last step after the last check).
      if (error?.code !== 'TIMEOUT') expect(ms).toBeLessThan(1_000 + allowance(100, factor, 300));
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
