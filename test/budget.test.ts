// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that cost a lot: they must end quickly in a result or a PdfToolsError, under the default
// limits, and an abort must take effect within a bounded time. The time bounds are those of the reference
// machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.

import { writeSync } from 'node:fs';
import { inspect, open, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { allowance, sample, sampleXml, slowdown, xmlSlowdown } from './support/pace.ts';
import { LOOP_SHAPES, REPRODUCERS, SHARED_SHAPES } from './support/reproducers.ts';
import { expectCode } from './support/tools.ts';

/** The median of `values`. */
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1];

/**
 * The longest the event loop may wait for a turn, nine times in ten, during a call marked `longCall`, in ms. A
 * fixed bound, not scaled by the machine's speed: a reader that gives way every few ms keeps it far below this
 * even on a loaded machine (at most about 20 ms measured on eight cores also running eight busy loops), and one
 * that gives way only every 150 ms is three times above it. The largest wait is bounded as well, separately.
 */
const LONG_CALL_P90_MS = 50;

/** The 90th percentile of `values` (nearest rank). */
const p90 = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.ceil(0.9 * values.length) - 1];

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

/**
 * As `paced`, with the slowdown taken from the XML workload (see support/pace.ts), for a call that is almost all the
 * XML check: one sample before the call, one after, and the smaller of the two (returned as `calibration`, in ms).
 */
async function pacedByXml(bytes: Uint8Array) {
  const before = await sampleXml();
  const outcome = await settle(bytes);
  const after = await sampleXml();
  return { ...outcome, factor: xmlSlowdown([before, after]), calibration: Math.min(before, after) };
}

