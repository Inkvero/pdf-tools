// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An XMP packet turned into text in steps: 1 MiB of bytes at a time, with a checkpoint and a step between two parts.
// The text is the one decoding the whole packet at once gives, for UTF-8, UTF-16LE and UTF-16BE, with characters,
// broken sequences, surrogates and byte order marks at the edges of the parts (generated, from fixed seeds); a packet
// of 1 MiB or less is decoded at once, as before; the time limit is seen between two parts. The files are made in code.

import { xmpText } from '../src/document.ts';
import { open } from '../src/index.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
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

/** How 0.4.1 turned a packet into text, at once. */
function atOnce(bytes: Uint8Array): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const le = Buffer.allocUnsafe((bytes.length - 2) & ~1);
    le.set(bytes.subarray(2, 2 + le.length));
    return le.swap16().toString('utf16le');
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes);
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

/** Pieces a packet is made of, in each form: characters of every length, broken ones, and stray marks. */
const UTF8_PIECES = [[0x41], [0xc3, 0xa9], [0xe2, 0x82, 0xac], [0xf0, 0x9f, 0x98, 0x80], [0xc3], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0x80], [0xff], [0xed, 0xa0, 0x80], [0xef, 0xbb, 0xbf], [0xc0, 0xaf]];
const UTF16_PIECES = [[0x41, 0x00], [0xe9, 0x00], [0x3d, 0xd8, 0x00, 0xde], [0x3d, 0xd8], [0x00, 0xde], [0xff, 0xfe], [0xfe, 0xff], [0x00]];

/**
 * A packet of about `length` bytes after `mark`: plain letters, with pieces of `pieces` packed around every edge of a
 * part (each MiB from the start of the text, so the mark counted) and at the end, so that some piece is cut there.
 */
function packet(mark: number[], pieces: number[][], length: number, rand: (n: number) => number, swap = false): Uint8Array {
  const out = new Uint8Array(length + 8);
  out.set(mark);
  let at = mark.length;
  const near = (): boolean => {
    const into = (at - mark.length) % MiB;
    return into > MiB - 24 || into < 24 || at > length - 24;
  };
  const put = (b: number): void => {
    out[at] = b;
    at += 1;
  };
  while (at < length) {
    if (near()) {
      const piece = pieces[rand(pieces.length)];
      // UTF-16BE: each code unit's two bytes swapped.
      if (swap) {
        for (let i = 0; i + 1 < piece.length; i += 2) {
          put(piece[i + 1]);
          put(piece[i]);
        }
      } else {
        for (const b of piece) put(b);
      }
      if (swap && piece.length % 2 === 1) put(piece[piece.length - 1]);
    } else {
      put(0x61 + rand(26));
      if (pieces === UTF16_PIECES) put(0x00);
    }
  }
  return out.subarray(0, length);
}

describe('an XMP packet turned into text in steps', () => {
  it('gives the text decoding at once gives, with characters cut at the edges of the parts', () => {
    const rand = random(29);
    const forms: { name: string; mark: number[]; pieces: number[][]; swap?: true }[] = [
      { name: 'UTF-8 without a mark', mark: [], pieces: UTF8_PIECES },
      { name: 'UTF-8 after its mark', mark: [0xef, 0xbb, 0xbf], pieces: UTF8_PIECES },
      { name: 'UTF-16LE', mark: [0xff, 0xfe], pieces: UTF16_PIECES },
      { name: 'UTF-16BE', mark: [0xfe, 0xff], pieces: UTF16_PIECES, swap: true },
    ];
    for (const form of forms) {
      // Lengths about one part's edge and past two, odd and even.
      for (const n of [MiB - 1, MiB, MiB + 1, MiB + 3, 2 * MiB + 5, 2 * MiB + 2]) {
        const length = n + form.mark.length;
        const bytes = packet(form.mark, form.pieces, length, rand, form.swap);
        const { value } = run(xmpText(bytes, new Work(DEFAULT_LIMITS, undefined)));
        expect(value === atOnce(bytes), `${form.name}, ${length} bytes`).toBe(true);
      }
    }
  });

  it('gives a step after each 1 MiB of a longer packet, and none for one of 1 MiB or less', () => {
    const work = new Work(DEFAULT_LIMITS, undefined);
    const ascii = (n: number): Uint8Array => new Uint8Array(n).fill(0x61);
    expect(run(xmpText(ascii(MiB), work)).steps).toBe(0);
    expect(run(xmpText(ascii(3 * MiB + 1), work)).steps).toBe(3);
    const le = new Uint8Array(2 + 3 * MiB).fill(0x41);
    le.set([0xff, 0xfe]);
    expect(run(xmpText(le, work)).steps).toBe(2);
    const be = new Uint8Array(2 + 3 * MiB + 1).fill(0x41);
    be.set([0xfe, 0xff]);
    expect(run(xmpText(be, work)).steps).toBe(2);
  });

  it('sees the time limit between two parts', () => {
    const late = (): Work => new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined);
    const bytes = new Uint8Array(2 * MiB).fill(0x61);
    expect(() => run(xmpText(bytes, late()))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    const be = new Uint8Array(2 + 2 * MiB).fill(0x41);
    be.set([0xfe, 0xff]);
    expect(() => run(xmpText(be, late()))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    // A packet of one part has nothing to check.
    expect(run(xmpText(new Uint8Array(MiB).fill(0x61), late())).value).toHaveLength(MiB);
  });

  it('readMetadata gives that text for a packet of 2.5 MiB of bytes that are not UTF-8', async () => {
    const rand = random(31);
    const data = new Uint8Array(2.5 * MiB).map(() => rand(256));
    data[0] = 0x3c;
    const bytes = doc({ catalog: '/Metadata 5 0 R', objects: [{ num: 5, dict: '/Type /Metadata /Subtype /XML', stream: data }] });
    expect((await open(bytes)).readMetadata().xmp).toBe(atOnce(data));
  });
});
