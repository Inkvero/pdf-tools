// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A keyword longer than 1 MiB, read where the value is read in steps: the token read stops after its first 1 MiB,
// and the reading reads the rest with a yield between two stretches of 1 MiB. The reading is the one made at once
// (value, form, ends, flags, the qpdf reading, and the error at the same point), with the keyword at every place a
// token is read; the steps are counted with the clock held still. The values and files are made in code.

import { analyse } from '../src/document.ts';
import { Lexer, type ValueReading } from '../src/lexer.ts';
import { DEFAULT_LIMITS, readArguments } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { buildPdf, doc, latin1, type PdfObject } from './support/build.ts';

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

/** The value `source` (Latin-1) read at once and in steps, and the steps (up to the end or the error), with the clock held still. */
function both(source: string, limits: Partial<Limits> = {}): { once: unknown; steps: unknown; count: number } {
  const bytes = latin1(source);
  let count = 0;
  const steps = settle(() =>
    withClock(() => {
      const reading = new Lexer(bytes, work(limits)).valueAtSteps(0);
      for (;;) {
        const step = reading.next();
        if (step.done) return step.value;
        count += 1;
      }
    }),
  );
  return { once: settle(() => new Lexer(bytes, work(limits)).valueAt(0)), steps, count };
}

/** Every place a token is read, `K` the keyword: a value, an element, a key, after a reference, in the lookahead, around stream data. */
const PLACES = [
  'K', 'K 1', '[K]', '[K', '[1 K]', '[1 2 K 3]', '[[K]]', '[<<>> K]', '[[] K]', '[1 0 R K 2]', '[1 0 R 5 K]', '[1 0 K]',
  '<< /A K /B 1 >>', '<< /A [K] >>', '<< K /A 1 >>', '<< /A 1 K >>', '<< /A K >>', '<< /A >> K', '<< /A 1 >> K', '[1] K',
  '<< /A K /B >>', '<< /A 1 0 R K >>', '<< /A 1 /B K >>', '<< /A 1 K /B 2 >>',
  '<< /Length 3 >>\nstream\nabc\nendstream\nK', '<< /Length 3 >>\nstream\nabc\nendstream\nendobj K',
  '<< /Length 3 >>\nstream\nabcK\nendstream\nendobj', '<< /Length 3 >>\nstream\nabc\nK\nendstream\nendobj',
  '<< /Length 3 >>\nstream\nabc\nendstreamK endobj', '<< /Length 99 >>\nstream\nabc\nendstreamK', '<< >>\nstream\nabc\nendstream K',
  '<< /Length 3 >>\nstream\nabc\nK', '[<< /Length 3 >>\nstream\nabc\nendstream K]', '[<< /Length 1 0 R >>\nstream\nabc\nendstream K 1 0 R K]',
  '<< /A << /Length 3 >>\nstream\nabc\nendstream K >>', '[<< >>\nstream\nK]', '<< /A << >>\nstream\nabc K >>',
];

/** Keywords of 1 MiB + 1 and 2 MiB + 5 bytes: plain, with a vertical tab or a control byte in the last stretch. */
const WORDS = [MiB + 1, 2 * MiB + 5].flatMap((n) => [
  'k'.repeat(n),
  `${'k'.repeat(n - 100)}\x0b${'k'.repeat(99)}`,
  `${'k'.repeat(n - 100)}\x01${'k'.repeat(99)}`,
]);