describe('expensive small files, default limits', () => {
  for (const r of REPRODUCERS) {
    it(`${r.name}: ends by its own limits, within 3 s on the reference machine`, async () => {
      const bytes = r.make();
      expect(bytes.length).toBeLessThanOrEqual(20_000_000);
      const byXml = r.xmlCheck ? await pacedByXml(bytes) : undefined;
      const { ms, error, factor } = byXml ?? (await paced(bytes));
      const bound = allowance(3_000, factor, 6_000);
      if (byXml !== undefined) {
        // Written past the test runner's capture, pass or fail, so that a run close to its bound shows in CI logs.
        writeSync(1, `xml-reproducer time=${Math.round(ms)} bound=${Math.round(bound)} ratio=${(ms / bound).toFixed(3)} calibration=${byXml.calibration.toFixed(2)}\n`);
      }
      // A result or a limit of its own, never the default time limit running out.
      expect(error?.code).not.toBe('TIMEOUT');
      expect(ms).toBeLessThan(bound);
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

    if (r.longCall) {
      it(`${r.name}: the event loop gets a turn often, nine waits in ten under ${LONG_CALL_P90_MS} ms`, async () => {
        const { p90: wait } = await measure(r.make());
        expect(wait).toBeLessThan(LONG_CALL_P90_MS);
      });
    }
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

/**
 * Opens `bytes` and returns how long it took, the longest the event loop waited for a turn meanwhile and the
 * 90th percentile of those waits (the wait from the last turn to the end of the call counted in both), and how
 * much the resident memory grew at most.
 */
async function measure(bytes: Uint8Array): Promise<{ ms: number; gap: number; p90: number; grew: number; complete: boolean | undefined }> {
  // From a collected heap, when the runner exposes gc: what earlier tests left is not counted as growth.
  (globalThis as { gc?: () => void }).gc?.();
  const base = process.memoryUsage().rss;
  let peak = base;
  const gaps: number[] = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    gaps.push(now - last);
    last = now;
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 1);
  const start = performance.now();
  let complete: boolean | undefined;
  try {
    complete = (await open(bytes)).readEmbeddedFiles().complete;
  } finally {
    clearInterval(timer);
  }
  const end = performance.now();
  gaps.push(end - last);
  return { ms: end - start, gap: Math.max(...gaps), p90: p90(gaps), grew: Math.max(0, peak - base), complete };
}

describe('a value shared by reference costs once, whatever the number of uses', () => {
  for (const shape of SHARED_SHAPES) {
    it(`${shape.name}: time and memory in proportion to the file, the event loop never held long`, async () => {
      const bytes = shape.make(shape.uses, shape.big);
      const mb = bytes.length / 1e6;
      const before = sample();
      const r = await measure(bytes);
      const factor = slowdown([...before, ...sample()]);
      // A linear bound against gross slowness: 225 ms and 225 ms per MB of file on the reference machine. It is
      // wide on purpose: the calibration loop and this call do not speed up alike from one Node version and
      // processor to the next. It does not show a string decoded at every use: for the /Params dictionary that
      // adds a third to a half to the call on CI runners and about doubles it on a desktop processor. The
      // comparison of long with short dates below, taken on one machine, is the test for that.
      expect(r.ms).toBeLessThan(allowance(225 + 225 * mb, factor, 2_000));
      expect(r.gap).toBeLessThan(allowance(100, factor, 300));
      expect(r.grew).toBeLessThan(150e6 + 40 * bytes.length);
      // Twice the uses: about twice the time, not four times (medians of three interleaved measurements each).
      const doubled = shape.make(2 * shape.uses, shape.big);
      const once: number[] = [r.ms];
      const twice: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        twice.push((await measure(doubled)).ms);
        if (i < 2) once.push((await measure(bytes)).ms);
      }
      expect(median(twice)).toBeLessThan(3 * median(once) + allowance(100, factor, 300));
    });
  }
});

describe('every loop over the file gives the event loop a turn and keeps no object per item', () => {
  for (const shape of LOOP_SHAPES) {
    it(`${shape.name}: the event loop never held long, memory in proportion to the file`, async () => {
      const bytes = shape.make();
      const before = sample();
      const r = await measure(bytes);
      const factor = slowdown([...before, ...sample()]);
      // The largest wait guards against a loop that never gives the event loop a turn (waits of hundreds of ms on
      // these files). It cannot tell one step of some tens of ms that takes twice as long from a healthy run: on a
      // slow runner such a step is within the spread of healthy waits. Each of these passes is guarded instead
      // by the tests that stop the reader at a turn inside it and require the next check to end the reading
      // (xref-passes-time.test.ts, objstm-filing-time.test.ts).
      expect(r.gap).toBeLessThan(allowance(100, factor, 300));
      if (shape.longCall) expect(r.p90).toBeLessThan(LONG_CALL_P90_MS);
      expect(r.grew).toBeLessThan(150e6 + 20 * bytes.length);
    });

    it(`${shape.name}: an abort at 100 ms and timeoutMs 200 both settle the call within 100 ms`, async () => {
      const bytes = shape.make();
      const before = sample();
      const controller = new AbortController();
      let abortedAt = 0;
      const timer = setTimeout(() => {
        abortedAt = performance.now();
        controller.abort();
      }, 100);
      const aborted = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      const timed = await settle(bytes, { limits: { timeoutMs: 200 } });
      const factor = slowdown([...before, ...sample()]);
      if (abortedAt > 0) expect(aborted.end - abortedAt).toBeLessThan(allowance(100, factor, 300));
      expect(timed.ms).toBeLessThan(200 + allowance(100, factor, 300));
    });
  }
});

describe('a value written once is read once, however many objects use the object that holds it', () => {
  it('one /Params dictionary by reference in 20 000 streams: long dates cost about what short ones do', async () => {
    const shape = SHARED_SHAPES.find((x) => x.name.startsWith('one /Params dictionary by reference, with two long dates'))!;
    // Medians of five measurements each, the two kinds interleaved.
    const shortBytes = shape.make(20_000, 12);
    const longBytes = shape.make(20_000, 4_090);
    const shorts: number[] = [];
    const longs: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      shorts.push((await measure(shortBytes)).ms);
      longs.push((await measure(longBytes)).ms);
    }
    const short = median(shorts);
    const long = median(longs);
    // 20 000 uses of 8 kB of dates would be 160 MB of text decoded again and again. Measured on CI runners and
    // Node 22, 24 and 26: reading each date once, the long call takes 0.91 to 1.04 times the short one; decoding at
    // every use, 1.29 to 1.50 times (about twice on a desktop processor). The bound lies between the two, with
    // no allowance added on purpose: both sides are medians taken on the same machine in the same minute.
    expect(long).toBeLessThan(1.16 * short);
  });
});
