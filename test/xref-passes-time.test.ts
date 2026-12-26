// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The passes over every cross-reference entry (reading a table, settling the entries in force, counting the
// definitions a later one replaces, checking the entries for the description) give the event loop a turn every
// 4,096 items and check the time limit and the abort at each: stopped at the first turn inside a pass, the reading
// ends at the next check, without giving another turn. The time bounds are those of the reference machine; a
// slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Each test writes one line past the test runner's capture, pass or fail: the ratio of the measured time to its
// bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { PdfToolsError } from '../src/index.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { Reader } from '../src/reader.ts';
import { Work } from '../src/work.ts';
import { appendUpdate, doc, lastStartxref, latin1 } from './support/build.ts';
import { readerBeforeObjectStreams, run } from './support/filing.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** 20 000 objects and a cross-reference table of as many entries: each pass runs over nearly five times the steps between two checks. */
const bytes = doc({ objects: Array.from({ length: 20_000 }, (_, i) => ({ num: 10 + i, body: 'null' })) });

/**
 * `bytes` with an update: the entries in force are settled from two sections. (With one section and no hybrid stream,
 * its entries are the entries in force as they are, without a pass over them.)
 */
const updated = appendUpdate(bytes, { objects: [{ num: 10, body: '1' }] });

/** A table of 20 000 empty subsection headers (`0 0`), then one subsection of the three objects of a small file. */
const empty = ((): Uint8Array => {
  const head = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
  const pad = (n: number): string => String(n).padStart(10, '0');
  const table = `xref\n${'0 0\n'.repeat(20_000)}0 3\n0000000000 65535 f \n${pad(head.indexOf('1 0 obj'))} 00000 n \n${pad(head.indexOf('2 0 obj'))} 00000 n \n`;
  return latin1(`${head}${table}trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n${head.length}\n%%EOF\n`);
})();

type Steps = Generator<void, unknown, void>;

/** The passes, each started on a reader that has done every step of the reading before it. */
const PASSES: [string, (reader: Reader) => Steps][] = [
  ['reading a cross-reference table', (reader) => (reader as unknown as { readTable(at: number): Steps }).readTable(lastStartxref(bytes))],
  ['reading a table of empty subsections', (reader) => (reader as unknown as { readTable(at: number): Steps }).readTable(lastStartxref(empty))],
  ['settling the entries in force', (reader) => reader.buildChain() as unknown as Steps],
  ['counting the definitions that later ones replace', (reader) => reader.shadowedCount() as unknown as Steps],
  ['checking that every entry is below /Size', (reader) => reader.entriesWithin(20_013) as unknown as Steps],
  ['checking that every entry gives the offset of its object', (reader) => reader.entriesExact() as unknown as Steps],
  ['checking that every object stream is the one in force', (reader) => reader.objectStreamsInForce() as unknown as Steps],
];

/** A reader of `bytes` on `work` that has read what the pass `name` needs before it runs. */
function readerFor(name: string, work: Work): Reader {
  if (name === 'reading a cross-reference table') return new Reader(bytes, work, 0);
  if (name === 'reading a table of empty subsections') return new Reader(empty, work, 0);
  if (name === 'settling the entries in force') {
    const reader = new Reader(updated, work, 0);
    run(reader.scan());
    run(reader.walk());
    run(reader.readXrefStreams());
    run(reader.readScannedHeaders());
    run(reader.readAllTrailers());
    return reader;
  }
  const reader = readerBeforeObjectStreams(bytes, work);
  run(reader.readObjectStreams());
  return reader;
}

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `filing-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

describe('each pass over all cross-reference entries can be stopped inside it', () => {
  for (const [name, start] of PASSES) {
    for (const kind of ['abort', 'timeout'] as const) {
      it(`${kind === 'abort' ? 'an abort' : 'the time limit'} at the first turn while ${name} ends the reading at its next check, within 100 ms on the reference machine`, () => {
        const limits = { ...DEFAULT_LIMITS };
        const controller = new AbortController();
        const reader = readerFor(name, new Work(limits, controller.signal));
        const before = sample();
        const steps = start(reader);
        // A pass that gives no turn returns its result at once, not steps.
        const turned = typeof (steps as { next?: unknown })?.next === 'function' && !steps.next().done;
        let code: string | undefined;
        let turns = 0;
        let ms = 0;
        if (turned) {
          const started = performance.now();
          if (kind === 'abort') controller.abort();
          else limits.timeoutMs = 0;
          try {
            while (!steps.next().done) turns += 1;
          } catch (error) {
            code = error instanceof PdfToolsError ? error.code : String(error);
          }
          ms = performance.now() - started;
        }
        const factor = slowdown([...before, ...sample()]);
        const bound = allowance(100, factor, 300);
        report(`${kind} while ${name}`, ms / bound, factor);
        expect(turned).toBe(true);
        expect(code).toBe(kind === 'abort' ? 'ABORTED' : 'TIMEOUT');
        expect(turns).toBe(0);
        expect(ms).toBeLessThan(bound);
      });
    }
  }
});
