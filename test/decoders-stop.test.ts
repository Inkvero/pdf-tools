// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Each general-purpose decoder (ASCIIHex, ASCII85, RunLength, LZW), each predictor (TIFF, PNG) and a chain gives
// the event loop a turn inside its loop, and checks the time limit and the abort there: the reading, stopped at
// its first turn inside the decoder by an abort or by the time limit, ends at the next check, without giving
// another turn. Each case is reached through one of the four places where the reader decodes (an object stream,
// a cross-reference stream, the XMP stream, an embedded file). The time bounds are those of the reference
// machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Each test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to its
// bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { PdfToolsError } from '../src/index.ts';
import { analyse } from '../src/document.ts';
import { readArguments } from '../src/options.ts';
import { Work } from '../src/work.ts';
import { CASES, filtered } from './support/filtered.ts';
import { decoding } from './support/decode-hook.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { letters } from './support/encoders.ts';

vi.mock('../src/filters.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/filters.ts')>();
  const { wrapDecode: wrap } = await import('./support/decode-hook.ts');
  return { ...actual, decode: wrap(actual.decode as never) };
});

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `filing-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

// The TIFF predictor over rows longer than one stretch of work (here 40,000 bytes): a row longer than one stretch of work, which
// the predictor walks in spans that may start or end inside a row.
const LONG_ROW = {
  id: 'the TIFF predictor over rows of 40,000 bytes through a cross-reference stream',
  caller: 'xrefstm' as const,
  chain: [{ name: 'FlateDecode' as const, predictor: 2 as const, columns: 40000 }],
  filler: () => letters(200_000, 11),
};

describe('each decoder can be stopped inside its loop', () => {
  for (const c of [...CASES, LONG_ROW]) {
    for (const kind of ['abort', 'timeout'] as const) {
      it(`${kind === 'abort' ? 'an abort' : 'the time limit'} at the first turn inside ${c.id} ends the reading at its next check, within 100 ms on the reference machine`, () => {
        const { bytes } = filtered(c.caller, c.chain, c.filler());
        const controller = new AbortController();
        const snapshot = readArguments(bytes, { signal: controller.signal });
        const work = new Work(snapshot.limits, snapshot.signal);
        decoding.turns = 0;
        decoding.after = undefined;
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
            } else if (decoding.turns > 0) {
              // The first turn the decoder gave.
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
        report(`${kind} inside ${c.id}`, ms / bound, factor);
        expect(turned).toBe(true);
        expect(code).toBe(kind === 'abort' ? 'ABORTED' : 'TIMEOUT');
        expect(turns).toBe(0);
        expect(ms).toBeLessThan(bound);
      });
    }
  }
});
