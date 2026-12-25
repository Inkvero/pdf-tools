// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Every loop of the claim reading that runs over the packet checks the time limit and the abort as it goes, and
// gives the event loop a turn after each check (and checks once more when it ends): for each loop, a well-formed packet in which that loop passes a long
// stretch, and the fewest checks the reading makes for it (support/claim-turns.ts derives each). The packets state a
// claim, so the reading goes through to its end.

import { pdfaClaim } from '../src/pdfa.ts';
import { SHAPES } from './support/claim-turns.ts';

describe('the claim reading checks the time limit in every loop over the packet', () => {
  for (const shape of SHAPES) {
    it(`checks at least ${shape.checks} times for ${shape.name}, with a turn after each check and one check at the end`, () => {
      let checks = 0;
      let turns = 0;
      const steps = pdfaClaim(new Uint8Array(Buffer.from(shape.text, 'utf8')), () => {
        checks += 1;
      });
      let step = steps.next();
      while (!step.done) {
        turns += 1;
        step = steps.next();
      }
      expect(step.value).toEqual({ part: 2, conformance: null });
      expect(checks).toBeGreaterThanOrEqual(shape.checks);
      // One check before every turn, and one more when the reading ends.
      expect(checks).toBe(turns + 1);
    });
  }
});
