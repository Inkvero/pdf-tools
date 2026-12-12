// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The reader of the PDF/A claim gives the event loop a turn inside its own scan, and checks the time limit and
// the abort there: the reading, stopped at the first turn the claim reader gives by an abort or by the time
// limit, ends at the next check, without giving another turn. The analysis is driven by hand; the claim reader
// is the stretch between the end of `Reader.shadowedCount` and the start of the next two stages (the embedded
// files and the e-invoice claim), which are wrapped to say so. A reading that gives no turn inside the claim
// reader fails these tests ("turned" stays false). The time bounds are those of the reference machine; a slower
// machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Two sizes: the first runs in every run (shapes of a size at which a reader that gives no turn is long, and at
// which a reader that checks by time may still be too quick to give one: for it, the second size is the proof);
// the second, set by CLAIM_LARGE=1, is as large as the default limits allow.
//
// Each test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to its
// bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { PdfToolsError } from '../src/index.ts';
import { analyse } from '../src/document.ts';
import { readArguments } from '../src/options.ts';
import { Reader } from '../src/reader.ts';
import { Work } from '../src/work.ts';
import { claimFile, packet, PDFAID } from './support/claim-packets.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** Where the analysis is, as far as the claim reader is concerned. */
const where = vi.hoisted(() => ({ phase: 'before' as 'before' | 'claim' | 'after' }));

vi.mock('../src/embedded.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/embedded.ts')>();
  return {
    ...actual,
    describeEmbeddedFiles: (...args: Parameters<typeof actual.describeEmbeddedFiles>) => {
      where.phase = 'after';
      return actual.describeEmbeddedFiles(...args);
    },
  };
});

vi.mock('../src/xmp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/xmp.ts')>();
  return {
    ...actual,
    eInvoiceClaim: (...args: Parameters<typeof actual.eInvoiceClaim>) => {
      where.phase = 'after';
      return actual.eInvoiceClaim(...args);
    },
  };
});

const shadowed = Reader.prototype.shadowedCount;
Reader.prototype.shadowedCount = function* (this: Reader) {
  const value = yield* shadowed.call(this);
  where.phase = 'claim';
  return value;
};

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `claim-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

const prefixes = (n: number): string => packet('', Array.from({ length: n }, (_, i) => ` xmlns:p${i}="${PDFAID}"`).join(''));
const attributeRun = (n: number): string => packet('', ` xmlns:id="${PDFAID}" id:part="${' '.repeat(n)}`);
const elementRun = (n: number): string => packet(`<id:part>${' '.repeat(n)}`, ` xmlns:id="${PDFAID}"`);

const large = process.env.CLAIM_LARGE === '1';
const SHAPES: { name: string; text: () => string; large?: boolean }[] = [
  { name: 'binds 16,000 prefixes', text: () => prefixes(16_000) },
  { name: 'has a part that is an attribute value of 2,000 white space characters never closed', text: () => attributeRun(2_000) },
  { name: 'has a part that is an element value of 2,000 white space characters never closed', text: () => elementRun(2_000) },
  { name: 'binds 200,000 prefixes', text: () => prefixes(200_000), large: true },
  { name: 'has a part that is an attribute value of 10 MB of white space never closed', text: () => attributeRun(10_000_000), large: true },
  { name: 'has a part that is an element value of 10 MB of white space never closed', text: () => elementRun(10_000_000), large: true },
];

describe('the claim reader can be stopped inside its scan', () => {
  for (const shape of SHAPES) {
    for (const kind of ['abort', 'timeout'] as const) {
      const run = shape.large ? (large ? it : it.skip) : it;
      run(`${kind === 'abort' ? 'an abort' : 'the time limit'} at the first turn inside the claim reader of a packet that ${shape.name} ends the reading at its next check, within 100 ms on the reference machine`, () => {
        const bytes = claimFile(shape.text());
        const controller = new AbortController();
        const snapshot = readArguments(bytes, { signal: controller.signal, limits: shape.large ? { timeoutMs: 600_000 } : undefined });
        const work = new Work(snapshot.limits, snapshot.signal);
        where.phase = 'before';
        const before = sample();
        const steps = analyse(snapshot, work);
        let turned = false;
        let code: string | undefined;
        let turns = 0;
        let started = 0;
        let ms = 0;
        try {
          for (;;) {
            const step = steps.next();
            if (step.done) break;
            if (turned) {
              turns += 1;
            } else if ((where as { phase: string }).phase === 'claim') {
              // The first turn the claim reader gave.
              turned = true;
              started = performance.now();
              if (kind === 'abort') controller.abort();
              else snapshot.limits.timeoutMs = 0;
            }
          }
        } catch (error) {
          code = error instanceof PdfToolsError ? error.code : String(error);
        }
        if (turned) ms = performance.now() - started;
        const factor = slowdown([...before, ...sample()]);
        const bound = allowance(100, factor, 300);
        report(`${kind} inside the claim reader, packet that ${shape.name}`, ms / bound, factor);
        expect(turned).toBe(true);
        expect(code).toBe(kind === 'abort' ? 'ABORTED' : 'TIMEOUT');
        expect(turns).toBe(0);
        expect(ms).toBeLessThan(bound);
      }, 600_000);
    }
  }
});
