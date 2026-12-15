// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The last line end (LF, CR) and the last `%` before an offset, found in one search over the bytes not searched
// yet, give the index the search for each occurrence in turn gave, for every form of line end and every sequence of
// offsets that never goes back. The reference below is the loop the reader used before: the next occurrence of
// each byte, found by a forward search, and moved along as the offset grows. The forms of the search that the
// reader may use are written here too (a search over the slice from the last offset searched to the new one) and
// must agree with it; and each of three small mistakes in that form must disagree with it somewhere, so that the
// pins are sharp.
//
// The same is asked of the bounded white-space skip and of the generator that resumes it, when the library has them.

import { Lexer, LONG } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { Work } from '../src/work.ts';
import { random } from './support/claim-packets.ts';

const LINE_BYTES = [0x0a, 0x0d, 0x25] as const;

type Last = (k: 0 | 1 | 2, at: number) => number;

/** The reference: each byte's next occurrence by a forward search, moved along as `at` grows. */
function reference(bytes: Uint8Array): Last {
  const last = [-1, -1, -1];
  const nextOf = LINE_BYTES.map((c) => bytes.indexOf(c));
  return (k, at) => {
    while (nextOf[k] >= 0 && nextOf[k] < at) {
      last[k] = nextOf[k];
      nextOf[k] = bytes.indexOf(LINE_BYTES[k], nextOf[k] + 1);
    }
    return last[k];
  };
}

/** The form of the search over the slice that has not been searched: the last occurrence before `at`. */
function sliced(bytes: Uint8Array, variant: 'right' | 'from-plus-one' | 'first' | 'to-minus-one' = 'right'): Last {
  const whole = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const last = [-1, -1, -1];
  const searched = [0, 0, 0];
  return (k, at) => {
    const from = searched[k];
    if (at > from) {
      const lo = variant === 'from-plus-one' ? from + 1 : from;
      const hi = variant === 'to-minus-one' ? at - 1 : at;
      const slice = whole.subarray(lo, Math.max(lo, hi));
      const r = variant === 'first' ? slice.indexOf(LINE_BYTES[k]) : slice.lastIndexOf(LINE_BYTES[k]);
      if (r >= 0) last[k] = lo + r;
      searched[k] = at;
    }
    return last[k];
  };
}

/** `exported` is the class the reader keeps this in, when the library has it. */
const reader = (await import('../src/reader.ts')) as Record<string, unknown>;
type LastBeforeClass = new (bytes: Uint8Array) => { of: Last };
const Exported = reader.LastBefore as LastBeforeClass | undefined;
const exported = (bytes: Uint8Array): Last => {
  const lb = new Exported!(bytes);
  return (k, at) => lb.of(k, at);
};

/** A call: which byte, and where. */
type Call = [0 | 1 | 2, number];

/** Calls whose offsets never go back: for each offset (with repeats, jumps and the two ends), the three searches in a random order, some left out. */
function calls(r: () => number, length: number): Call[] {
  const out: Call[] = [];
  let at = r() < 0.3 ? 0 : Math.floor(r() * 3);
  while (at <= length) {
    const ks = ([0, 1, 2] as const).filter(() => r() < 0.8).sort(() => r() - 0.5);
    for (const k of ks) out.push([k, at]);
    if (at === length) break;
    const roll = r();
    at = Math.min(length, at + (roll < 0.3 ? 0 : roll < 0.7 ? 1 : roll < 0.9 ? 1 + Math.floor(r() * 4) : Math.floor(r() * (length + 1))));
  }
  return out;
}

/** The first call at which `make(bytes)` and the reference differ, or undefined. */
function firstDifference(bytes: Uint8Array, sequence: Call[], make: (bytes: Uint8Array) => Last): string | undefined {
  const ref = reference(bytes);
  const got = make(bytes);
  for (const [k, at] of sequence) {
    const want = ref(k, at);
    const have = got(k, at);
    if (have !== want) return `byte ${k} before ${at} in [${[...bytes].map((b) => b.toString(16)).join(' ')}]: ${have}, the loop gave ${want}`;
  }
  return undefined;
}

