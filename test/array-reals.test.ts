// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The members of an array that are numbers written as reals (`2.0`, `.5`) are noted on the array the reading gives, read
// at once or in steps, at any depth: a dictionary's values inside an array, and the members of a nested array, are
// noted on their own value and never on the array around them.

import { Lexer } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { PdfDict, realsOf, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { latin1 } from './support/build.ts';

const work = (): Work => new Work({ ...DEFAULT_LIMITS, timeoutMs: 1e9, maxDepth: 1_000 }, undefined);

/** Every array in `v` with its notes, depth first: [path, reals]. */
function notes(v: PdfValue, path = '$', out: [string, readonly number[] | undefined][] = []): [string, readonly number[] | undefined][] {
  if (Array.isArray(v)) {
    out.push([path, realsOf(v)]);
    v.forEach((m, i) => notes(m, `${path}[${i}]`, out));
  } else if (v instanceof PdfDict) {
    for (const [k, m] of v.entries) notes(m, `${path}/${k}`, out);
  }
  return out;
}

function readBoth(source: string): { once: unknown; steps: unknown } {
  const once = new Lexer(latin1(source), work()).valueAt(0).value;
  const g = new Lexer(latin1(source), work()).valueAtSteps(0);
  let r = g.next();
  while (!r.done) r = g.next();
  return { once: notes(once as PdfValue), steps: notes(r.value.value as PdfValue) };
}

test('reals in arrays are noted on their own array, read at once and in steps', () => {
  const cases: [string, [string, number[] | undefined][]][] = [
    ['[1 2.0 3 .5]', [['$', [1, 3]]]],
    ['[[1.5] 2]', [['$', undefined], ['$[0]', [0]]]],
    ['[<< /A 2.5 >> 1.0]', [['$', [1]]]],
    ['[1 0 R 4.0]', [['$', [1]]]],
    ['[/N (s) 7]', [['$', undefined]]],
  ];
  for (const [source, expected] of cases) {
    const r = readBoth(source);
    expect(r.once, source).toEqual(expected);
    expect(r.steps, source).toEqual(expected);
  }
});

test('past depth 64, where the reading in steps reads at once, the notes are the same', () => {
  const inner = '[1 2.0 << /A [3.5] >> 4]';
  const source = `${'['.repeat(80)}${inner} 5.5${']'.repeat(80)}`;
  const r = readBoth(source);
  expect(r.steps).toEqual(r.once);
  const all = r.once as [string, number[] | undefined][];
  const at = (levels: number): (number[] | undefined)[] => all.filter(([p]) => !p.includes('/') && p.split('[').length === levels + 1).map(([, n]) => n);
  // The inner array, under the 80 around it: 2.0 is its member 1; the array under /A in its dictionary has its own note.
  expect(at(80)).toEqual([[1]]);
  expect(all.filter(([p]) => p.endsWith('/A')).map(([, n]) => n)).toEqual([[0]]);
  // The array around it holds the inner array (member 0) and 5.5 (member 1); the arrays above hold one array each.
  expect(at(79)).toEqual([[1]]);
  expect(at(78)).toEqual([undefined]);
});
