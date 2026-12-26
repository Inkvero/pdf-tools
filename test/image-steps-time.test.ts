// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// imageToPdf gives the event loop a turn often on large images at the default limits: a 12-megapixel JPEG, a 4,000 by
// 3,000 RGBA PNG, and the same interlaced. The longest delay of the event loop while each call runs is measured; a
// loop over rows, pixels or bytes that ran without a turn would block it for tens of milliseconds. The images are
// made in code, before the measuring starts.

import { monitorEventLoopDelay } from 'node:perf_hooks';
import { imageToPdf } from '../src/index.ts';
import { bigJpeg, bigRgbaPng } from './support/images.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** The longest the event loop waited, in ms, while `run` ran. */
async function longestBlock(run: () => Promise<unknown>): Promise<number> {
  const h = monitorEventLoopDelay({ resolution: 5 });
  h.enable();
  try {
    await run();
  } finally {
    h.disable();
  }
  return h.max / 1e6;
}

describe('imageToPdf on large images', () => {
  it('never blocks the event loop long: 12 MP JPEG, 4,000 x 3,000 RGBA PNG, the same interlaced', { timeout: 300_000 }, async () => {
    const inputs: [string, Uint8Array][] = [
      ['12 MP JPEG', await bigJpeg(4000, 3000)],
      ['4,000 x 3,000 RGBA PNG', bigRgbaPng(4000, 3000)],
      ['4,000 x 3,000 RGBA PNG, interlaced', bigRgbaPng(4000, 3000, true)],
    ];
    const before = sample();
    const blocks: number[] = [];
    for (const [, input] of inputs) blocks.push(await longestBlock(() => imageToPdf(input)));
    const factor = slowdown([...before, ...sample()]);
    // The histogram's resolution adds up to 5 ms to what it reports.
    for (let i = 0; i < inputs.length; i += 1) expect(blocks[i], inputs[i][0]).toBeLessThan(allowance(25, factor, 50) + 5);
  });
});
