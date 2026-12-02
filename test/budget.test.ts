// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that cost a lot: they must end quickly in a result or a PdfToolsError, under the default
// limits, and an abort must take effect within a bounded time.

import { inspect, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { REPRODUCERS } from './support/reproducers.ts';
import { expectCode } from './support/tools.ts';

/** Settles the call and returns the time it took. */
async function settle(bytes: Uint8Array, options?: OpenOptions): Promise<{ ms: number; error?: PdfToolsError }> {
  const start = performance.now();
  try {
    await inspect(bytes, options);
    return { ms: performance.now() - start };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { ms: performance.now() - start, error };
  }
}

describe('expensive small files, default limits', () => {
  for (const r of REPRODUCERS) {
    it(`${r.name}: ends within 3 s`, async () => {
      const bytes = r.make();
      expect(bytes.length).toBeLessThanOrEqual(20_000_000);
      const { ms } = await settle(bytes);
      expect(ms).toBeLessThan(3_000);
    });

    it(`${r.name}: an abort at 200 ms settles the call by 500 ms`, async () => {
      const bytes = r.make();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 200);
      const { ms } = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      expect(ms).toBeLessThan(500);
    });

    it(`${r.name}: timeoutMs 1000 holds within 1 300 ms`, async () => {
      const { ms } = await settle(r.make(), { limits: { timeoutMs: 1_000 } });
      expect(ms).toBeLessThan(1_300);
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
