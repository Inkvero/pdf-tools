// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A string of the document information dictionary turned into text in steps: 1 MiB of bytes at a time, with a
// checkpoint and a step between two parts. The text is the one `textOf` gives at once, for UTF-8 and UTF-16BE after
// their byte order marks and for PDFDocEncoding, with characters, broken sequences, surrogates and marks at the edges of
// the parts (generated, from fixed seeds); a string of 1 MiB or less is turned into text at once, as before; the time
// limit and an abort are seen between two parts; and the document information is read with these steps. The files are
// made in code.

import { analyse, textOfSteps } from '../src/document.ts';
import { open } from '../src/index.ts';
import { DEFAULT_LIMITS, readArguments } from '../src/options.ts';
import { textOf } from '../src/text.ts';
import { Work } from '../src/work.ts';
import { doc } from './support/build.ts';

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

const UTF8_MARK = [0xef, 0xbb, 0xbf];
const UTF16_MARK = [0xfe, 0xff];

/** UTF-8 characters of every length. */
const UTF8_VALID = [[0x41], [0xc3, 0xa9], [0xe2, 0x82, 0xac], [0xf0, 0x9f, 0x98, 0x80], [0xef, 0xbf, 0xbd]];
/** Those, sequences cut short, stray bytes, an encoded surrogate, an overlong form, a code point above U+10FFFF, and marks. */
const UTF8_PIECES = [...UTF8_VALID, [0xc3], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0x80], [0xbf], [0xff], [0xed, 0xa0, 0x80], [0xc0, 0xaf], [0xf4, 0x90, 0x80, 0x80], UTF8_MARK, UTF16_MARK];
/** UTF-16BE code units: characters, a surrogate pair, each surrogate alone, both marks, a lone byte. */
const UTF16BE_PIECES = [[0x00, 0x41], [0x00, 0xe9], [0x20, 0xac], [0xd8, 0x3d, 0xde, 0x00], [0xd8, 0x3d], [0xde, 0x00], [0xdb, 0xff], [0xfe, 0xff], [0xff, 0xfe], [0x00]];
/** PDFDocEncoding: bytes that differ from Latin-1, undefined ones, and the starts of each mark. */
const PDFDOC_PIECES = [[0x80], [0x9f], [0xad], [0x18], [0x1f], [0xa0], [0x7f], [0x00], UTF8_MARK, UTF16_MARK, [0xff, 0xfe], [0xd8, 0x3d, 0xde, 0x00]];

interface Form {
  name: string;
  /** The bytes it starts with. */
  start: number[];
  /** Where the parts are counted from: the first byte after the form's mark. */
  from: number;
  /** What is put about each edge of a part and at the end, so that some piece is cut there. */
  pieces: number[][];
  /** What fills the rest, a piece drawn at a time. */
  fill: number[][];
}

const table = (n: number, piece: (i: number) => number[]): number[][] => Array.from({ length: n }, (_, i) => piece(i));
const BYTES = table(256, (c) => [c]);
const LETTERS = table(26, (i) => [0x61 + i]);
/** Printable bytes PDFDocEncoding maps as Latin-1 (the marks' bytes among them). */
const LATIN1 = BYTES.filter(([c]) => (c >= 0x20 && c <= 0x7e) || c >= 0xae);

const FORMS: Form[] = [
  { name: 'UTF-8 after its mark, valid', start: UTF8_MARK, from: 3, pieces: UTF8_VALID, fill: UTF8_VALID },
  { name: 'UTF-8 after its mark, random bytes', start: UTF8_MARK, from: 3, pieces: UTF8_PIECES, fill: BYTES },
  { name: 'UTF-8 after its mark, then a second mark', start: [...UTF8_MARK, ...UTF8_MARK], from: 3, pieces: UTF8_PIECES, fill: LETTERS },
  { name: 'UTF-16BE after its mark, random code units', start: UTF16_MARK, from: 2, pieces: UTF16BE_PIECES, fill: table(65536, (u) => [u >> 8, u & 0xff]) },
  { name: 'UTF-16BE after its mark, then a second mark', start: [...UTF16_MARK, ...UTF16_MARK], from: 2, pieces: UTF16BE_PIECES, fill: table(26, (i) => [0x00, 0x61 + i]) },
  { name: 'PDFDocEncoding, random bytes', start: [0x80], from: 0, pieces: PDFDOC_PIECES, fill: BYTES },
  { name: 'PDFDocEncoding, Latin-1 bytes only, marks at the edges', start: [0x41], from: 0, pieces: [UTF8_MARK, UTF16_MARK, [0xfe], [0xef, 0xbb]], fill: LATIN1 },
  { name: 'PDFDocEncoding that looks like UTF-16BE without a mark', start: [0x00, 0x41], from: 0, pieces: [UTF16_MARK, [0xd8, 0x3d, 0xde, 0x00], [0x00, 0x80]], fill: table(26, (i) => [0x00, 0x61 + i]) },
  { name: 'PDFDocEncoding after a UTF-16LE mark', start: [0xff, 0xfe], from: 0, pieces: [[0x41, 0x00], [0x3d, 0xd8, 0x00, 0xde], UTF16_MARK, UTF8_MARK], fill: table(26, (i) => [0x61 + i, 0x00]) },
];