/** Every form of line end, and none, with the byte at the edges. */
const FORMS: [string, number[]][] = [
  ['no line end, no %', [0x61, 0x62, 0x63]],
  ['nothing', []],
  ['one LF', [0x0a]],
  ['one CR', [0x0d]],
  ['one %', [0x25]],
  ['CR LF', [0x0d, 0x0a]],
  ['LF CR', [0x0a, 0x0d]],
  ['CR LF CR LF', [0x0d, 0x0a, 0x0d, 0x0a]],
  ['LF only, many', [0x0a, 0x0a, 0x0a, 0x61, 0x0a]],
  ['CR only, many', [0x0d, 0x61, 0x0d, 0x0d]],
  ['% then LF', [0x25, 0x0a]],
  ['LF then %', [0x0a, 0x25]],
  ['% LF % CR', [0x25, 0x0a, 0x25, 0x0d]],
  ['a comment line and a line', [0x61, 0x25, 0x62, 0x0d, 0x0a, 0x63, 0x0a]],
  ['mixed ends', [0x31, 0x0a, 0x32, 0x0d, 0x33, 0x0d, 0x0a, 0x34, 0x25, 0x0a, 0x35]],
  ['every byte is one', [0x0a, 0x0d, 0x25, 0x0a, 0x0d, 0x25]],
  ['at the first byte only', [0x0a, 0x61, 0x61, 0x61]],
  ['at the last byte only', [0x61, 0x61, 0x61, 0x25]],
];

/** All the offsets in order, then each offset with the three searches repeated, then every pair of offsets (sequences that never go back). */
function sequences(length: number): Call[][] {
  const all: Call[][] = [];
  const ks = [0, 1, 2] as const;
  const inOrder: Call[] = [];
  for (let at = 0; at <= length; at += 1) for (const k of ks) inOrder.push([k, at]);
  all.push(inOrder);
  const twice: Call[] = [];
  for (let at = 0; at <= length; at += 1) for (const k of [2, 0, 1, 2, 1, 0] as const) twice.push([k, at]);
  all.push(twice);
  for (let a = 0; a <= length; a += 1) for (let b = a; b <= length; b += 1) all.push([...ks].flatMap((k): Call[] => [[k, a], [k, b]]));
  return all;
}

const forms = (make: (bytes: Uint8Array) => Last): void => {
  for (const [name, list] of FORMS) {
    it(`gives the index of the loop for ${name}, at every offset and every order of offsets`, () => {
      const bytes = new Uint8Array(list);
      for (const sequence of sequences(bytes.length)) expect(firstDifference(bytes, sequence, make)).toBeUndefined();
    });
  }
  it('gives the index of the loop for 30 000 random byte strings and sequences of offsets', () => {
    const r = random(2001);
    for (let n = 0; n < 30_000; n += 1) {
      const length = Math.floor(r() * 40);
      const density = r();
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) bytes[i] = r() < density ? LINE_BYTES[Math.floor(r() * 3)] : 0x61 + Math.floor(r() * 3);
      expect(firstDifference(bytes, calls(r, length), make)).toBeUndefined();
    }
  });
  it('gives the index of the loop on long strings with a few line ends far apart, and on offsets that jump', () => {
    const r = random(2002);
    for (let n = 0; n < 200; n += 1) {
      const length = 5_000 + Math.floor(r() * 20_000);
      const bytes = new Uint8Array(length).fill(0x61);
      for (let i = 0; i < Math.floor(r() * 12); i += 1) bytes[Math.floor(r() * length)] = LINE_BYTES[Math.floor(r() * 3)];
      expect(firstDifference(bytes, calls(r, length), make)).toBeUndefined();
    }
  });
};

describe('the last line end and the last % before an offset, found by a search over the slice, equal the loop', () => {
  forms((bytes) => sliced(bytes));
});

describe('the pins see a search over the wrong slice, or the wrong end of it', () => {
  const seen = (variant: 'from-plus-one' | 'first' | 'to-minus-one'): boolean => {
    const r = random(2003);
    for (let n = 0; n < 5_000; n += 1) {
      const length = Math.floor(r() * 40);
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) bytes[i] = r() < 0.4 ? LINE_BYTES[Math.floor(r() * 3)] : 0x61;
      if (firstDifference(bytes, calls(r, length), (b) => sliced(b, variant)) !== undefined) return true;
    }
    for (const [, list] of FORMS) {
      const bytes = new Uint8Array(list);
      for (const sequence of sequences(bytes.length)) if (firstDifference(bytes, sequence, (b) => sliced(b, variant)) !== undefined) return true;
    }
    return false;
  };
  it('sees a search that starts one byte late', () => expect(seen('from-plus-one')).toBe(true));
  it('sees a search that ends one byte early', () => expect(seen('to-minus-one')).toBe(true));
  it('sees a search that takes the first occurrence, not the last', () => expect(seen('first')).toBe(true));
});

describe.runIf(Exported !== undefined)('the class the reader keeps the search in equals the loop', () => {
  forms(exported);
});

