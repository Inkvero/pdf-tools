// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Inputs that share a long /Lang: a merger holds one string for the value, so taking an input out, which looks at the
// /Lang of every input left, compares one string with itself. If each input held its own copy, every comparison
// would run over all 19.7 MB of it, about 40 ms for twelve inputs on an Apple-silicon machine (strings have no
// identity a test can compare, so only the time shows it). The inputs are made in code (test/support).

import { Merger } from '../src/merger.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { pdfaInvoice } from './support/pdfa.ts';

const LANG = 'en-GB '.repeat(Math.floor(19_700_000 / 6));

describe('a long /Lang that the inputs share', () => {
  it('takes an input out at once', async () => {
    const before = sample();
    const m = new Merger({ pdfa: 'keep' });
    const ids: number[] = [];
    for (let i = 0; i < 12; i += 1) ids.push((await m.add(pdfaInvoice({ title: `Invoice ${i + 1}`, catalog: `/Lang (${LANG})` }))).id);
    const start = performance.now();
    m.remove(ids[0]);
    const took = performance.now() - start;
    const factor = slowdown([...before, ...sample()]);
    expect(took).toBeLessThan(allowance(10, factor, 20));
  });
});
