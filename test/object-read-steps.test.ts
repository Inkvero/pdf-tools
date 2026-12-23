// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The objects the reader reads, read in steps: an array or a dictionary gives a step, after a checkpoint, every 1,024
// values of the object, or sooner when 2 ms have passed or 1 MiB was read since the last step. The reading is the one
// made at once (value, form, flags, the qpdf reading, the stream's extent, and the error at the same point), for
// generated values from fixed seeds; the steps are counted with the clock held still (or moved on by the test), so
// they do not depend on the machine's speed. Every place the reader reads an object reads it in steps: the sequence of
// objects, object streams, trailers, objects only the scan for headers finds, further readings of a header, and the
// readings again of streams whose /Length is a reference. The files are made in code.

import { analyse } from '../src/document.ts';
import { Lexer, type ValueReading } from '../src/lexer.ts';
import { DEFAULT_LIMITS, readArguments } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { buildPdf, doc, latin1, type PdfObject } from './support/build.ts';

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

/** The clock held still while `f` runs (or moved on by `tick` ms at each look): steps then come by count and bytes only. */
function withClock<T>(f: () => T, tick = 0): T {
  let now = 1_000;
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => (now += tick));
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

const reading = (r: ValueReading): unknown => ({ ...r, value: shown(r.value), alternate: shown(r.alternate) });

/** What reading `bytes` at once and in steps gives: the reading, or the error's code, limit and message. */
function both(bytes: Uint8Array, limits: Partial<Limits>, lengths?: (ref: PdfRef) => number[]): { once: unknown; steps: unknown } {
  const settle = (f: () => ValueReading): unknown => {
    try {
      return reading(f());
    } catch (error) {
      const e = error as { code?: string; details?: unknown; message: string; constructor: { name: string } };
      return { error: e.constructor.name, code: e.code, details: e.details, message: e.message };
    }
  };
  const options = lengths ? { lengths } : {};
  return {
    once: settle(() => new Lexer(bytes, work(limits)).valueAt(0, options)),
    steps: settle(() => run(new Lexer(bytes, work(limits)).valueAtSteps(0, options)).value),
  };
}