// ---- the bounded skip of white space and comments ----

const bytesModule = (await import('../src/bytes.ts')) as Record<string, unknown>;
const skipSpace = bytesModule.skipSpace as (bytes: Uint8Array, at: number) => number;
const skipSpaceBounded = bytesModule.skipSpaceBounded as ((bytes: Uint8Array, at: number) => number) | undefined;
const skipSpaceSteps = bytesModule.skipSpaceSteps as ((bytes: Uint8Array, at: number) => Generator<void, number, void>) | undefined;

/** Input made of white space, comments (ended by CR, LF or CR LF, or by the end), and a few other bytes. */
function spaceInput(r: () => number): Uint8Array {
  const parts: number[] = [];
  const length = Math.floor(r() * 120);
  while (parts.length < length) {
    const roll = r();
    if (roll < 0.35) parts.push(0x20);
    else if (roll < 0.45) parts.push(0x0a);
    else if (roll < 0.5) parts.push(0x0d);
    else if (roll < 0.55) parts.push(0x09, 0x0c, 0x00);
    else if (roll < 0.8) {
      parts.push(0x25);
      for (let i = Math.floor(r() * 6); i > 0; i -= 1) parts.push(0x61);
    } else parts.push(0x31 + Math.floor(r() * 3));
  }
  return new Uint8Array(parts);
}

describe.runIf(skipSpaceBounded !== undefined && skipSpaceSteps !== undefined)('the bounded skip of white space and comments gives the end the plain skip gives', () => {
  it('equals skipSpace from every offset of 2 000 generated inputs, run to its end', () => {
    const r = random(2004);
    for (let n = 0; n < 2_000; n += 1) {
      const bytes = spaceInput(r);
      for (let at = 0; at <= bytes.length; at += 1) {
        const want = skipSpace(bytes, at);
        let p = skipSpaceBounded!(bytes, at);
        while (p < 0) p = skipSpaceBounded!(bytes, -p - 1);
        expect(p).toBe(want);
        const steps = skipSpaceSteps!(bytes, at);
        let step = steps.next();
        while (!step.done) step = steps.next();
        expect(step.value).toBe(want);
      }
    }
  });
  it('stops after 4 096 comments, and again after 1 MiB, and resumes to the same end', () => {
    const comments = new Uint8Array(Buffer.from(`${'%\n'.repeat(4097)}x`));
    const spaces = new Uint8Array((1 << 20) + 10).fill(0x20);
    const tail = new Uint8Array(spaces.length + 1);
    tail.set(spaces);
    tail[spaces.length] = 0x78;
    for (const bytes of [comments, tail]) {
      expect(skipSpaceBounded!(bytes, 0)).toBeLessThan(0);
      let turns = 0;
      const steps = skipSpaceSteps!(bytes, 0);
      let step = steps.next();
      while (!step.done) {
        turns += 1;
        step = steps.next();
      }
      expect(turns).toBeGreaterThanOrEqual(1);
      expect(step.value).toBe(skipSpace(bytes, 0));
    }
  });
});

/** Text made of the parts of an object header (numbers in several forms, `obj`, white space, comments) and of a few others. */
function headerInput(r: () => number): Uint8Array {
  const PARTS = ['1', '12', '0', '+4', '-3', '6.0', '.5', '1e3', '0obj', 'obj', 'obj ', ' ', '  ', '\n', '\r', '\r\n', '\t', '\0', '\f', '%c\n', '%', '%\r', '% 1 0 obj\n', 'x', '(', '/', '<<', '99999999999999999999'];
  let text = '';
  const count = 2 + Math.floor(r() * 12);
  for (let i = 0; i < count; i += 1) text += PARTS[Math.floor(r() * PARTS.length)];
  return new Uint8Array(Buffer.from(text, 'latin1'));
}

/** The header of `bytes` at `at` as `headerAt` reads it, and as the stepwise form and the quick form do. */
function readings(bytes: Uint8Array, at: number): { want: unknown; steps: unknown; quick: unknown; long: boolean } {
  const lexer = new Lexer(bytes, new Work({ ...DEFAULT_LIMITS }, undefined));
  const want = lexer.headerAt(at);
  const gen = lexer.headerSteps(at);
  let step = gen.next();
  while (!step.done) step = gen.next();
  const quick = lexer.headerQuick(at);
  return { want, steps: step.value, quick: quick === LONG ? undefined : quick, long: quick === LONG };
}

