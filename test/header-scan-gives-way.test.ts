// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The loops that run over line ends, comments, separator lines and repeated keys give way within a short step, and
// stop at an abort or at the time limit within one step: for each loop, a file in which that loop runs over a long
// stretch.
//
//  - The longest step of the reading (the time between two turns, the reading run by hand) is at most 50 ms on the
//    reference machine longer than that of a file of the same size with nothing for the loops to pass.
//  - An abort that comes due in the middle of the call (at two fifths of the time a whole call takes), and a time limit that
//    falls there, end the call within one step of when they were due: with `ABORTED` and `TIMEOUT`, and never with
//    a result after them. (A call that is over before the point falls there ends as it is: the bound is on how late.)
//
// The time bounds are those of the reference machine; a slower machine (see support/pace.ts) gets proportionally
// more, up to a ceiling. Each test writes one line past the test runner's capture, pass or fail: the ratio of the
// measured time to its bound, so that a run close to its bound shows in CI logs.

import { writeSync } from 'node:fs';
import { open, PdfToolsError } from '../src/index.ts';
import { best } from './support/header-scan-drive.ts';
import { FLOODS, LINE_ENDS, SPLIT, embeddedLengthDict, hiddenSection, objectStreamDict, trailerDict, xrefStreamDict } from './support/header-scan.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** The sizes of the files, in units of what the loop passes (line ends, lines, bytes or places). */
const LINE_ENDS_N = 10_000_000;
const LINE_END_PAIRS = 5_000_000;
const LINES_BEFORE = 4_000_000;
const EMPTY_LINES = 10_000_000;
const COMMENT_LINES = 3_000_000;
const CRLF_COMMENT_LINES = 2_500_000;
const COMMENT_BYTES = 10_000_000;
const WALK_LINES = 5_000_000;
const PLACES = 3_000_000;
const LENGTH_PLACES = 2_000_000;

/** One lexer step runs over the whole comment run between two objects, as long as the size limit allows. */
const COMMENT_RUN = 'comment lines between two objects (a lexer step: bounded by the size limit, not by a turn)';
const makeCommentRun = (): Uint8Array => SPLIT.commentsBetween(COMMENT_LINES);

/** The files: a name, and how it is made. Each makes the loop it is for run over a long stretch. */
const SHAPES: [string, () => Uint8Array][] = [
  // The search for the last line end and the last % before an object (line ends the scan never decodes).
  ['line feeds in stream data', () => LINE_ENDS.lfInStream(LINE_ENDS_N)],
  ['carriage returns in stream data', () => LINE_ENDS.crInStream(LINE_ENDS_N)],
  ['carriage return line feed pairs in stream data', () => LINE_ENDS.crlfInStream(LINE_END_PAIRS)],
  ['percent signs in stream data', () => LINE_ENDS.percentInStream(LINE_ENDS_N)],
  ['empty lines (CR) before the first object', () => LINE_ENDS.blankCrBefore(EMPTY_LINES)],
  ['comment lines before the first object', () => LINE_ENDS.commentLinesBefore(LINES_BEFORE)],
  // The walk up over separator lines, and the skip over comments, between an object's number and its `obj`.
  ['empty lines between the object number and the generation', () => SPLIT.blankLines(EMPTY_LINES)],
  ['comment lines between the object number and the generation', () => SPLIT.commentLines(COMMENT_LINES)],
  ['comment lines ended by CR LF between the object number and the generation', () => SPLIT.commentLinesCrlf(CRLF_COMMENT_LINES)],
  ['one comment line between the object number and the generation', () => SPLIT.oneComment(COMMENT_BYTES)],
  ['empty lines above the generation and above `obj`', () => SPLIT.twoWalks(WALK_LINES)],
  ['comment lines between the generation and `obj`', () => SPLIT.commentsBeforeObj(COMMENT_LINES)],
  [COMMENT_RUN, makeCommentRun],
  // The search for the places of a key in a dictionary, at each of its four sites (the trailer through each of its three readers).
  ['places of /N in an object stream dictionary', () => objectStreamDict(FLOODS.bare('N', PLACES))],
  ['places of /W in a cross-reference stream dictionary', () => xrefStreamDict(FLOODS.bare('W', PLACES))],
  ['places of /Length in an embedded file stream dictionary', () => embeddedLengthDict(FLOODS.bare('Length', LENGTH_PLACES))],
  ['places of /Size in a trailer read by the walk', () => trailerDict(FLOODS.bare('Size', PLACES))],
  ['places of /Size in a trailer read from an offset in other data', () => hiddenSection(FLOODS.bare('Size', PLACES), true)],
  ['places of /Size in a trailer found by the scan for the keyword', () => hiddenSection(FLOODS.bare('Size', PLACES), false)],
];

