// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Names and numbers of any length. A name or a number written in at most 4,096 bytes is read as before; a
// longer one is outside the accepted form: it is read as a token without its value, the object holding it
// counts as unresolved and the file as repaired, and such a name is never a dictionary key and equals no other
// name. Whatever the length, reading one costs time and memory in proportion to the file, gives the event loop
// its turns, and honours an abort and the time limit. The time bounds are those of the reference machine; a
// slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.

import { inspect, open, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { Lexer } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { PdfDict, PdfKeyword, PdfName, PdfString, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { appendUpdate, doc, latin1 } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

/** The longest name and number, as written, that are read with their value. */
const CAP = 4096;

/** One reading of the value written as `source` (Latin-1), with the default limits unless others are given. */
function read(source: string | Uint8Array, limits: Partial<typeof DEFAULT_LIMITS> = {}, signal?: AbortSignal) {
  const bytes = typeof source === 'string' ? latin1(source) : source;
  return new Lexer(bytes, new Work({ ...DEFAULT_LIMITS, ...limits }, signal)).valueAt(0);
}

/** A value as short text: names and keywords as they read, the rest as String gives it. */
const shown = (v: PdfValue): string => (v instanceof PdfName ? `/${v.name}` : v instanceof PdfKeyword ? v.word : String(v));

const nameOf = (v: PdfValue | undefined): string => {
  if (!(v instanceof PdfName)) throw new Error('not a name');
  return v.name;
};

/** A name of `n` bytes as written after the `/`, of `fill`. */
const longName = (n: number, fill = 'a'): string => `/${fill.repeat(n)}`;

describe('a name written in at most 4,096 bytes is read as before', () => {
  // [as written, value, irregular]
  const cases: [string, string, boolean][] = [
    ['/Type', 'Type', false],
    ['/A#42C', 'ABC', false],
    ['/A#4a#4A', 'AJJ', false],
    ['/a#e9', 'a\xe9', false],
    ['/a\xe9b', 'a\xe9b', false],
    ['/a#zz', 'a#zz', true],
    ['/a#4x', 'a#4x', true],
    ['/a#00b', 'a\x00b', true],
    ['/a\x01b', 'a\x01b', true],
    ['/a\x7fb', 'a\x7fb', true],
    ['/a#\x01b', 'a#\x01b', true],
    ['/a#4', 'a#4', true],
    ['/a#', 'a#', true],
    ['/', '', false],
    ['/#41#42', 'AB', false],
  ];
  for (const [written, value, irregular] of cases) {
    it(`${JSON.stringify(written)} is ${JSON.stringify(value)}${irregular ? ', irregular' : ''}`, () => {
      const r = read(written);
      expect(nameOf(r.value)).toBe(value);
      expect(r.irregular === true).toBe(irregular);
      expect(r.odd).toBe(false);
      expect(r.end).toBe(written.length);
    });
  }

  it('ends where a `#` meets a delimiter, as pdf.js reads it', () => {
    const r = read('[/a#/b /a#4/b /a#z/b /a#4z/b]');
    expect((r.value as PdfValue[]).map(nameOf)).toEqual(['a#', 'b', 'a#4', 'b', 'a#z', 'b', 'a#4z', 'b']);
    expect(r.irregular).toBe(true);
    expect(r.odd).toBe(false);
  });

  it('a vertical tab: the name whole for pdf.js, two tokens for qpdf', () => {
    const r = read('[/a\x0bb]');
    expect((r.value as PdfValue[]).map(shown)).toEqual(['/a\x0bb']);
    expect(r.alternate).toBeDefined();
    expect(nameOf((r.alternate as PdfValue[])[0])).toBe('a');
  });

  it('a byte above ASCII, written or by `#xx`, counts for keys pypdf decodes alike (UTF-8 é and Latin-1 é)', () => {
    expect(read('<< /\xc3\xa9 1 /\xe9 2 >>').irregular).toBe(true);
    expect(read('<< /#c3#a9 1 /#e9 2 >>').irregular).toBe(true);
    expect(read('<< /\xc3\xa9 1 /x 2 >>').irregular).toBeUndefined();
  });

  it('a name of more than 127 bytes once decoded is irregular, as before', () => {
    expect(read(longName(127)).irregular).toBeUndefined();
    expect(read(longName(128)).irregular).toBe(true);
    // 129 bytes as written, 127 once decoded.
    expect(read(`/${'a'.repeat(126)}#41`).irregular).toBeUndefined();
  });

  it('exactly 4,096 bytes as written: the whole value, not odd', () => {
    const plain = read(longName(CAP));
    expect(nameOf(plain.value)).toBe('a'.repeat(CAP));
    expect(plain.odd).toBe(false);
    expect(plain.irregular).toBe(true);
    const escaped = read(`/${'a'.repeat(CAP - 3)}#41`);
    expect(nameOf(escaped.value)).toBe(`${'a'.repeat(CAP - 3)}A`);
    expect(escaped.odd).toBe(false);
    const high = read(`/${'\xe9'.repeat(CAP)} `);
    expect(nameOf(high.value)).toBe('\xe9'.repeat(CAP));
    expect(high.odd).toBe(false);
  });
});

describe('a name written in more than 4,096 bytes is a token without its value', () => {
  it('4,097 bytes as written: odd and irregular, its first 4,097 bytes as written, escapes not decoded', () => {
    const plain = read(longName(CAP + 1));
    expect(plain.odd).toBe(true);
    expect(plain.irregular).toBe(true);
    expect(nameOf(plain.value)).toBe('a'.repeat(CAP + 1));
    // 4,097 bytes as written, 4,095 once decoded: the written length decides.
    const escaped = read(`/${'a'.repeat(CAP - 2)}#41 `);
    expect(escaped.odd).toBe(true);
    expect(nameOf(escaped.value)).toBe(`${'a'.repeat(CAP - 2)}#41`);
    const big = read(`${longName(50_000, '#41')}`);
    expect(nameOf(big.value)).toBe('#41'.repeat(50_000).slice(0, CAP + 1));
    expect(big.end).toBe(1 + 150_000);
  });

  it('4,097 bytes as written at the end of the data, with or without an escape at the edge', () => {
    for (const written of [longName(CAP + 1), `/${'a'.repeat(CAP - 2)}#41`, `/${'a'.repeat(CAP - 1)}#4`, `/${'a'.repeat(CAP)}#`]) {
      const r = read(written);
      expect(r.odd, written.slice(-4)).toBe(true);
      expect(nameOf(r.value)).toHaveLength(CAP + 1);
    }
    for (const written of [longName(CAP), `/${'a'.repeat(CAP - 3)}#41`, `/${'a'.repeat(CAP - 1)}#`]) {
      const r = read(written);
      expect(r.odd, written.slice(-4)).toBe(false);
    }
  });

  it('ends where any name ends: white space, a delimiter or the end of data', () => {
    const r = read(`[${longName(10_000)}/b ${longName(10_000)}(x)]`);
    const items = r.value as PdfValue[];
    expect(items).toHaveLength(4);
    expect(nameOf(items[1])).toBe('b');
    expect(r.odd).toBe(true);
  });

  it('is never a dictionary key: two long keys that begin alike are both left out, for pdf.js and for qpdf', () => {
    const a = `${longName(CAP + 1, 'k')}A`;
    const b = `${longName(CAP + 1, 'k')}B`;
    const r = read(`<< /Type /T ${a} 1 ${b} 2 /Next 3 >>`);
    expect(r.odd).toBe(true);
    const d = r.value as PdfDict;
    expect(d.entries.map(([k]) => k)).toEqual(['Type', 'Next']);
    expect(d.get('k'.repeat(CAP + 1))).toBeUndefined();
    // With a vertical tab elsewhere, the dictionary is read the qpdf way too: the same keys.
    const q = read(`<< /Type /T\x0b ${a} 1 ${b} 2 /Next 3 >>`);
    expect(q.alternate).toBeInstanceOf(PdfDict);
    expect((q.alternate as PdfDict).entries.map(([k]) => k)).toEqual(['Type', 'Next']);
  });

  it('equals no name of the accepted form: a name of the accepted form is at most 4,096 bytes once decoded', () => {
    const r = read(longName(CAP + 1));
    expect(nameOf(r.value).length).toBe(CAP + 1);
    expect(nameOf(read(longName(CAP)).value).length).toBe(CAP);
  });

  it('honours the time limit and an abort while it is scanned', () => {
    const name = longName(3 << 20);
    expect(() => read(name, { timeoutMs: 0 })).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => read(name, {}, AbortSignal.abort())).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    // Within the accepted form there is nothing long to check.
    expect(nameOf(read(longName(CAP), { timeoutMs: 0 }).value)).toHaveLength(CAP);
  });
});

describe('a number written in at most 4,096 bytes is read as before; a longer one has no value', () => {
  it('exactly 4,096 bytes as written: its value', () => {
    expect(read(`${'0'.repeat(CAP - 1)}7`).value).toBe(7);
    expect(read(`-${'0'.repeat(CAP - 2)}7`).value).toBe(-7);
    expect(read(`${'0'.repeat(CAP - 3)}1.5`).value).toBe(1.5);
    expect(read('1'.repeat(CAP)).value).toBe(Number.POSITIVE_INFINITY);
    const r = read(`${'0'.repeat(CAP - 1)}7`);
    expect(r.odd).toBe(false);
    expect(r.irregular).toBeUndefined();
  });

  it('4,097 bytes as written: odd and irregular, no value', () => {
    for (const written of [`${'0'.repeat(CAP)}7`, `-${'0'.repeat(CAP - 1)}7`, `${'0'.repeat(CAP - 2)}1.5`, `-\n${'\n'.repeat(CAP)}5`]) {
      const r = read(`${written} `);
      expect(r.odd, JSON.stringify(written.slice(0, 4))).toBe(true);
      expect(r.irregular).toBe(true);
      expect(Number.isNaN(r.value)).toBe(true);
      expect(r.valueEnd).toBe(written.length);
    }
  });

  it('4,097 bytes as written, whatever ends it: the end of data, or a sign and line ends without a digit', () => {
    // The last byte of the token is the last one read: the end of the data, or the byte that ends the line ends.
    const atEnd = read('7'.repeat(CAP + 1));
    expect(atEnd.odd).toBe(true);
    expect(Number.isNaN(atEnd.value)).toBe(true);
    expect(atEnd.valueEnd).toBe(CAP + 1);
    const signOnly = read(`[-${'\n'.repeat(CAP)} ]`);
    expect(signOnly.odd).toBe(true);
    expect((signOnly.value as PdfValue[]).map(shown)).toEqual(['NaN']);
    const pointOnly = read(`[+${'\r'.repeat(CAP - 1)}. ]`);
    expect(pointOnly.odd).toBe(true);
    expect((pointOnly.value as PdfValue[]).map(shown)).toEqual(['NaN']);
    // One byte less: read as before.
    expect(read('7'.repeat(CAP)).value).toBe(Number.POSITIVE_INFINITY);
    const shorter = read(`[-${'\n'.repeat(CAP - 1)} ]`);
    expect(shorter.odd).toBe(false);
    expect((shorter.value as PdfValue[]).map(shown)).toEqual(['0']);
  });

  it('ends where pdf.js ends it: a second point, or any byte that cannot continue it', () => {
    const r = read(`[${'1'.repeat(10_000)}.5.5 ${'2'.repeat(10_000)}-3/x]`);
    const items = r.value as PdfValue[];
    expect(items.length).toBe(4);
    expect(items[1]).toBe(0.5);
    expect(nameOf(items[3])).toBe('x');
    expect(r.odd).toBe(true);
  });

  it('is never part of a reference, as number or as generation', () => {
    const asNumber = read(`[${'0'.repeat(CAP)}1 0 R]`).value as PdfValue[];
    expect(asNumber.map(shown)).toEqual(['NaN', '0', 'R']);
    const asGeneration = read(`[1 ${'0'.repeat(CAP + 1)} R]`).value as PdfValue[];
    expect(asGeneration.map(shown)).toEqual(['1', 'NaN', 'R']);
  });

  it('honours the time limit and an abort while it is scanned', () => {
    const number = '1'.repeat(3 << 20);
    expect(() => read(number, { timeoutMs: 0 })).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => read(number, {}, AbortSignal.abort())).toThrow(expect.objectContaining({ code: 'ABORTED' }));
  });
});

