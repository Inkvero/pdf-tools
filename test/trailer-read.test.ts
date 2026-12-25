// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The scan keeps every `trailer` that stands as a keyword, also in comments, and the reader reads the
// dictionary after each one it has not read yet. When many such keywords stand before one long run of
// comments or whitespace, each read skips the run again: the files below cost far more than their size.
// The reading gives way before each of those trailers, so the event loop keeps turning, an abort is seen,
// and the time limit ends the call on time. The time bounds are those of the reference machine; a slower
// machine (see support/pace.ts) gets proportionally more, up to a ceiling.

import { DEFAULT_LIMITS } from '../src/options.ts';
import { Reader } from '../src/reader.ts';
import { Work } from '../src/work.ts';
import { inspect, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { doc, latin1, text } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** How many `trailer` keywords stand before the run, and how many lines of 12 bytes the run has. */
const KEYWORDS = 2_000;
const LINES = 100_000;
/** One comment line of the run. */
const COMMENT = `%${'x'.repeat(10)}\n`;
/** A small valid document of one page, as text, that the tail is written after. */
const BASE = text(doc());
const DICT = '<< /Size 4 /Root 1 0 R >>\n';

/** A file of BASE and then `tail`. */
const file = (tail: string): Uint8Array => latin1(BASE + tail);

/** Dictionaries in comment lines whose /Prev each points at a line of the run that follows them. */
function prevIntoRun(): string {
  const item = (n: number): string => `%trailer << /Prev ${String(n).padStart(10, '0')} >>\n`;
  const runAt = BASE.length + KEYWORDS * item(0).length;
  let lines = '';
  for (let k = 0; k < KEYWORDS; k += 1) lines += item(runAt + COMMENT.length * k);
  return lines + COMMENT.repeat(LINES);
}

const SHAPES: { name: string; make: () => Uint8Array }[] = [
  { name: '`%trailer` lines, then comment lines', make: () => file('%trailer\n'.repeat(KEYWORDS) + COMMENT.repeat(LINES) + 'startxref\n0\n%%EOF\n') },
  { name: '`%trailer` lines, comment lines, then one dictionary', make: () => file('%trailer\n'.repeat(KEYWORDS) + COMMENT.repeat(LINES) + DICT) },
  { name: '`%trailer` lines, lines of spaces, then one dictionary', make: () => file('%trailer\n'.repeat(KEYWORDS) + `${' '.repeat(11)}\n`.repeat(LINES) + DICT) },
  { name: 'dictionaries in comments whose /Prev points into the comment lines after them', make: () => file(prevIntoRun()) },
  { name: '`%trailer` lines, one line of SP and HT without a line end, then one dictionary', make: () => file('%trailer\n'.repeat(KEYWORDS) + ' \t'.repeat(6 * LINES) + DICT) },
  { name: '`%trailer` lines, then comment lines up to the end of the file', make: () => file('%trailer\n'.repeat(KEYWORDS) + COMMENT.repeat(LINES) + '%'.padEnd(11, 'x')) },
];

/** Settles the call and returns the time it took, when it ended, and the error it ended with. */
async function settle(bytes: Uint8Array, options?: OpenOptions): Promise<{ ms: number; end: number; error?: PdfToolsError }> {
  const start = performance.now();
  try {
    await inspect(bytes, options);
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    const end = performance.now();
    return { ms: end - start, end, error };
  }
  const end = performance.now();
  return { ms: end - start, end };
}

describe('many trailers before one long run: the reading gives way', () => {
  for (const shape of SHAPES) {
    it(`${shape.name}: timeoutMs 30 ends the call with TIMEOUT by 130 ms on the reference machine`, async () => {
      const bytes = shape.make();
      const before = sample();
      const r = await settle(bytes, { limits: { timeoutMs: 30 } });
      const factor = slowdown([...before, ...sample()]);
      expect(r.error?.code).toBe('TIMEOUT');
      expect(r.ms).toBeLessThan(30 + allowance(100, factor, 300));
    });
  }

  it('an abort 100 ms into the call ends it with ABORTED soon after', async () => {
    const bytes = SHAPES[0].make();
    const before = sample();
    const controller = new AbortController();
    let abortedAt = 0;
    const timer = setTimeout(() => {
      abortedAt = performance.now();
      controller.abort();
    }, 100);
    // By 100 ms the steps before the trailers are done (about 25 ms on the reference machine), so the abort
    // falls while they are read. A time limit far beyond the bounds below: only the abort can end the call in time.
    const r = await settle(bytes, { signal: controller.signal, limits: { timeoutMs: 5_000 } });
    clearTimeout(timer);
    const factor = slowdown([...before, ...sample()]);
    expect(r.error?.code).toBe('ABORTED');
    expect(abortedAt).toBeGreaterThan(0);
    expect(r.end - abortedAt).toBeLessThan(allowance(100, factor, 300));
    expect(r.ms).toBeLessThan(100 + allowance(150, factor, 450));
  });

  it('the event loop keeps turning while the trailers are read', async () => {
    const bytes = SHAPES[0].make();
    const before = sample();
    let gap = 0;
    let last = performance.now();
    let on = true;
    const tick = (): void => {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
      if (on) setTimeout(tick, 1);
    };
    setTimeout(tick, 1);
    const r = await settle(bytes, { limits: { timeoutMs: 300 } });
    on = false;
    const factor = slowdown([...before, ...sample()]);
    expect(r.error?.code).toBe('TIMEOUT');
    expect(Math.max(gap, r.end - last)).toBeLessThan(allowance(100, factor, 300));
  });

  it('the same lines with the comment lines first and the `%trailer` lines last are read as before', async () => {
    const plain = await inspect(file(''));
    const result = await inspect(file(COMMENT.repeat(LINES) + '%trailer\n'.repeat(KEYWORDS)));
    // The keywords in comments find no dictionary: the file reads as the document alone, repaired. The lines come
    // after `%%EOF`, so the file does not end as a PDF ends.
    expect(result).toEqual({ ...plain, structure: { ...plain.structure, repaired: true, truncated: true } });
  });
});

describe('the reading of the trailers found by the scan', () => {
  /** A reader of `bytes` that has done every step before the reading of the trailers. */
  function readerBefore(bytes: Uint8Array): Reader {
    const reader = new Reader(bytes, new Work({ ...DEFAULT_LIMITS }, undefined), 0);
    for (const steps of [reader.scan(), reader.walk(), reader.readXrefStreams(), reader.readScannedHeaders()]) while (!steps.next().done);
    return reader;
  }

  /** How often the reading of the trailers gives way before it ends. */
  function yields(reader: Reader): number {
    const steps = reader.readAllTrailers();
    let n = 0;
    while (!steps.next().done) n += 1;
    return n;
  }

  it('gives way once for every trailer it reads, and not for the trailers read already', () => {
    // The document's own trailer is read with its cross-reference table: only the keywords in comments are left.
    expect(yields(readerBefore(file('%trailer\n'.repeat(5) + COMMENT.repeat(3))))).toBe(5);
    expect(yields(readerBefore(file('%trailer << /Size 4 /Root 1 0 R >>\n'.repeat(7))))).toBe(7);
    expect(yields(readerBefore(file('')))).toBe(0);
  });
});
