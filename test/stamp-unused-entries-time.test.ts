// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A file whose cross-reference table has many in-use entries for numbers nothing refers to, all leading into one run
// of white space just under 1 MiB long: before the stamp writes an ordinary update it checks that every reader passes
// over each such entry, which means looking past the white space for an object header. Each run is scanned once, so
// the check takes no longer per entry than a look, and it checks the time and the abort every 64 KiB inside a run.

import { analyse, type Reading } from '../src/document.ts';
import type { PdfToolsError } from '../src/errors.ts';
import { readArguments, readStampArguments } from '../src/options.ts';
import { stamp } from '../src/index.ts';
import { stampSteps } from '../src/stamp.ts';
import { checkUpdatable } from '../src/update.ts';
import type { PdfRef } from '../src/values.ts';
import { Work } from '../src/work.ts';

/** A one-page file with `entries` unused in-use entries, all at the start of `run` bytes of white space. */
function unusedEntries(entries: number, run: number): Uint8Array {
  const content = '0 0 1 rg 20 120 60 60 re f';
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  for (const [i, body] of bodies.entries()) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  }
  const spaces = out.length;
  out += `${' '.repeat(run)}x\n`;
  const xref = out.length;
  const entry = (offset: number): string => `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `xref\n0 ${5 + entries}\n0000000000 65535 f \n${offsets.map(entry).join('')}${entry(spaces).repeat(entries)}`;
  out += `trailer\n<< /Size ${5 + entries} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

const RUN = (1 << 20) - 16;

/** The longest of the stamp's steps, in ms, and how many steps the call gave. */
function longestStep(bytes: Uint8Array, timeoutMs?: number): { longest: number; steps: number } {
  const snapshot = readStampArguments(bytes, { text: 'Received', ...(timeoutMs ? { timeoutMs } : {}) });
  const steps = stampSteps(snapshot, new Work(snapshot.limits, undefined));
  let longest = 0;
  for (let n = 0; ; n += 1) {
    const start = performance.now();
    const step = steps.next();
    longest = Math.max(longest, performance.now() - start);
    if (step.done) return { longest, steps: n };
  }
}

describe('many unused entries leading into one long run of white space', () => {
  it('are stamped in short steps', { timeout: 300_000 }, () => {
    // Each input runs twice after a collection, and the shorter longest step counts: a pause of the garbage collector
    // falls into whichever step is running, while a step that really grew is long both times.
    const gc = (globalThis as { gc?: () => void }).gc;
    for (const [entries, timeoutMs] of [[2_048, undefined], [4_096, 60_000]] as const) {
      const bytes = unusedEntries(entries, RUN);
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 2; run += 1) {
        gc?.();
        best = Math.min(best, longestStep(bytes, timeoutMs).longest);
      }
      expect(best, `${entries} entries`).toBeLessThan(50);
    }
  });

  it('honour an abort within one step while the entries are checked', { timeout: 300_000 }, async () => {
    // Fewer entries than above: the reading before the check takes about 2 ms per entry, and the check is the same.
    const bytes = unusedEntries(64, RUN);
    /** The check of the cross-reference chain on `bytes`, read under a work with `signal`. */
    const check = (signal: AbortSignal | undefined): Generator<void, void, void> => {
      const snapshot = readArguments(bytes, undefined);
      const work = new Work(snapshot.limits, signal);
      const reading: Partial<Reading> = {};
      const steps = analyse(snapshot, work, reading);
      while (!steps.next().done);
      return checkUpdatable(reading.reader!, reading.reader!.trailer.Root as PdfRef);
    };
    let count = 0;
    for (const steps = check(undefined); !steps.next().done; ) count += 1;
    // One step for each 64 KiB of the run, scanned once.
    expect(count).toBeGreaterThanOrEqual(15);
    expect(count).toBeLessThan(40);
    // Aborted after each of its steps: the next step throws ABORTED at once.
    for (let at = 0; at < count; at += 1) {
      const controller = new AbortController();
      const steps = check(controller.signal);
      for (let n = 0; n < at; n += 1) steps.next();
      controller.abort();
      const start = performance.now();
      let error: unknown;
      try {
        steps.next();
      } catch (e) {
        error = e;
      }
      expect(performance.now() - start, `step ${at}`).toBeLessThan(50);
      expect((error as PdfToolsError | undefined)?.code, `step ${at}`).toBe('ABORTED');
    }
    // And through the call: stamped as before.
    expect((await stamp(bytes, { text: 'Received' })).report.pages).toBe(1);
  });
});