describe('a literal string with escapes readers read differently, many of them', () => {
  /** The readings of the string at each offset of `at` in `source`, in that order, by one lexer. */
  const irregularAt = (source: string, at: number[]): boolean[] => {
    const lexer = new Lexer(latin1(source), new Work({ ...DEFAULT_LIMITS }, undefined));
    return at.map((i) => lexer.valueAt(i).irregular === true);
  };

  it('a string holds such an escape when one stands inside it, wherever the read starts, as before', () => {
    // (a \q (b) c \q (d \q) e): the outer string and (d \q) hold one, (b) does not.
    const source = '(a\\q(b)c\\q(d\\q)e)';
    const opens = [0, 4, 10];
    expect(irregularAt(source, opens)).toEqual([true, false, true]);
    expect(irregularAt(source, [...opens].reverse())).toEqual([true, false, true]);
    expect(irregularAt(source, [4, 0, 10])).toEqual([false, true, true]);
  });

  it('decoding a long literal or hex string honours an abort', () => {
    for (const source of [`(${'\\n'.repeat(1 << 20)})`, `<${'41'.repeat(1 << 20)}>`]) {
      const controller = new AbortController();
      const value = read(source, {}, controller.signal).value as PdfString;
      controller.abort();
      expect(() => value.bytes(), source.slice(0, 3)).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    }
  });

  it('a read that starts at an escaped parenthesis sees the escapes after it only', () => {
    // (x \q \( y \q), without the spaces: read from the escaped `(`, it holds the second \q; without that one, none.
    expect(irregularAt('(x\\q\\(y\\q)', [0, 5])).toEqual([true, true]);
    expect(irregularAt('(x\\q\\(y)', [0, 5])).toEqual([true, false]);
  });
});