describe('a long keyword read in steps is the keyword read at once', () => {
  it('at every place a token is read, in both readings (pdf.js and qpdf)', () => {
    for (const place of PLACES) {
      for (const word of WORDS) {
        const { once, steps } = both(place.replaceAll('K', word));
        expect(steps, `${JSON.stringify(place)} ${word.length}`).toEqual(once);
      }
    }
  });

  it('with the limit error of the read at once, its code and details: maxDepth also while a keyword is noted, maxObjectValues at every count', () => {
    const word = 'k'.repeat(2 * MiB + 5);
    // At maxDepth the array after the 64 cannot be entered, and the token read just before (two on from its `[`) stops
    // in the keyword: the error comes while the keyword is noted, before any step reads its rest. The read at once
    // reads the keyword to its end first, and then gives the same error.
    const noted = both(`${'['.repeat(65)} 1 ${word}`);
    expect(noted.steps).toMatchObject({ code: 'LIMIT_EXCEEDED', details: { limit: 'maxDepth', value: 64 } });
    expect(noted.steps).toEqual(noted.once);
    expect(noted.count).toBe(0);
    for (const source of [`${'['.repeat(64)} ${word}`, `${'['.repeat(65)}${word}`]) {
      const r = both(source);
      expect(r.steps).toEqual(r.once);
    }
    // maxObjectValues met at every count, with the keyword at every place; and every place nested 64 deep, so that its
    // first array or dictionary is past maxDepth. (A maxObjectValues error never comes while a keyword is noted: a
    // value is counted before the shift that could stop in one, and a keyword noted ends before the next count.)
    for (const place of PLACES) {
      const source = place.replaceAll('K', word);
      for (let limit = 0; limit <= 12; limit += 1) {
        const r = both(source, { maxObjectValues: limit });
        expect(r.steps, `${JSON.stringify(place)} ${limit}`).toEqual(r.once);
      }
      const nested = both(`${'['.repeat(64)}${source}`);
      expect(nested.steps, JSON.stringify(place)).toEqual(nested.once);
    }
    // Deeper than 64 with maxDepth raised: read at once from there, as before.
    const deep = both(`${'['.repeat(70)}${word}${']'.repeat(70)}`, { maxDepth: 100 });
    expect(deep.steps).toEqual(deep.once);
  });

  it('with the time limit and an abort seen between two stretches', () => {
    const word = 'k'.repeat(2 * MiB + 5);
    expect(() => run(new Lexer(latin1(`[${word}]`), work({ timeoutMs: 0 })).valueAtSteps(0))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => run(new Lexer(latin1(`[${word}]`), work({}, AbortSignal.abort())).valueAtSteps(0))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
  });
});

describe('the reading in steps gives way within one long keyword', () => {
  it('a step for every 1 MiB past the first, at every place', () => {
    for (const place of PLACES) {
      for (const n of [MiB + 2, 5 * MiB + 3]) {
        const { count } = both(place.replaceAll('K', 'k'.repeat(n)));
        // (The first stretch reads the byte after the keyword's first; one that ends the data ends there.)
        expect(count, JSON.stringify(place)).toBeGreaterThanOrEqual(Math.floor((n - 2) / MiB));
      }
    }
  });

  it('20 MiB less a little: at least 19 steps (a keyword read whole gives one at most, after it)', () => {
    const { count } = both(`[${'k'.repeat(20 * MiB - 1000)}]`);
    expect(count).toBeGreaterThanOrEqual(19);
  });
});

describe('every object the reader reads, a long keyword in it is read in steps', () => {
  const N = 8 * MiB;
  const BIG = `[${'k'.repeat(N)}]`;
  // As many bytes, one value.
  const SAME = `(${'a'.repeat(N)})`;

  /** The steps of the whole analysis of `bytes`, with the clock held still. */
  const stepsOf = (bytes: Uint8Array): number =>
    withClock(() => {
      const snapshot = readArguments(bytes, {});
      return run(analyse(snapshot, new Work(snapshot.limits, undefined))).steps;
    });

  /** Two files alike but for one object: a keyword of 8 MiB, or a string as long. The first gives at least 6 steps more a reading. */
  const compare = (make: (body: string) => Uint8Array, readings = 1): void => {
    expect(stepsOf(make(BIG))).toBeGreaterThanOrEqual(stepsOf(make(SAME)) + 6 * readings);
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

  it("an object only the scan for headers finds (inside another object's stream data)", () => {
    compare((body) => doc({ objects: [{ num: 4, dict: '', stream: `9 0 obj\n${body}\nendobj\n` }] }));
  });

  it('a header read under two numbers, each reading in steps', () => {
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
    const make = (body: string): Uint8Array => doc({ objects: [{ num: 4, dict: `/Big ${body}`, stream: 'abcde', length: '5 0 R' }, { num: 5, body: '5' }] });
    compare(make, 3);
  });
});