/** A seeded generator of whole numbers below `n`. */
function random(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** Tokens that are not containers: every kind, in their regular and irregular forms. */
const SCALARS = [
  '0', '42', '-7', '+4', '00004', '4.0', '.5', '8.', '-0', '1.2.3', '--1', '9007199254740993', '1e5',
  '/Type', '/A#42C', '/a#zz', '/\xe9t\xe9', '/', '(a letter)', '(\\q)', '(a(b)c)', '(\\(\\)\\\\)', '(\\101\\777)', '<414243>', '<41 4>', '<4g>',
  '3 0 R', '3  0 R', '3 0  R', '0 0 R', '3 65535 R', '-3 0 R', '3 0R', 'true', 'false', 'null', 'foo', 'R', '{', '}', ')', '>',
  '%a comment\n7', '\x0b9', '\x00', '\x0c5',
];

/**
 * Some PDF syntax: containers nested to `depth` at most, holding up to `n` items each, of every kind of token; at most
 * `budget.left` tokens in all.
 */
function value(rand: (n: number) => number, depth: number, n: number, budget: { left: number }): string {
  budget.left -= 1;
  if (depth <= 0 || budget.left <= 0 || rand(4) === 0) return SCALARS[rand(SCALARS.length)];
  const items: string[] = [];
  const count = rand(n + 1);
  if (rand(2) === 0) {
    for (let i = 0; i < count && budget.left > 0; i += 1) items.push(value(rand, depth - 1, n, budget));
    return `[${items.join(rand(3) === 0 ? '' : ' ')}${rand(30) === 0 ? '' : ']'}`;
  }
  for (let i = 0; i < count && budget.left > 0; i += 1) {
    const k = rand(20);
    // Keys: plain, repeated, above ASCII, a token that is not a name, and a key with no value before `>>`.
    if (k === 0) {
      budget.left -= 1;
      items.push(`${SCALARS[rand(SCALARS.length)]}`);
    } else {
      items.push(`/${k === 1 ? 'K0' : k === 2 ? '\xe9' : `K${i}`} ${value(rand, depth - 1, n, budget)}`);
    }
  }
  if (rand(15) === 0) items.push('/Last');
  return `<<${items.join(rand(3) === 0 ? '' : ' ')}${rand(30) === 0 ? '' : '>>'}`;
}

describe('an object read in steps is the object read at once', () => {
  it('for generated values of every kind of token, nested and cut off, in both readings (pdf.js and qpdf)', () => {
    const rand = random(41);
    let ambiguous = 0;
    let errors = 0;
    for (let i = 0; i < 400; i += 1) {
      const source = value(rand, 1 + rand(6), [4, 40, 400, 3000][rand(4)], { left: [50, 500, 5_000][rand(3)] });
      const limits = rand(5) === 0 ? { maxObjectValues: 50 + rand(2000) } : {};
      const r = withClock(() => both(latin1(source), limits), rand(2) === 0 ? 0 : 1);
      expect(r.steps, source.slice(0, 200)).toEqual(r.once);
      if ((r.once as { alternate?: unknown }).alternate !== undefined) ambiguous += 1;
      if ((r.once as { error?: unknown }).error !== undefined) errors += 1;
    }
    // (The generated values reach both readings and the limits.)
    expect(ambiguous).toBeGreaterThan(10);
    expect(errors).toBeGreaterThan(10);
  });

  it('nested deeper than 64, read at once from there, and past maxDepth the same error', () => {
    for (const depth of [63, 64, 65, 100, 300]) {
      const source = `${'['.repeat(depth)}1${']'.repeat(depth)}`;
      for (const limits of [{}, { maxDepth: 1_000 }]) {
        const r = withClock(() => both(latin1(source), limits));
        expect(r.steps, `${depth} deep, ${JSON.stringify(limits)}`).toEqual(r.once);
      }
    }
    // Wide at every depth past 64, with the clock moving: steps come from the depths that are read in steps.
    const wide = (d: number): string => (d === 0 ? Array.from({ length: 300 }, (_, i) => String(i)).join(' ') : `[${wide(d - 1)} ${wide(0)}]`);
    const r = withClock(() => both(latin1(wide(80)), { maxDepth: 1_000 }), 1);
    expect(r.steps).toEqual(r.once);
    // 3,000 deep, with maxDepth raised to it: read at once from depth 64 on, it reads as at once (generators nested
    // all the way down would run out of stack where the reading at once does not).
    const deep = withClock(() => both(latin1(`${'['.repeat(3_000)}1${']'.repeat(3_000)}`), { maxDepth: 3_000 }));
    expect(deep.steps).toEqual(deep.once);
    expect(deep.once).not.toHaveProperty('error');
  });

  it('streams after dictionaries: direct and referenced lengths, wrong ones, nested, and cut off', () => {
    const lengths = (ref: PdfRef): number[] => (ref.num === 9 ? [5, 3, 100] : []);
    const sources = [
      '<< /Length 5 >>\nstream\nabcde\nendstream',
      '<< /Length 4 >>\nstream\nabcde\nendstream',
      '<< /Length 9 0 R >>\nstream\nabcde\nendstream',
      '<< /Length 8 0 R >>\nstream\nabcde\nendstream',
      '<< /Length 5 >> stream\r\nabcde\nendstream',
      `<< /A [${'1 '.repeat(3000)}] /Length 5 >>\nstream\nabcde\nendstream`,
      '[<< /Length 5 >>\nstream\nabcde\nendstream]',
      '<< /Length 5 >>\nstream\nabc',
    ];
    for (const source of sources) {
      const r = withClock(() => both(latin1(source), {}, lengths), 1);
      expect(r.steps, source.slice(0, 60)).toEqual(r.once);
    }
  });
});

describe('the steps of an object read in steps', () => {
  const numbers = (n: number): string => Array.from({ length: n }, (_, i) => String(i % 10)).join(' ');
  const stepsOf = (source: string, limits: Partial<Limits> = {}): number => run(new Lexer(latin1(source), work(limits)).valueAtSteps(0)).steps;

  it('a step after every 1,024 values, at every depth, counted with the clock held still', () => {
    withClock(() => {
      expect(stepsOf(`[${numbers(60_000)}]`)).toBeGreaterThanOrEqual(55);
      expect(stepsOf(`<< ${Array.from({ length: 20_000 }, (_, i) => `/K${i} ${i}`).join(' ')} >>`)).toBeGreaterThanOrEqual(18);
      expect(stepsOf(`<< /A [[[${numbers(30_000)}]]] >>`)).toBeGreaterThanOrEqual(27);
      // Tokens that are not names, skipped in a dictionary, count too.
      expect(stepsOf(`<< ${numbers(30_000)} >>`)).toBeGreaterThanOrEqual(27);
      // The qpdf reading, made when the pdf.js reading is ambiguous, gives steps of its own.
      expect(stepsOf(`<< ${Array.from({ length: 20_000 }, (_, i) => `/K${i} ${i}`).join(' ')} /V\x0b1 >>`)).toBeGreaterThanOrEqual(36);
      // A short object: none.
      expect(stepsOf(`[${numbers(1_000)}]`)).toBe(0);
    });
  });

  it('a step sooner once 2 ms have passed, looked at every 64 values', () => {
    // The clock moves on 1 ms at each look: a step every second look.
    expect(withClock(() => stepsOf(`[${numbers(1_000)}]`), 1)).toBeGreaterThanOrEqual(5);
  });

  it('a step sooner after 1 MiB read since the last', () => {
    const strings = `[${Array.from({ length: 8 }, () => `(${'a'.repeat(600_000)})`).join(' ')}]`;
    expect(withClock(() => stepsOf(strings))).toBeGreaterThanOrEqual(3);
  });

  it('a checkpoint before each step: the time limit and an abort are seen there', () => {
    // Eight values of 600 KB: no scan of one reaches a check of its own, and no count of values does.
    const strings = `[${Array.from({ length: 8 }, () => `(${'a'.repeat(600_000)})`).join(' ')}]`;
    expect(() => stepsOf(strings, { timeoutMs: 0 })).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => run(new Lexer(latin1(strings), work({}, AbortSignal.abort())).valueAtSteps(0))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    expect(new Lexer(latin1(strings), work({ timeoutMs: 0 })).valueAt(0).values).toBe(9);
    // In a dictionary, and in its qpdf reading.
    const entries = Array.from({ length: 8 }, (_, i) => `/K${i} (${'a'.repeat(600_000)})`).join(' ');
    expect(() => stepsOf(`<< ${entries} >>`, { timeoutMs: 0 })).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    const qpdf = new Lexer(latin1(`<< ${entries} >>`), work({ timeoutMs: 0 }));
    expect(() => run(qpdf['readValueSteps'](0, true, {}))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
  });
});

describe('every object the reader reads, it reads in steps', () => {
  const BIG = `[${Array.from({ length: 60_000 }, (_, i) => String(i % 10)).join(' ')}]`;
  // As many bytes, one value.
  const SAME = `(${'a'.repeat(BIG.length - 2)})`;

  /** The steps of the whole analysis of `bytes`, with the clock held still. */
  const stepsOf = (bytes: Uint8Array): number =>
    withClock(() => {
      const snapshot = readArguments(bytes, {});
      return run(analyse(snapshot, new Work(snapshot.limits, undefined))).steps;
    });

  /** Two files alike but for one object: of 60,000 values, or one string as long. The first gives at least 50 steps more. */
  const compare = (make: (body: string) => Uint8Array, readings = 1): void => {
    const big = stepsOf(make(BIG));
    const same = stepsOf(make(SAME));
    expect(big).toBeGreaterThanOrEqual(same + 50 * readings);
  };

  it('in the sequence of objects', () => {
    compare((body) => doc({ objects: [{ num: 4, body }] }));
  });

  it('in an object stream', () => {
    compare((body) => doc({ objectStreams: [{ num: 20, members: [{ num: 4, body }] }] }));
  });

  it('in a trailer', () => {
    compare((body) => doc({ trailer: `/Big ${body}` }));
  });

  it('an object only the scan for headers finds (inside another object\'s stream data)', () => {
    compare((body) => doc({ objects: [{ num: 4, dict: '', stream: `9 0 obj\n${body}\nendobj\n` }] }));
  });

  it('a header read under two numbers, each reading in steps', () => {
    // `7 %8`, then `0 obj` on the next line, inside stream data: read as object 7 (the comment skipped) and, for a
    // reader that takes the 8 as a number, again as object 8: two readings.
    compare((body) => {
      const objects: PdfObject[] = [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>' },
        { num: 4, dict: '', stream: `7 %8\n0 obj\n${body}\nendobj\n` },
      ];
      return buildPdf({ objects });
    }, 2);
  });

  it('the readings again of a stream whose /Length is a reference', () => {
    // Read in the sequence of objects, then again to find its candidate lengths, then with the one candidate: two
    // readings more than with a direct length.
    const make = (direct: boolean) => (body: string): Uint8Array =>
      doc({ objects: [{ num: 4, dict: `/Big ${body}`, stream: 'abcde', length: direct ? 5 : '5 0 R' }, { num: 5, body: '5' }] });
    const big = stepsOf(make(false)(BIG)) - stepsOf(make(false)(SAME));
    const direct = stepsOf(make(true)(BIG)) - stepsOf(make(true)(SAME));
    expect(direct).toBeGreaterThanOrEqual(50);
    expect(big).toBeGreaterThanOrEqual(direct + 2 * 50);
  });
});