/** Where a token stands in a one-page document. */
const PLACES: { name: string; file: (token: string) => Uint8Array; key?: boolean }[] = [
  { name: 'as a whole object', file: (t) => doc({ objects: [{ num: 4, body: t }] }) },
  { name: 'as a value', file: (t) => doc({ objects: [{ num: 4, body: `<< /A ${t} >>` }] }) },
  { name: 'as a key', file: (t) => doc({ objects: [{ num: 4, body: `<< ${t} 1 >>` }] }), key: true },
  { name: 'in an object stream', file: (t) => doc({ objectStreams: [{ num: 6, members: [{ num: 5, body: `<< /A ${t} >>` }] }] }) },
];

async function summary(bytes: Uint8Array) {
  const pdf = await open(bytes);
  const r = pdf.inspect();
  return { repaired: r.structure.repaired, unresolved: r.active.unresolved, pages: pdf.pageCount, complete: pdf.readEmbeddedFiles().complete };
}

describe('at the edge of the accepted form, in a file', () => {
  for (const place of PLACES) {
    for (const [kind, token] of [
      ['name', (n: number) => longName(n)],
      ['name with #xx', (n: number) => `/${'a'.repeat(n - 3)}#41`],
      ['number', (n: number) => `${'0'.repeat(n - 1)}1`],
    ] as const) {
      if (place.key && kind === 'number') continue;
      it(`a ${kind} ${place.name}: 4,096 bytes read as before, 4,097 repaired with that object unresolved`, async () => {
        // As 0.2.6 describes these files, at 4,096 and at 4,097 bytes alike (a name over 127 bytes, and a number
        // not in its plain form, leave the embedded files report incomplete).
        const before = { repaired: false, unresolved: 0, pages: 1, complete: false };
        expect(await summary(place.file(token(CAP - 1)))).toEqual(before);
        expect(await summary(place.file(token(CAP)))).toEqual(before);
        expect(await summary(place.file(token(CAP + 1)))).toEqual({ ...before, repaired: true, unresolved: 1 });
      });
    }
  }

  it('the last member of an object stream whose data ends on the token: 4,096 bytes read as before, 4,097 repaired', async () => {
    // Data `5 0 <token>`, with nothing after the token.
    const stream = (token: string) => doc({ objects: [{ num: 6, dict: '/Type /ObjStm /N 1 /First 4', stream: `5 0 ${token}` }] });
    const before = { repaired: false, unresolved: 0, pages: 1, complete: false };
    for (const token of [(n: number) => `${'0'.repeat(n - 1)}1`, (n: number) => longName(n)]) {
      expect(await summary(stream(token(CAP)))).toEqual(before);
      expect(await summary(stream(token(CAP + 1)))).toEqual({ ...before, repaired: true, unresolved: 1 });
    }
  });

  it('two definitions of the catalog that differ only after the first 4,097 bytes of a name are both unresolved', async () => {
    const prefix = 'n'.repeat(CAP + 1);
    const catalog = (value: string) => ({ num: 1, body: `<< /Type /Catalog /Pages 2 0 R /Extra ${value} >>` });
    const twice = (a: string, b: string) => appendUpdate(doc({ catalog: `/Extra ${a}` }), { objects: [catalog(b)] });
    // The same short name twice: one reading, complete.
    const same = await summary(twice('/n', '/n'));
    expect(same).toEqual({ repaired: false, unresolved: 0, pages: 1, complete: true });
    // Two short names that differ: incomplete, so taking the long names below as equal would make it complete.
    expect((await summary(twice('/n', '/m'))).complete).toBe(false);
    for (const [a, b] of [
      [`/${prefix}A`, `/${prefix}B`],
      [`/${prefix}A`, `/${prefix}A`],
    ]) {
      const long = await summary(twice(a, b));
      expect(long.repaired).toBe(true);
      expect(long.unresolved).toBeGreaterThanOrEqual(1);
      expect(long.complete).toBe(false);
    }
    // As keys: the same.
    const keys = await summary(appendUpdate(doc({ catalog: `/${prefix}A 1` }), { objects: [{ num: 1, body: `<< /Type /Catalog /Pages 2 0 R /${prefix}B 1 >>` }] }));
    expect(keys.repaired).toBe(true);
    expect(keys.unresolved).toBeGreaterThanOrEqual(1);
    expect(keys.complete).toBe(false);
  });
});

