// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The PDF/A claim of an XMP packet is read in steps that are short, whatever the packet holds: a packet that
// binds many prefixes to the pdfaid namespace, a property whose value is a long run of white space that is never
// closed (as an attribute and as an element). `inspect()` ends at the time limit, an abort takes effect on time,
// and no step of the reading (one call of the generator's `next()`, up to the next turn) is longer than 50 ms
// on the reference machine. A slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Each test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to its
// bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { inspect, PdfToolsError } from '../src/index.ts';
import { analyse } from '../src/document.ts';
import { readArguments } from '../src/options.ts';
import { Work } from '../src/work.ts';
import { claimFile, packet, PDFAID } from './support/claim-packets.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

interface Shape {
  name: string;
  text: string;
}

const PREFIXES = 16_000;
const SPACES = 2_000;

const SHAPES: Shape[] = [
  { name: 'binds many prefixes to the namespace and has no part', text: packet('', Array.from({ length: PREFIXES }, (_, i) => ` xmlns:p${i}="${PDFAID}"`).join('')) },
  { name: 'has a part written as an attribute whose value is a run of white space that is never closed', text: packet('', ` xmlns:id="${PDFAID}" id:part="${' '.repeat(SPACES)}`) },
  { name: 'has a part written as an element whose value is a run of white space that is never closed', text: packet(`<id:part>${' '.repeat(SPACES)}`, ` xmlns:id="${PDFAID}"`) },
];

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `claim-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

/** How the call ended, and when. */
async function settle(bytes: Uint8Array, options?: Parameters<typeof inspect>[1]): Promise<{ end: number; code?: string; resolved: boolean }> {
  try {
    await inspect(bytes, options);
    return { end: performance.now(), resolved: true };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { end: performance.now(), code: error.code, resolved: false };
  }
}

describe('the claim of an XMP packet is read in short steps', () => {
  for (const shape of SHAPES) {
    const bytes = claimFile(shape.text);

    it(`no step of the reading of a packet that ${shape.name} is longer than 50 ms on the reference machine`, () => {
      const snapshot = readArguments(bytes, {});
      const work = new Work(snapshot.limits, snapshot.signal);
      const before = sample();
      const steps = analyse(snapshot, work);
      let longest = 0;
      for (;;) {
        const start = performance.now();
        const step = steps.next();
        longest = Math.max(longest, performance.now() - start);
        if (step.done) break;
        // (Guard: a reading that does not end in 20 s is not waited for.)
        if (longest > 20_000) break;
      }
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      report(`longest step, packet that ${shape.name}`, longest / bound, factor);
      expect(longest).toBeLessThan(bound);
    }, 120_000);

    it(`inspect() of a packet that ${shape.name} ends at the time limit, within 50 ms of it on the reference machine`, async () => {
      const limit = 100;
      const before = sample();
      const start = performance.now();
      const settled = await settle(bytes, { limits: { timeoutMs: limit } });
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      const late = settled.end - start - limit;
      report(`time limit, packet that ${shape.name}`, late / bound, factor);
      // Either the whole call is shorter than the limit, or it ends with TIMEOUT: and in both cases not after the limit.
      if (!settled.resolved) expect(settled.code).toBe('TIMEOUT');
      expect(late).toBeLessThan(bound);
    }, 120_000);

    it(`an abort that comes due during the call takes effect within 50 ms of being due on the reference machine, for a packet that ${shape.name}`, async () => {
      const controller = new AbortController();
      const before = sample();
      const start = performance.now();
      const due = start + 20;
      const timer = setTimeout(() => controller.abort(), 20);
      const settled = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      report(`abort, packet that ${shape.name}`, (settled.end - due) / bound, factor);
      // Either the call ended before the abort was due, or it rejects with ABORTED: and in both cases not after the bound.
      if (!settled.resolved) expect(settled.code).toBe('ABORTED');
      expect(settled.end - due).toBeLessThan(bound);
    }, 120_000);
  }
});
