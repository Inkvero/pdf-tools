// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The search for the ends of stream data where the reader gives the lexer none, as in the data of an object stream:
// read in steps, it gives way after each part of the search (1 MiB of data, or 8,192 spellings of an end looked at).
// The reading is the one made at once (the same ends, the same odd and irregular), with `endstream` after the data,
// in the last 9 bytes, spelled `endsteam` or `endstrea`, or missing. The steps are counted with the clock held still.
// The values and files are made in code.

import { analyse } from '../src/document.ts';
import { Lexer, type ValueReading } from '../src/lexer.ts';
import { DEFAULT_LIMITS, readArguments } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { doc, latin1 } from './support/build.ts';

const MiB = 1 << 20;

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

/** The clock held still while `f` runs: steps then come by count and bytes only. */
function withClock<T>(f: () => T): T {
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => 1_000);
  try {
    return f();
  } finally {
    spy.mockRestore();
  }
}

const work = (limits: Partial<Limits> = {}, signal?: AbortSignal): Work => new Work({ ...DEFAULT_LIMITS, timeoutMs: 1e9, ...limits }, signal);

/** A value as plain data, for comparing two readings: strings by their bytes, dictionaries with their streams' extents. */
function shown(v: PdfValue | undefined): unknown {
  if (v === undefined || v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isNaN(v) ? 'NaN' : Object.is(v, -0) ? '-0' : v;
  if (v instanceof PdfName) return { n: v.name };
  if (v instanceof PdfString) return { s: Buffer.from(v.bytes()).toString('hex'), w: v.written, i: v.irregular() };
  if (v instanceof PdfRef) return { r: [v.num, v.gen] };
  if (v instanceof PdfKeyword) return { k: v.word };
  if (Array.isArray(v)) return v.map(shown);
  const s = v.stream;
  return { d: v.entries.map(([k, x]) => [k, shown(x)]), reals: v.reals, stream: s && { start: s.start, length: s.data.length, declared: s.declaredLength } };
}

/** What `f` gives: the reading as plain data, or the error's kind, code, details and message. */
function settle(f: () => ValueReading): unknown {
  try {
    const r = f();
    return { ...r, value: shown(r.value), alternate: shown(r.alternate) };
  } catch (error) {
    const e = error as { code?: string; details?: unknown; message: string; constructor: { name: string } };
    return { error: e.constructor.name, code: e.code, details: e.details, message: e.message };
  }
}

/** The value `source` (Latin-1) read at once and in steps by a lexer given no ends, and the steps, with the clock held still. */
function both(source: string, limits: Partial<Limits> = {}): { once: unknown; steps: unknown; count: number } {
  const bytes = latin1(source);
  let count = 0;
  const steps = settle(() =>
    withClock(() => {
      const r = run(new Lexer(bytes, work(limits)).valueAtSteps(0));
      count = r.steps;
      return r.value;
    }),
  );
  return { once: settle(() => new Lexer(bytes, work(limits)).valueAt(0)), steps, count };
}

/** Stream data with no end of stream data in it: short words (so that no long keyword is read), or near misses of `endstrea`. */
const fill = (unit: string, n: number): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const DATA = ['a b ', 'endstreaX ', 'endsteaX\n'];

/** Where the data `D` ends: `endstream` after it and more after that, in the last 9 bytes, other spellings, none, and more. */
const FORMS = [
  '<< >>\nstream\nD\nendstream\nendobj\n',
  '<< >>\nstream\nD\nendstream',
  '<< >>\nstream\nDendstream',
  '<< >>\nstream\nD\nendsteam\nendobj\n',
  '<< >>\nstream\nD\nendstrea endobj\n',
  '<< >>\nstream\nD\nendstreamendobj\n',
  '<< >>\nstream\nD',
  '<< >>\nstream\nD endobj',
  '<< /Length 3 >>\nstream\nD\nendstream\nendobj\n',
  '<< /Length 1 0 R >>\nstream\nD\nendstream\nendobj\n',
  '[<< >>\nstream\nD\nendstream << >>\nstream\nabc\nendstream 1]',
  '[<< >>\nstream\nD\nendstream [<< >>\nstream\nabc] 1]',
  '<< /A << >>\nstream\nD\nendstream >>',
];

describe('the search for the ends of stream data read in steps is the search at once', () => {
  it('the same ends, odd and irregular: with endstream, in the last 9 bytes, other spellings, and without', () => {
    for (const form of FORMS) {
      for (const unit of DATA) {
        for (const n of [0, 1, MiB - 3, MiB + 5, 3 * MiB + 7]) {
          const { once, steps } = both(form.replace('D', fill(unit, n)));
          expect(steps, `${JSON.stringify(form)} ${JSON.stringify(unit)} ${n}`).toEqual(once);
        }
      }
    }
  });

  it('with the time limit and an abort seen between two parts of the search', () => {
    const source = `<< >>\nstream\n${fill('a b ', 3 * MiB)}\nendstream`;
    expect(() => run(new Lexer(latin1(source), work({ timeoutMs: 0 })).valueAtSteps(0))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => run(new Lexer(latin1(source), work({}, AbortSignal.abort())).valueAtSteps(0))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
  });
});

describe('the search for the ends of stream data gives way', () => {
  it('a step for each 1 MiB of the data searched, with endstream and without', () => {
    for (const form of ['<< >>\nstream\nD\nendstream', '<< >>\nstream\nD', '<< /Length 3 >>\nstream\nD\nendstream']) {
      for (const n of [3 * MiB, 7 * MiB + 11]) {
        const { count } = both(form.replace('D', fill('a b ', n)));
        expect(count, `${JSON.stringify(form)} ${n}`).toBeGreaterThanOrEqual(Math.floor(n / MiB));
      }
    }
  });

  it('and within 1 MiB, a step for every 8,192 spellings of an end looked at', () => {
    // 1 MiB less a little of near misses: more than 100,000 of them, in one part of the data.
    const { count } = both(`<< >>\nstream\n${fill('endstreaX ', MiB - 100)}`);
    expect(count).toBeGreaterThanOrEqual(12);
  });

  it('no step when the /Length gives the data its end, and one search for all the streams of the data', () => {
    expect(both(`<< /Length ${2 * MiB} >>\nstream\n${fill('a b ', 2 * MiB)}\nendstream`).count).toBe(0);
    const one = both(`[<< >>\nstream\n${fill('a b ', 4 * MiB)}\nendstream]`).count;
    const two = both(`[<< >>\nstream\n${fill('a b ', 4 * MiB)}\nendstream << >>\nstream\nabc\nendstream]`).count;
    expect(one).toBeGreaterThanOrEqual(4);
    expect(two).toBe(one);
  });
});

describe('an object stream member with stream data is read in steps', () => {
  /** The steps of the whole analysis of `bytes`, with the clock held still. */
  const stepsOf = (bytes: Uint8Array): number =>
    withClock(() => {
      const snapshot = readArguments(bytes, {});
      return run(analyse(snapshot, new Work(snapshot.limits, undefined))).steps;
    });

  // A member `<< >> stream` and 8 MiB of data, with `endstream` and without, beside a member that is a string as long.
  const N = 8 * MiB;
  const member = (body: string): Uint8Array => doc({ objectStreams: [{ num: 20, members: [{ num: 4, body }] }] });
  let same: number | undefined;
  const string = (): number => (same ??= stepsOf(member(`(${fill('a b ', N)})`)));

  it('with endstream after the data', () => {
    expect(stepsOf(member(`<< >>\nstream\n${fill('a b ', N)}\nendstream`))).toBeGreaterThanOrEqual(string() + 6);
  });

  it('without endstream', () => {
    expect(stepsOf(member(`<< >>\nstream\n${fill('a b ', N)}`))).toBeGreaterThanOrEqual(string() + 6);
  });
});