// ---- cost ------------------------------------------------------------------------------------------------------

/** About the size of the largest file the default limits accept, less the room the document takes. */
const BIG = 18_900_000;

/**
 * Opens `bytes`, inspects it and reads its metadata and embedded files; returns how long it took, the longest
 * the event loop waited for a turn meanwhile, and how much the resident memory grew at most.
 */
async function measure(bytes: Uint8Array): Promise<{ ms: number; gap: number; grew: number }> {
  // From a collected heap, when the runner exposes gc: what earlier tests left is not counted as growth.
  (globalThis as { gc?: () => void }).gc?.();
  const base = process.memoryUsage().rss;
  let peak = base;
  let gap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 1);
  const start = performance.now();
  try {
    const pdf = await open(bytes);
    pdf.inspect();
    pdf.readMetadata();
    pdf.readEmbeddedFiles();
  } finally {
    clearInterval(timer);
  }
  const end = performance.now();
  return { ms: end - start, gap: Math.max(gap, end - last), grew: Math.max(0, peak - base) };
}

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

/** Files of about 19 MB, most of it one name, number or string. */
const SHAPES: { name: string; make: () => Uint8Array; abort?: true }[] = [
  { name: 'a name as a key', make: () => PLACES[2].file(longName(BIG)) },
  { name: 'a name of bytes above ASCII as a value', make: () => PLACES[1].file(longName(BIG, '\xe9')) },
  { name: 'a name of #xx escapes in an object stream', make: () => PLACES[3].file(longName(BIG / 3, '#41')) },
  { name: 'a name of bad escapes as a whole object', make: () => PLACES[0].file(longName(BIG / 3, '#zz')) },
  { name: 'a name with a vertical tab, as a key (read twice)', make: () => PLACES[2].file(`${longName(BIG / 2)}\x0b${'a'.repeat(BIG / 2)}`) },
  { name: 'a number in an object stream', make: () => PLACES[3].file('1'.repeat(BIG)) },
  { name: 'a real number as a whole object', make: () => PLACES[0].file(`1.${'1'.repeat(BIG)}`) },
  { name: 'a literal string of escapes readers read differently, as a value', make: () => PLACES[1].file(`(${'\\q'.repeat(BIG / 2)})`) },
  {
    name: 'a name after ten trailer keywords in comments (read again for each)',
    abort: true,
    make: () => {
      const base = Buffer.from(doc()).toString('latin1');
      return latin1(`${base}${'%trailer\n'.repeat(10)}${longName(BIG)}\n`);
    },
  },
  {
    name: 'a number after ten trailer keywords in comments (read again for each)',
    abort: true,
    make: () => {
      const base = Buffer.from(doc()).toString('latin1');
      return latin1(`${base}${'%trailer\n'.repeat(10)}${'1'.repeat(BIG)}\n`);
    },
  },
];