/** The files for the stop tests: all but the comment run, which has its own (a step the size limit bounds). */
const STOPS = SHAPES.filter(([name]) => name !== COMMENT_RUN);

const report = (name: string, ratio: number, factor: number): void => {
  writeSync(1, `scan-timed test="${name}" points=1 max-ratio=${ratio.toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

describe('the longest step of the reading stays within 50 ms of a file of the same size with nothing to pass', () => {
  for (const [name, make] of SHAPES) {
    const limitMs = name === COMMENT_RUN ? 150 : 50;
    it(`${name}: the longest step is at most ${limitMs} ms longer, on the reference machine`, () => {
      const bytes = make();
      const before = sample();
      const control = best(LINE_ENDS.lettersInStream(bytes.length)).longest;
      const shape = best(bytes).longest;
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(limitMs, factor, limitMs * 3);
      report(`longest step: ${name}`, (shape - control) / bound, factor);
      expect(shape - control).toBeLessThan(bound);
    });
  }
});

/** How a call ended, and when. */
async function settle(bytes: Uint8Array, options?: Parameters<typeof open>[1]): Promise<{ end: number; code?: string }> {
  try {
    await open(bytes, options);
    return { end: performance.now() };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { end: performance.now(), code: error.code };
  }
}

/** The shortest of two whole calls, in ms (the second is the one that matters: the first compiles). */
async function whole(bytes: Uint8Array): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < 2; i += 1) {
    const start = performance.now();
    const { code } = await settle(bytes);
    expect(code).toBeUndefined();
    runs.push(performance.now() - start);
  }
  return Math.min(...runs);
}

describe('an abort that comes due in the middle of the call ends it within one step', () => {
  for (const [name, make] of STOPS) {
    it(`${name}: ends with ABORTED within 50 ms of the abort being due, on the reference machine`, async () => {
      const bytes = make();
      const before = sample();
      const total = await whole(bytes);
      const controller = new AbortController();
      const delay = total * 0.4;
      const start = performance.now();
      setTimeout(() => controller.abort(), delay);
      const { end, code } = await settle(bytes, { signal: controller.signal });
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      const late = end - (start + delay);
      report(`abort: ${name}`, late / bound, factor);
      expect(code === undefined || code === 'ABORTED').toBe(true);
      expect(late).toBeLessThan(bound);
    }, 120_000);
  }
});

describe('a time limit that falls in the middle of the call ends it within one step', () => {
  for (const [name, make] of STOPS) {
    it(`${name}: ends with TIMEOUT within 50 ms of the limit, on the reference machine`, async () => {
      const bytes = make();
      const before = sample();
      const total = await whole(bytes);
      const limit = Math.max(2, Math.floor(total * 0.4));
      const start = performance.now();
      const { end, code } = await settle(bytes, { limits: { timeoutMs: limit } });
      const factor = slowdown([...before, ...sample()]);
      const bound = allowance(50, factor, 150);
      const late = end - (start + limit);
      report(`time limit: ${name}`, late / bound, factor);
      expect(code === undefined || code === 'TIMEOUT').toBe(true);
      expect(late).toBeLessThan(bound);
    }, 120_000);
  }
});

describe('the comment run between two objects (a lexer step: bounded by the size limit, not by a turn) ends at a stop', () => {
  it('an abort ends the call with ABORTED, within 150 ms of its being due', async () => {
    const bytes = makeCommentRun();
    const before = sample();
    const total = await whole(bytes);
    const controller = new AbortController();
    const delay = total * 0.4;
    const start = performance.now();
    setTimeout(() => controller.abort(), delay);
    const { end, code } = await settle(bytes, { signal: controller.signal });
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(150, factor, 450);
    const late = end - (start + delay);
    report(`abort: ${COMMENT_RUN}`, late / bound, factor);
    expect(code === undefined || code === 'ABORTED').toBe(true);
    expect(late).toBeLessThan(bound);
  }, 120_000);

  it('a time limit ends the call with TIMEOUT, within 150 ms of the limit', async () => {
    const bytes = makeCommentRun();
    const before = sample();
    const total = await whole(bytes);
    const limit = Math.max(2, Math.floor(total * 0.4));
    const start = performance.now();
    const { end, code } = await settle(bytes, { limits: { timeoutMs: limit } });
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(150, factor, 450);
    const late = end - (start + limit);
    report(`time limit: ${COMMENT_RUN}`, late / bound, factor);
    expect(code === undefined || code === 'TIMEOUT').toBe(true);
    expect(late).toBeLessThan(bound);
  }, 120_000);
});
