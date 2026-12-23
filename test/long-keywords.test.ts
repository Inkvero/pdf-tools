// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A keyword of any length: its extent is found with the time limit and an abort checked every 1 MiB, as for a long
// name or number, and it reads as before (a keyword longer than 128 bytes is odd, its first 129 bytes kept). The
// values are made in code.

import { inspect } from '../src/index.ts';
import { Lexer } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { PdfKeyword, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { doc, latin1 } from './support/build.ts';

/** One reading of the value written as `source` (Latin-1), with the default limits unless others are given. */
function read(source: string, limits: Partial<typeof DEFAULT_LIMITS> = {}, signal?: AbortSignal) {
  return new Lexer(latin1(source), new Work({ ...DEFAULT_LIMITS, ...limits }, signal)).valueAt(0);
}

const wordOf = (v: PdfValue): string => {
  if (!(v instanceof PdfKeyword)) throw new Error('not a keyword');
  return v.word;
};

describe('a long keyword', () => {
  it('honours the time limit and an abort while its extent is found', () => {
    const word = 'k'.repeat(3 << 20);
    expect(() => read(word, { timeoutMs: 0 })).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => read(`[${word}]`, {}, AbortSignal.abort())).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    // A keyword of less than 1 MiB has nothing to check.
    expect(wordOf(read('k'.repeat(1 << 19), { timeoutMs: 0 }).value)).toHaveLength(129);
  });

  it('reads as before: odd past 128 bytes, its first 129 bytes kept, ending where any keyword ends', () => {
    for (const n of [128, 129, (1 << 20) - 1, 1 << 20, (1 << 20) + 1, (3 << 20) + 7]) {
      const r = read(`${'k'.repeat(n)} 1`);
      expect(wordOf(r.value)).toBe('k'.repeat(Math.min(n, 129)));
      expect(r.odd, `${n} bytes`).toBe(n > 128);
      expect(r.irregular).toBe(true);
      expect(r.end).toBe(n + 1);
    }
    // A vertical tab inside it is read differently by qpdf (as before).
    expect(read(`${'k'.repeat(2 << 20)}\x0b${'k'.repeat(10)}`).alternate).toBeDefined();
  });

  it('in a file: the same report as for a short odd keyword, the object counted as unresolved', async () => {
    const report = async (n: number) => {
      const r = await inspect(doc({ catalog: `/Extra [${'k'.repeat(n)}]` }));
      return { repaired: r.structure.repaired, unresolved: r.active.unresolved };
    };
    expect(await report((2 << 20) + 3)).toEqual(await report(200));
  });
});