/** A string of `length` bytes of `form`: its start, then fill, with pieces packed about every edge of a part and at the end. */
function string(form: Form, length: number, rand: (n: number) => number): Uint8Array {
  const out = new Uint8Array(length + 8);
  out.set(form.start);
  let at = form.start.length;
  while (at < length) {
    const into = (at - form.from) % MiB;
    const source = into > MiB - 24 || into < 24 || at > length - 24 ? form.pieces : form.fill;
    for (const c of source[rand(source.length)]) out[at++] = c;
  }
  return out.subarray(0, length);
}

/** `b` with every `(`, `)`, `\` and `}` made an `A`, so that it can be written as `{{text}}` in a literal string. */
const writable = (b: Uint8Array): Uint8Array => b.map((c) => (c === 0x28 || c === 0x29 || c === 0x5c || c === 0x7d ? 0x41 : c));

/** `textOfSteps` run to the end under the default budget. */
const stepped = (b: Uint8Array): { value: string; steps: number } => run(textOfSteps(b, new Work(DEFAULT_LIMITS, undefined)));

describe('a document information string turned into text in steps', () => {
  it('gives the text textOf gives at once, with characters and marks cut at the edges of the parts', () => {
    const rand = random(37);
    // Lengths either side of one part's edge and of two, odd and even, counted from the first byte and after a mark.
    const lengths = [MiB - 1, MiB, MiB + 1, MiB + 2, MiB + 3, MiB + 4, 2 * MiB - 1, 2 * MiB, 2 * MiB + 1, 2 * MiB + 2, 2 * MiB + 3, 2 * MiB + 5];
    for (const form of FORMS) {
      // Each length a start of one string, so that it ends among the pieces about an edge.
      const whole = string(form, 2 * MiB + 32, rand);
      for (const length of lengths) {
        const bytes = whole.subarray(0, length);
        expect(stepped(bytes).value === textOf(bytes), `${form.name}, ${length} bytes`).toBe(true);
      }
    }
  });

  it('keeps a surrogate pair cut at the edge of a part, and an odd last byte dropped, as textOf does', () => {
    for (const extra of [0, 1]) {
      const bytes = new Uint8Array(2 + 3 * MiB + extra).fill(0x41);
      bytes.set(UTF16_MARK);
      // A pair across each edge (a part's bytes start after the mark), and a high surrogate alone at the end.
      for (const edge of [2 + MiB, 2 + 2 * MiB]) bytes.set([0xd8, 0x3d, 0xde, 0x00], edge - 2);
      bytes.set([0xd8, 0x00], 2 + 3 * MiB - 2);
      const { value } = stepped(bytes);
      expect(value === textOf(bytes)).toBe(true);
      expect(value.length).toBe((3 * MiB) / 2);
      expect(value.slice(MiB / 2 - 1, MiB / 2 + 1)).toBe('😀');
      expect(value.at(-1)).toBe('\ud800');
    }
  });

  it('maps a part of Latin-1 bytes and a part with bytes that differ from Latin-1 each as PDFDocEncoding', () => {
    const bytes = new Uint8Array(2 * MiB + 1).fill(0xe9);
    bytes.set([0x80, 0x9f], MiB + 7);
    const { value } = stepped(bytes);
    expect(value === textOf(bytes)).toBe(true);
    expect(value.slice(MiB + 6, MiB + 10)).toBe('é•\u009fé');
  });

  it('gives the text textOf gives for empty and short strings, at once', () => {
    const short = [[], [0x00], [0x41], [0xfe], [0xef], [0x80], [0xfe, 0xff], [0xff, 0xfe], [0xef, 0xbb], UTF8_MARK, [...UTF16_MARK, 0x00], [...UTF8_MARK, ...UTF8_MARK], [...UTF16_MARK, ...UTF16_MARK], [...UTF8_MARK, 0xff]];
    for (const s of short) {
      const bytes = new Uint8Array(s);
      const r = stepped(bytes);
      expect(r.value, `${s.join(' ')}`).toBe(textOf(bytes));
      expect(r.steps).toBe(0);
    }
  });

  it('gives a step after each 1 MiB of a longer string, and none for one of 1 MiB or less', () => {
    const filled = (start: number[], n: number, c: number): Uint8Array => {
      const b = new Uint8Array(n).fill(c);
      b.set(start);
      return b;
    };
    expect(stepped(filled([], MiB, 0x80)).steps).toBe(0);
    expect(stepped(filled([], 2 * MiB + 1, 0x80)).steps).toBe(2);
    expect(stepped(filled([], 2 * MiB + 1, 0x61)).steps).toBe(2);
    expect(stepped(filled(UTF8_MARK, 3 + MiB, 0xff)).steps).toBe(0);
    expect(stepped(filled(UTF8_MARK, 3 + 2 * MiB + 1, 0xff)).steps).toBe(2);
    expect(stepped(filled(UTF16_MARK, 2 + MiB + 1, 0x41)).steps).toBe(0);
    expect(stepped(filled(UTF16_MARK, 2 + 2 * MiB + 2, 0x41)).steps).toBe(2);
  });

  it('sees the time limit and an abort between two parts, in each form', () => {
    const late = (): Work => new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined);
    const aborted = (): Work => new Work(DEFAULT_LIMITS, AbortSignal.abort());
    for (const start of [[], UTF8_MARK, UTF16_MARK]) {
      const bytes = new Uint8Array(start.length + 2 * MiB).fill(0x80);
      bytes.set(start);
      expect(() => run(textOfSteps(bytes, late()))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
      expect(() => run(textOfSteps(bytes, aborted()))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
      // A string of one part has nothing to check.
      const one = bytes.subarray(0, start.length + MiB);
      expect(run(textOfSteps(one, late())).value === textOf(one)).toBe(true);
    }
  });

  it('the document information is read with these steps, and gives that text', async () => {
    // A title of a UTF-8 mark and random bytes, over 2 MiB, written as a literal string without (, ), \ or }.
    const raw = writable(string(FORMS[1], 3 + 2 * MiB + 5, random(41)));
    const title = Buffer.from(raw).toString('latin1');
    const make = (info: boolean): Uint8Array => doc({ objects: [{ num: 5, body: `<< /Title {{${title}}} >>` }], trailer: info ? '/Info 5 0 R' : '' });
    // (With the clock held still, so that the rest of the reading gives the same steps for both.)
    const steps = (bytes: Uint8Array): number => {
      const spy = vi.spyOn(performance, 'now').mockImplementation(() => 1_000);
      try {
        const snapshot = readArguments(bytes, {});
        return run(analyse(snapshot, new Work(snapshot.limits, undefined))).steps;
      } finally {
        spy.mockRestore();
      }
    };
    // The string is looked through for a backslash 64 KB at a time, a step each; then turned into text, 2 steps.
    const decoded = Math.ceil(raw.length / (64 * 1024));
    expect(steps(make(true))).toBeGreaterThanOrEqual(steps(make(false)) + decoded + 2);
    expect((await open(make(true))).readMetadata().info.Title === textOf(raw)).toBe(true);
  });

  it('an RC4-encrypted title of UTF-16BE over 2 MiB gives the text textOf gives', async () => {
    const raw = writable(string(FORMS[3], 2 + 2 * MiB + 3, random(43)));
    const bytes = doc({ objects: [{ num: 5, body: `<< /Title {{${Buffer.from(raw).toString('latin1')}}} >>` }], trailer: '/Info 5 0 R', encrypt: { user: '', owner: 'owner', method: 'rc4-128' } });
    expect((await open(bytes)).readMetadata().info.Title === textOf(raw)).toBe(true);
  });
});
