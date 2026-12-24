// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The check for a key written twice when keys hold bytes above ASCII (two keys pypdf decodes to one text are one), in
// a dictionary read in steps: the keys are looked at, joined and decoded with a checkpoint and a step after every
// 1 MiB of them, and the joined bytes are decoded in parts that end where the decoder holds no byte of a sequence. The
// names decode to the texts one decode gives, in UTF-8 and GBK, valid or not (U+FFFD written in them, so that the
// strict decoders run too), with a character across the edge of a part and with every kind of byte to join them by;
// the object read in steps is the object read at once. The values are made in code.

import { Lexer, pypdfNames, pypdfNamesSteps, pypdfRepeatsSteps, type ValueReading } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import type { Limits } from '../src/types.ts';
import { PdfDict, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { latin1 } from './support/build.ts';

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

/** What `f` gives: its value, or the error's class and message. */
function settle<T>(f: () => T): T | { error: string; message: string } {
  try {
    return f();
  } catch (error) {
    return { error: (error as Error).constructor.name, message: (error as Error).message };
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

/** Bytes as a name's characters (each byte one Latin-1 character), as the lexer gives names. */
const chars = (...bytes: number[]): string => String.fromCharCode(...bytes);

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

/**
 * Pieces of names: valid UTF-8 of every length, GBK pairs and four-byte sequences, sequences cut short, a first byte
 * alone, a byte order mark, U+FFFD as UTF-8 and as GBK write it, and ASCII letters and digits.
 */
const PIECES = [
  [0xc3, 0xa9], [0xe2, 0x82, 0xac], [0xf0, 0x9f, 0x98, 0x80], [0xc4, 0xe3], [0x81, 0x40], [0xfe, 0xfe], [0x81, 0x30, 0x81, 0x30],
  [0xe3, 0x32, 0x9a, 0x35], [0xe2, 0x82], [0xf0, 0x9f], [0x81, 0x30], [0x81, 0x30, 0x81], [0x81], [0xfe], [0x80], [0xff], [0xef, 0xbb, 0xbf],
  [0xef, 0xbf, 0xbd], [0x84, 0x31, 0xa4, 0x37], [0x41], [0x7a], [0x30], [0x39],
];
/** Pieces valid in UTF-8, for names that the UTF-8 decoding takes. */
const UTF8 = [[0xc3, 0xa9], [0xe2, 0x82, 0xac], [0xf0, 0x9f, 0x98, 0x80], [0xef, 0xbb, 0xbf], [0xef, 0xbf, 0xbd], [0x41], [0x30]];

/** A name of about `length` bytes from `pieces`, with at least one byte above ASCII (first, unless `whole`). */
function name(rand: (n: number) => number, length: number, pieces: number[][], whole = false): string {
  const bytes: number[] = whole ? [...pieces[0]] : [0x80 + rand(0x80)];
  while (bytes.length < length) bytes.push(...pieces[rand(pieces.length)]);
  return chars(...bytes);
}

/** Names of about `total` bytes in all, valid in UTF-8 in the ratio `utf8` (the rest from every piece). */
function names(seed: number, total: number, utf8: number): string[] {
  const rand = random(seed);
  const out: string[] = [];
  for (let size = 0; size < total; ) {
    const n = name(rand, 1 + rand(3000), rand(100) < utf8 ? UTF8 : PIECES);
    out.push(n);
    size += n.length + 1;
  }
  return out;
}

/** A name holding the ASCII bytes from 0 to `to` (and one above ASCII): it decides the byte the names are joined by. */
const holding = (to: number, at = 0x80): string => chars(at, ...Array.from({ length: to + 1 }, (_, c) => c));

/** The names decoded at once and in steps (with the steps given, up to an error), each as its texts or its error. */
function both(list: string[]): { once: unknown; steps: unknown; count: number } {
  let count = 0;
  const steps = settle(() => run(pypdfNamesSteps(list, () => (count += 1))).value);
  return { once: settle(() => pypdfNames(list)), steps, count };
}

describe('names above ASCII decoded in steps are the names decoded at once', () => {
  // The byte the names are joined by: a line feed; NUL (a name holds a line feed); a digit, which a GBK first byte
  // before it does not end; `@`, which a GBK first byte before it pairs with; none (each name decoded on its own).
  // (Where the joining byte is taken into a GBK sequence, the joined decode gives fewer texts than names, and the
  // reading at once fails on it: so does the reading in steps, alike.)
  const JOINS: [string, string[]][] = [
    ['a line feed', []],
    ['NUL', [holding(0x0a, 0x0a)]],
    ['a digit', [holding(0x2f)]],
    ['@', [holding(0x3f)]],
    ['none', [holding(0x7f)]],
  ];

  it.each(JOINS)('joined by %s: the texts one decode gives, or its error, for names mostly valid and mostly not valid in UTF-8', (_join, extra) => {
    for (const [seed, utf8] of [[1, 90], [2, 10], [3, 50]]) {
      const list = names(seed, 2.5 * MiB, utf8);
      list.splice(list.length >> 1, 0, ...extra);
      const r = both(list);
      expect(r.steps, `seed ${seed}`).toEqual(r.once);
      expect(r.count).toBeGreaterThanOrEqual(4);
    }
    // Names whose sequences end within them (UTF-8, and GBK pairs): every name has its text.
    const rand = random(5);
    const list = Array.from({ length: 1_000 }, (_, i) => name(rand, 2_500, i % 2 === 0 ? UTF8 : [[0xc4, 0xe3], [0xfe, 0xfe], [0xb0, 0xa1]], true));
    list.splice(500, 0, ...extra);
    const r = both(list);
    expect(r.steps).toEqual(r.once);
    expect(r.steps).toHaveLength(list.length);
    expect(r.count).toBeGreaterThanOrEqual(4);
  });

  it('every name ending in a GBK first byte, joined by a digit: the texts one decode gives', () => {
    const rand = random(9);
    const list = Array.from({ length: 1_000 }, () => `${name(rand, 2_500, [[0x81, 0x40], [0xc4, 0xe3], [0x81, 0x30, 0x81, 0x30]])}\x81`);
    list.push(holding(0x2f));
    const r = both(list);
    expect(r.steps).toEqual(r.once);
    expect(r.count).toBeGreaterThanOrEqual(8);
  });

  it.each([
    ['UTF-8, four bytes', [0xf0, 0x9f, 0x98, 0x80], '\u{1f600}'],
    ['UTF-8, three bytes', [0xe2, 0x82, 0xac], '\u20ac'],
    ['GBK, two bytes', [0x81, 0x40], '\u4e02'],
    ['GBK, four bytes', [0x81, 0x30, 0x81, 0x30], '\x80'],
  ])('a character across the edge of a part (%s): decoded whole, at every place of the edge in it', (_kind, sequence, text) => {
    for (let shift = 0; shift < sequence.length; shift += 1) {
      // A first name that moves the edge of the first part (1 MiB) by `shift` bytes (and is its own text: a GBK first
      // byte at its end), then names of the character only.
      const list = [chars(...Array.from({ length: shift }, () => 0x41), 0xe9), ...Array.from({ length: 600 }, () => chars(...Array.from({ length: 2_400 }, (_, i) => sequence[i % sequence.length])))];
      const r = both(list);
      expect(r.steps, `shift ${shift}`).toEqual(r.once);
      expect(r.steps).toEqual([list[0], ...Array.from({ length: 600 }, () => text.repeat(2_400 / sequence.length))]);
      expect(r.count).toBeGreaterThanOrEqual(1);
    }
  });

  it('a byte order mark at the start of the first name is dropped, as one decode drops it; at the start of a later part it is kept', () => {
    // Each name a byte order mark and 1,800 é in UTF-8: the parts start at the start of a name.
    const list = Array.from({ length: 1_200 }, () => chars(0xef, 0xbb, 0xbf, ...Array.from({ length: 3_600 }, (_, i) => (i % 2 === 0 ? 0xc3 : 0xa9))));
    const r = both(list);
    expect(r.steps).toEqual(r.once);
    expect((r.steps as string[])[0].startsWith('\xe9')).toBe(true);
    expect((r.steps as string[])[1].startsWith('\ufeff')).toBe(true);
  });

  it('few names: decoded at once, no step', () => {
    const list = names(4, 200_000, 50);
    const r = both(list);
    expect(r.steps).toEqual(r.once);
    expect(r.count).toBe(0);
  });
});

describe('the steps of the check', () => {
  /** The check of `entries` in steps: whether a key repeats, its steps, and how many checkpoints came. */
  const check = (entries: [string, PdfValue][]): { repeats: boolean; steps: number; checkpoints: number } => {
    let checkpoints = 0;
    const r = run(pypdfRepeatsSteps(entries, () => (checkpoints += 1)));
    return { repeats: r.value, steps: r.steps, checkpoints };
  };
  const entriesOf = (keys: string[]): [string, PdfValue][] => keys.map((k, i) => [k, i]);

  it('a checkpoint and a step after every 1 MiB of keys looked at, joined and decoded', () => {
    // 3,000 keys of 1,000 UTF-8 bytes (é) and a number: one step per 1 MiB of the work, each key counted 64 bytes more.
    // Looked at for a repeat (3.05 MiB), for their ASCII bytes (3.05), joined (3.05), decoded in three parts (2.87),
    // taken from the decoding (the names and their texts, 4.50), noted when decoded (3.05), compared (1.63): 21.
    const utf8 = Array.from({ length: 3_000 }, (_, i) => `${'\xc3\xa9'.repeat(500)}${i}`);
    expect(check(entriesOf(utf8))).toEqual({ repeats: false, steps: 21, checkpoints: 21 });
    // With a key holding every ASCII byte, each decoded on its own: 3.05 + 3.05, then decoded (3.05), 3.05, 1.63: 13.
    expect(check(entriesOf([...utf8, holding(0x7f)]))).toEqual({ repeats: false, steps: 13, checkpoints: 13 });
    // Keys valid in GBK only: joined and decoded as UTF-8 (3.05 + 2.87 + 5.93), then as GBK (3.05 + 2.87 + 4.50): 32.
    const gbk = Array.from({ length: 3_000 }, (_, i) => `${'\xc4\xe3'.repeat(500)}${i}`);
    expect(check(entriesOf(gbk))).toEqual({ repeats: false, steps: 32, checkpoints: 32 });
    // Two keys pypdf decodes to one text (in GBK and in UTF-8): the check ends at them, true.
    expect(check(entriesOf([...utf8, '\xc4\xe3x', '\xe4\xbd\xa0x']))).toMatchObject({ repeats: true });
  });

  it('the time limit and an abort are seen at those steps', () => {
    const keys = entriesOf(Array.from({ length: 3_000 }, (_, i) => `${'\xc3\xa9'.repeat(500)}${i}`));
    expect(() => run(pypdfRepeatsSteps(keys, () => work({ timeoutMs: 0 }).checkpoint()))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => run(pypdfRepeatsSteps(keys, () => work({}, AbortSignal.abort()).checkpoint()))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    // Keys of less than 1 MiB in all: no step, nothing checked.
    expect(check(keys.slice(0, 100))).toEqual({ repeats: false, steps: 0, checkpoints: 0 });
  });
});

describe('a dictionary of keys above ASCII, read in steps', () => {
  /** A dictionary of 20,000 keys of 38 bytes or so, written with `#xx`; `extra` keys are put in at `at` (0 to 1). */
  const dict = (wide: boolean, extra: string[] = [], at = 0.5): string => {
    const keys = Array.from({ length: 20_000 }, (_, i) => `/K${wide ? '#c3#a9'.repeat(16) : 'e'.repeat(32)}${i}`);
    keys.splice(Math.floor(keys.length * at), 0, ...extra);
    return `<< ${keys.map((k) => `${k} 1`).join(' ')} >>`;
  };
  const read = (source: string): ValueReading => new Lexer(latin1(source), work()).valueAt(0);
  const steps = (source: string): { reading: ValueReading; steps: number } => {
    const r = run(new Lexer(latin1(source), work()).valueAtSteps(0));
    return { reading: r.value, steps: r.steps };
  };
  const keysOf = (v: PdfValue | undefined): unknown => (v instanceof PdfDict ? v.entries.map(([k]) => k) : v);
  const shown = (r: ValueReading): unknown => ({ ...r, value: keysOf(r.value), alternate: keysOf(r.alternate) });
  /** Two keys that hold, between them, every ASCII byte (each short enough not to be irregular for its length). */
  const hex = (from: number, to: number): string => Array.from({ length: to - from }, (_, i) => `#${(from + i).toString(16).padStart(2, '0')}`).join('');
  const ALL = [`/#80${hex(0, 64)}`, `/#80${hex(64, 128)}`];

  it('is the dictionary read at once: the same reading, and the same keys found repeated', () => {
    // Keys pypdf decodes alike (UTF-8 and Latin-1; GBK and UTF-8), at the start, the middle and the end, or none;
    // alone, beside a key holding a line feed, or beside keys holding every ASCII byte.
    for (const [pair, repeats] of [[[], false], [['/X#c3#a9', '/X#e9'], true], [['/A#c4#e3', '/A#e4#bd#a0'], true]] as [string[], boolean][]) {
      for (const beside of [[], ['/#e9#0a#e9'], ALL]) {
        for (const at of [0, 0.5, 1]) {
          const source = dict(true, [...pair, ...beside], at);
          const once = read(source);
          const stepped = withClock(() => steps(source));
          expect(shown(stepped.reading), `${pair.join(' ')} ${beside.length} ${at}`).toEqual(shown(once));
          if (beside.length === 0) expect(once.irregular ?? false).toBe(repeats);
        }
      }
    }
  });

  it('gives steps of its own: more than the same dictionary with ASCII keys', () => {
    withClock(() => {
      const wide = steps(dict(true)).steps;
      const ascii = steps(dict(false)).steps;
      expect(wide).toBeGreaterThanOrEqual(ascii + 3);
    });
  });

  it('sees an abort at those steps, after the last value is read', () => {
    // The abort comes before the last step: only a checkpoint of the check can see it.
    const source = dict(true);
    const total = withClock(() => steps(source).steps);
    const controller = new AbortController();
    const reading = new Lexer(latin1(source), work({}, controller.signal)).valueAtSteps(0);
    withClock(() => {
      for (let i = 0; i < total - 1; i += 1) reading.next();
      controller.abort();
      expect(() => reading.next()).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    });
  });
});
