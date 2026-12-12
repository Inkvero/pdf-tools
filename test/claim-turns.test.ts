// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Every loop of the claim reader that runs over the text gives the event loop a turn, and checks the time limit
// and the abort, each stretch of work: for each loop, a packet in which that loop runs over a long stretch, and
// the fewest turns the reading gives (a loop that gives no turn takes a stretch's worth fewer for every stretch
// of text it passes). The checks and the turns go together: the check is called before every turn.

import { pdfaClaim } from '../src/pdfa.ts';
import { SHAPES } from './support/claim-turns.ts';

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