describe('a name, a number or a string of 19 MB costs about what the file does', () => {
  for (const shape of SHAPES) {
    it(`${shape.name}: the event loop never held long, memory well below the default budget`, async () => {
      const bytes = shape.make();
      expect(bytes.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxBytes);
      const before = sample();
      const r = await measure(bytes);
      const factor = slowdown([...before, ...sample()]);
      // 0.2.6 held the event loop for about a second and grew by 700 MB to 2 GB on these.
      // (Up to three times the bound on a slower machine, as in the budget tests.)
      expect(r.gap).toBeLessThan(allowance(150, factor, 450));
      expect(r.grew).toBeLessThan(150e6);
    });
  }

  // (Files that take several times 100 ms, so that the abort and the time limit always fall during the call.)
  for (const shape of SHAPES.filter((x) => x.abort)) {
    it(`${shape.name}: an abort at 100 ms and timeoutMs 100 both settle the call within 150 ms`, async () => {
      const bytes = shape.make();
      const before = sample();
      const controller = new AbortController();
      // Lateness counts from when the abort was due, not from when its timer ran: a call that holds the event loop
      // delays the timer too.
      const due = performance.now() + 100;
      const timer = setTimeout(() => controller.abort(), 100);
      const aborted = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      const timed = await settle(bytes, { limits: { timeoutMs: 100 } });
      const factor = slowdown([...before, ...sample()]);
      expect(aborted.error?.code).toBe('ABORTED');
      expect(aborted.end - due).toBeLessThan(allowance(150, factor, 450));
      expect(timed.error?.code).toBe('TIMEOUT');
      expect(timed.ms).toBeLessThan(100 + allowance(150, factor, 450));
    });
  }
});