describe.runIf(typeof Lexer.prototype.headerSteps === 'function' && typeof Lexer.prototype.headerQuick === 'function')('the header read in steps and the quick header equal the header read at once', () => {
  it('gives the header headerAt gives, from every offset of 3 000 generated inputs', () => {
    const r = random(2005);
    for (let n = 0; n < 3_000; n += 1) {
      const bytes = headerInput(r);
      for (let at = 0; at <= bytes.length; at += 1) {
        const { want, steps, quick, long } = readings(bytes, at);
        expect(steps).toEqual(want);
        expect(long).toBe(false);
        expect(quick).toEqual(want);
      }
    }
  });
  it('gives the header headerAt gives when a run of comments or white space is longer than one bounded skip, and says LONG for the quick form', () => {
    const runs = [`${'%\n'.repeat(4097)}`, `${'%x\r'.repeat(4097)}`, ' '.repeat((1 << 20) + 5), '\n'.repeat((1 << 20) + 1)];
    const shapes = (run: string): string[] => [`${run}7 0 obj`, `7${run}0 obj`, `7 0${run}obj`, `7 0${run}obj `, `${run}7 0 ${run}obj`, `${run}x`, `7${run}x`];
    for (const run of runs) {
      for (const text of shapes(run)) {
        const bytes = new Uint8Array(Buffer.from(text, 'latin1'));
        const { want, steps, quick, long } = readings(bytes, 0);
        expect(steps).toEqual(want);
        if (long) expect(quick).toBeUndefined();
        else expect(quick).toEqual(want);
      }
    }
    // Each run is long enough to stop the bounded skip, so that the quick form says so where it must.
    expect(readings(new Uint8Array(Buffer.from(`7 0${runs[0]}obj`, 'latin1')), 0).long).toBe(true);
    expect(readings(new Uint8Array(Buffer.from(`7${runs[2]}0 obj`, 'latin1')), 0).long).toBe(true);
  });
});

// A quick read that stops in a long run remembers where, for the stepwise read at the same offset. A stepwise read
// at any other offset must not use it: it reads from its own offset and gives what the read at once gives there.
// Between two offsets in the same run, a stop before the object number gives the same header either way; the cases
// that tell them apart are those in another run, and those where the stop holds a number already read.
describe.runIf(typeof Lexer.prototype.headerSteps === 'function' && typeof Lexer.prototype.headerQuick === 'function')('a stop remembered at one offset is not used at another', () => {
  const run = ' '.repeat((1 << 20) + 50);
  const text = `x\n${run}12 34 obj\n${run}56${run}78 obj\n`;
  const bytes = new Uint8Array(Buffer.from(text, 'latin1'));
  const first = 2;
  const second = text.indexOf('56') - run.length;
  const third = text.indexOf('56') + 2;
  const at = {
    firstStart: first,
    firstEarly: first + 20,
    firstLate: first + run.length - 10,
    secondStart: second,
    secondLate: second + run.length - 10,
    thirdStart: third,
    thirdLate: third + run.length - 10,
  };
  const lexer = (): Lexer => new Lexer(bytes, new Work({ ...DEFAULT_LIMITS }, undefined));
  const steps = (l: Lexer, offset: number): unknown => {
    const gen = l.headerSteps(offset);
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  };
  const cases: [string, number, number][] = [
    ['in the same run, later', at.firstStart, at.firstLate],
    ['in the same run, earlier', at.firstEarly, at.firstStart],
    ['in a second run after the first', at.firstStart, at.secondStart],
    ['in a second run before the first', at.secondStart, at.firstStart],
    ['in the run where the quick read stopped before the generation', at.secondLate, at.thirdLate],
    ['in a run before one where the quick read stopped before the object number', at.thirdStart, at.secondLate],
  ];
  it.each(cases)('reads at its own offset after a quick read elsewhere: %s', (_name, a, b) => {
    const want = lexer().headerAt(b);
    const l = lexer();
    expect(l.headerQuick(a)).toBe(LONG);
    expect(steps(l, b)).toEqual(want);
  });
  it.each(cases)('reads at its own offset after a later quick read elsewhere: %s', (_name, a, b) => {
    const want = lexer().headerAt(a);
    const l = lexer();
    expect(l.headerQuick(a)).toBe(LONG);
    l.headerQuick(b);
    expect(steps(l, a)).toEqual(want);
  });
  it('reads different headers at the offsets it is asked about', () => {
    const l = lexer();
    expect(l.headerAt(at.firstStart)).toMatchObject({ num: 12, gen: 34 });
    expect(l.headerAt(at.secondStart)).toMatchObject({ num: 56, gen: 78 });
    expect(l.headerAt(at.thirdLate)).toBeUndefined();
  });
});
