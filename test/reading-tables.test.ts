// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What the reader keeps of a file while it reads it, which must not change any result: the definitions of an object
// number (one, or several), the counts of a second reading of an object (only what it adds beyond the first), the
// shared table of dictionary keys (capped), the arrays and dictionaries the lexer builds (exactly the items read, in
// a list of their own, whether read at once or in steps), and the memory a read structure holds.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { readStructure } from '../src/document.ts';
import { inspect } from '../src/index.ts';
import { Lexer } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import type { Reader } from '../src/reader.ts';
import { PdfDict, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { appendUpdate, doc, latin1 } from './support/build.ts';
import { expectActive } from './support/kinds.ts';
import { chainPdf } from './support/many-objects.ts';

const work = (): Work => new Work({ ...DEFAULT_LIMITS }, undefined);

/** The structure of `bytes` read, with its object streams. */
async function read(bytes: Uint8Array): Promise<Reader> {
  const w = work();
  const { reader } = await drive(readStructure(bytes, w), w);
  await drive(reader.readObjectStreams(), w);
  return reader;
}

describe('the definitions of an object number', () => {
  it('one definition: a list of it alone, the one in force', async () => {
    const reader = await read(doc({ objects: [{ num: 9, body: '<< /A 1 >>' }] }));
    const defs = reader.definitionsOf(9);
    expect(defs).toHaveLength(1);
    expect(reader.inForce(9)).toBe(defs[0]);
    expect((defs[0].value as PdfDict).get('A')).toBe(1);
    expect(await drive(reader.shadowedCount(), work())).toBe(0);
  });

  it('several definitions: every one, in file order; the latest in force', async () => {
    let bytes = doc({ objects: [{ num: 9, body: '<< /A 1 >>' }] });
    bytes = appendUpdate(bytes, { objects: [{ num: 9, body: '<< /A 2 >>' }] });
    bytes = appendUpdate(bytes, { objects: [{ num: 9, body: '<< /A 3 >>' }] });
    const reader = await read(bytes);
    const defs = reader.definitionsOf(9);
    expect(defs.map((d) => (d.value as PdfDict).get('A'))).toEqual([1, 2, 3]);
    expect(reader.inForce(9)).toBe(defs[2]);
    expect(await drive(reader.shadowedCount(), work())).toBe(2);
  });

  it('an object in an object stream and again outside it', async () => {
    let bytes = doc({ objectStreams: [{ num: 20, members: [{ num: 9, body: '<< /A 1 >>' }] }] });
    bytes = appendUpdate(bytes, { objects: [{ num: 9, body: '<< /A 2 >>' }] });
    const reader = await read(bytes);
    const defs = reader.definitionsOf(9);
    expect(defs).toHaveLength(2);
    expect(defs.filter((d) => d.container !== undefined)).toHaveLength(1);
    expect((reader.inForce(9)!.value as PdfDict).get('A')).toBe(2);
  });

  it('a number defined nowhere: an empty list', async () => {
    const reader = await read(doc());
    expect(reader.definitionsOf(77)).toEqual([]);
    expect(reader.inForce(77)).toBeUndefined();
  });
});

describe('a second reading of an object counts only what it adds', () => {
  // A stream whose /Length is a reference is read again once every definition is known: each such reading is a
  // second reading of the object, and the action in its dictionary is counted once, not once per reading.
  const action = (length: string, extra = ''): Uint8Array =>
    doc({
      catalog: '/OpenAction 9 0 R',
      objects: [
        { num: 9, dict: `/S /JavaScript /JS (app.alert(1)) ${extra}`, stream: 'abcdefgh', length },
        { num: 10, body: '8' },
      ],
    });

  it('with a direct /Length: one reading, counted once', async () => {
    expectActive(await inspect(action('8')), { javascript: 1, openAction: 1 });
  });

  it('with a /Length by reference: read again, still counted once', async () => {
    expectActive(await inspect(action('10 0 R')), { javascript: 1, openAction: 1 });
  });

  it('second readings of many objects, each counted once', async () => {
    const objects = [];
    const kids = [];
    for (let i = 0; i < 40; i += 1) {
      objects.push({ num: 20 + 2 * i, dict: '/S /JavaScript /JS (x)', stream: 'abcd', length: `${21 + 2 * i} 0 R` }, { num: 21 + 2 * i, body: '4' });
      kids.push(`${20 + 2 * i} 0 R`);
    }
    const result = await inspect(doc({ catalog: `/OpenAction << /S /JavaScript /JS (y) /Next [${kids.join(' ')}] >>`, objects }));
    expect(result.active.javascript).toBe(41);
  });
});

describe('the shared table of dictionary keys', () => {
  const table = (w: Work): Map<string, string> => (w as unknown as { keyNames: Map<string, string> }).keyNames;

  it('gives every key back as it is', () => {
    const w = work();
    for (const k of ['Type', 'Pages', 'Type', '', 'A#20B', 'x'.repeat(32), 'x'.repeat(33)]) expect(w.keyName(k)).toBe(k);
  });

  it('holds at most 4,096 names, each of at most 32 characters', () => {
    const w = work();
    for (let i = 0; i < 5000; i += 1) w.keyName(`K${i}`);
    expect(table(w).size).toBe(4096);
    expect(w.keyName('K4999')).toBe('K4999');
    expect(table(w).has('K4999')).toBe(false);
    const w2 = work();
    w2.keyName('y'.repeat(32));
    w2.keyName('y'.repeat(33));
    expect([...table(w2).keys()]).toEqual(['y'.repeat(32)]);
  });

  it('is not kept from one call to the next', () => {
    expect(table(work()).size).toBe(0);
  });

  it('a file with more distinct keys than the table holds reads the same as one with few', async () => {
    const keys = Array.from({ length: 5000 }, (_, i) => `/K${i} ${i}`).join(' ');
    const result = await inspect(doc({ objects: [{ num: 9, body: `<< ${keys} >>` }] }));
    expect(result.pages).toBe(1);
  });
});

describe('the arrays and dictionaries the lexer builds', () => {
  const text = '[1 [2 3] [4 5 6] << /A [7] /B << /C 8 /D [9 10] >> >> [] (s) /N 11 0 R]';
  const readAt = (lexer: Lexer, offset: number, steps: boolean): PdfValue => {
    if (!steps) return lexer.valueAt(offset).value;
    const g = lexer.valueAtSteps(offset);
    for (;;) {
      const s = g.next();
      if (s.done) return s.value.value;
    }
  };
  const at = (source: string, steps: boolean): PdfValue => readAt(new Lexer(latin1(source), work()), 0, steps);
  const plain = (v: PdfValue): unknown =>
    Array.isArray(v) ? v.map(plain) : v instanceof PdfDict ? Object.fromEntries(v.entries.map(([k, x]) => [k, plain(x)])) : v !== null && typeof v === 'object' ? String(v.constructor.name) : v;

  for (const steps of [false, true]) {
    describe(steps ? 'read in steps' : 'read at once', () => {
      it('holds exactly the items read', () => {
        const v = at(text, steps) as PdfValue[];
        expect(v).toHaveLength(8);
        expect(plain(v)).toEqual([1, [2, 3], [4, 5, 6], { A: [7], B: { C: 8, D: [9, 10] } }, [], 'PdfString', 'PdfName', 'PdfRef']);
        expect((v[3] as PdfDict).entries).toHaveLength(2);
        expect(((v[3] as PdfDict).get('B') as PdfDict).entries).toHaveLength(2);
      });

      it('gives every array its own list: two at one level are not the same', () => {
        const v = at(text, steps) as PdfValue[];
        expect(v[1]).not.toBe(v[2]);
        (v[1] as PdfValue[]).push(99);
        expect(v[2]).toEqual([4, 5, 6]);
      });

      it('a shorter value after a longer one has no item of the longer one', () => {
        const source = '[1 2 3 4 5 6 7 8] << /A 1 /B 2 /C 3 >> [9] << /D 4 >>';
        const lexer = new Lexer(latin1(source), work());
        const first = readAt(lexer, 0, steps);
        readAt(lexer, source.indexOf('<<'), steps);
        expect(plain(readAt(lexer, source.indexOf('[9]'), steps))).toEqual([9]);
        expect(plain(readAt(lexer, source.indexOf('<< /D'), steps))).toEqual({ D: 4 });
        expect(first).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      });

      it('the same value at once and in steps', () => {
        expect(plain(at(text, steps))).toEqual(plain(at(text, !steps)));
      });
    });
  }

  it('one lexer reading many objects in steps, one after another: each its own items', () => {
    const source = '[1 2 3 4] [5] << /A [6 7] /B 8 >> << /C 9 >> [[10 11 12] [13]]';
    const lexer = new Lexer(latin1(source), work());
    const reads = ['[1', '[5', '<< /A', '<< /C', '[[10'].map((start) => readAt(lexer, source.indexOf(start), true));
    expect(reads.map(plain)).toEqual([[1, 2, 3, 4], [5], { A: [6, 7], B: 8 }, { C: 9 }, [[10, 11, 12], [13]]]);
  });

  it('keeps a reused list only while it is short: a large value read in steps leaves no large list behind', () => {
    type Lists = { lists: (unknown[] | undefined)[]; entryLists: (unknown[] | undefined)[] };
    const big = `<< /A [${Array.from({ length: 5000 }, (_, i) => i).join(' ')}] ${Array.from({ length: 5000 }, (_, i) => `/K${i} ${i}`).join(' ')} >>`;
    const small = '<< /A [1 2 3] /B 4 >>';
    const lexer = new Lexer(latin1(`${small} ${big} ${small}`), work());
    const held = (): number[] => [...(lexer as unknown as Lists).lists, ...(lexer as unknown as Lists).entryLists].map((l) => l?.length ?? 0);
    expect(plain(readAt(lexer, 0, true))).toEqual({ A: [1, 2, 3], B: 4 });
    expect(Math.max(...held())).toBeGreaterThan(0);
    const value = readAt(lexer, small.length + 1, true) as PdfDict;
    expect(value.entries).toHaveLength(5001);
    expect((value.get('A') as PdfValue[]).length).toBe(5000);
    expect(Math.max(...held())).toBeLessThanOrEqual(4096);
    expect(plain(readAt(lexer, small.length + big.length + 2, true))).toEqual({ A: [1, 2, 3], B: 4 });
  });

  it('after a read stopped by a limit, the next read is whole', () => {
    const w = new Work({ ...DEFAULT_LIMITS, maxObjectValues: 5 }, undefined);
    const lexer = new Lexer(latin1('[1 2 3 4 5 6 7 8] [9 10]'), w);
    expect(() => lexer.valueAt(0)).toThrow(/maxObjectValues/);
    expect(lexer.valueAt(18).value).toEqual([9, 10]);
  });
});

describe('what a read structure holds', () => {
  it('a chain of 20,000 page tree nodes, read with its object streams, holds under 24 MB (about 30 MB in 0.5.0)', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const bytes = chainPdf(20_000);
    gc();
    const before = process.memoryUsage().heapUsed;
    const reader = await read(bytes);
    gc();
    const held = process.memoryUsage().heapUsed - before;
    expect(reader.defs.length).toBe(20_002);
    expect(held).toBeLessThan(24 * 1024 * 1024);
  });
});
