// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Generated packets: the claim `inspect()` reads equals what the two slow readings of the rule give, and the
// generator reaches the shapes that matter (a claim of each part, no claim, a bad value), and each deliberately
// wrong reading differs from the rule on some packet (so that a change of that kind in the library would be
// seen by this comparison). A longer run, over a million packets and two builds, is the script in the
// differential runner kept outside the repository; this file is its short form.

import { inspect } from '../src/index.ts';
import { claimFile, generate, random } from './support/claim-packets.ts';
import { claimReference, claimRegex, type Claim, type Plant } from './support/claim-reference.ts';

const PLANTS: Plant[] = ['anchored', 'element-first', 'last-prefix', 'bad-part-skips', 'unescaped-dot', 'dash-truncated', 'ascii-space', 'no-trim', 'second-match', 'no-conformance', 'seven-bits', 'u180e-space', 'fullwidth'];
const COUNT = 3000;

describe('generated packets', () => {
  const packets: string[] = [];
  const r = random(20_261_212);
  for (let i = 0; i < COUNT; i += 1) packets.push(generate(r));

  it('give the same claim from inspect() as from the two slow readings', async () => {
    const seen = new Map<string, number>();
    let different = 0;
    for (const text of packets) {
      const got = (await inspect(claimFile(text))).pdfa;
      const expected = claimRegex(text);
      if (JSON.stringify(got) !== JSON.stringify(expected) || JSON.stringify(claimReference(text)) !== JSON.stringify(expected)) different += 1;
      const key = expected === null ? 'none' : `part ${expected.part}${expected.conformance ? ' with conformance' : ''}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    expect(different).toBe(0);
    // The generator reaches claims of every part, claims with a conformance, and no claim.
    for (const key of ['none', 'part 1', 'part 2', 'part 3', 'part 4', 'part 1 with conformance']) expect(seen.get(key) ?? 0, key).toBeGreaterThan(20);
  });

  for (const plant of PLANTS) {
    it(`sees a planted change: ${plant}`, () => {
      let differences = 0;
      for (const text of packets) {
        const a: Claim = claimReference(text);
        const b: Claim = claimReference(text, plant);
        if (JSON.stringify(a) !== JSON.stringify(b)) differences += 1;
      }
      expect(differences).toBeGreaterThan(0);
    });
  }
});
