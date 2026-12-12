// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Every loop of the claim reader that runs over the text gives the event loop a turn, and checks the time limit
// and the abort, each stretch of work: for each loop, a packet in which that loop runs over a long stretch, and
// the fewest turns the reading gives (a loop that gives no turn takes a stretch's worth fewer for every stretch
// of text it passes). The checks and the turns go together: the check is called before every turn.

import { pdfaClaim } from '../src/pdfa.ts';
import { SHAPES } from './support/claim-turns.ts';
import { PDFAID } from './support/claim-packets.ts';

describe('the claim reader gives a turn in every loop over the text', () => {
  for (const shape of SHAPES) {
    it(`gives at least ${shape.turns} turns for ${shape.name}, and checks before each`, () => {
      let checks = 0;
      let turns = 0;
      const steps = pdfaClaim(shape.text, () => {
        checks += 1;
      });
      while (!steps.next().done) turns += 1;
      expect(turns).toBeGreaterThanOrEqual(shape.turns);
      expect(checks).toBe(turns);
    });
  }
});

describe('the prefix trie gives a turn while it compares long names', () => {
  // Two packets whose bound names have the same lengths: in the first the names end alike, so adding the second to
  // the trie compares them along their whole length; in the second they differ at once. The first must give a turn
  // for each stretch of that comparison beyond what the second gives, and check before each.
  const L = 1 << 20;
  const bind = (p: string): string => `xmlns:${p}="${PDFAID}"`;
  const read = (text: string): { turns: number; checks: number } => {
    let checks = 0;
    let turns = 0;
    const steps = pdfaClaim(text, () => {
      checks += 1;
    });
    while (!steps.next().done) turns += 1;
    return { turns, checks };
  };

  it(`gives at least ${Math.floor((L / 1024) * 0.9)} more turns when two names share an ending of ${L} characters, and checks before each`, () => {
    const alike = read(`${bind(`a${'b'.repeat(L)}`)} ${bind(`c${'b'.repeat(L)}`)}`);
    const apart = read(`${bind(`a${'b'.repeat(L)}`)} ${bind(`c${'d'.repeat(L)}`)}`);
    expect(alike.turns - apart.turns).toBeGreaterThanOrEqual(Math.floor((L / 1024) * 0.9));
    expect(alike.checks).toBe(alike.turns);
  });
});
