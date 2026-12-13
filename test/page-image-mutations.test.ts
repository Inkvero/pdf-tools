// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// 10,000 structural mutations of the accepted page form (operators, operands, nesting, clip, matrix, an extra
// `Do`, references, page and image keys, boxes, a /Contents array of 0 to 1,000 parts, large strings by
// reference), each judged twice without the library's own check: by a checker of the model the file was built
// from, and by an independent reader of its bytes. Every call must end as `ok: true` inside the form, a refusal
// or a `PdfToolsError`; an `ok: true` outside the form, or a reason or detail other than the independent
// reader's, fails. PAGE_IMAGE_SEED chooses another seed, PAGE_IMAGE_MUTANTS another count.

import { writeSync } from 'node:fs';
import { againstModel, againstReference, outcomeOf, referenceOf } from './support/page-image-check.ts';
import { mutants } from './support/page-image-mutations.mjs';

const SEED = Number(process.env.PAGE_IMAGE_SEED ?? 1);
const COUNT = Number(process.env.PAGE_IMAGE_MUTANTS ?? 10_000);
const CHUNK = 500;

/** The codes a call on a mutant may reject with: bad arguments, a file damaged beyond reading, a limit. */
const ERRORS = new Set(['INVALID_ARGUMENT', 'DAMAGED', 'LIMIT_EXCEEDED']);

const totals = { accepted: 0, refused: 0, errors: 0, refusedInForm: 0, unsure: 0 };

describe(`readPageImage on ${COUNT} mutations of the accepted form (seed ${SEED})`, () => {
  for (let start = 0; start < COUNT; start += CHUNK) {
    const count = Math.min(CHUNK, COUNT - start);
    it(`mutants ${start} to ${start + count - 1}`, async () => {
      const wrong: string[] = [];
      for (const m of mutants({ seed: SEED, count, start })) {
        const bytes = m.bytes;
        const outcome = await outcomeOf(bytes, m.options);
        const verdict = m.verdict;
        const answer = referenceOf(bytes, m.options);
        let why = againstModel(outcome, verdict);
        if (!why && answer) why = againstReference(outcome, answer, bytes);
        if (!why && 'error' in outcome && !ERRORS.has(outcome.error.code)) why = `an error outside the expected ones: ${outcome.error.code}`;
        if (!why && 'error' in outcome && outcome.error.code === 'INVALID_ARGUMENT' && answer) why = 'INVALID_ARGUMENT for valid arguments';
        if (why) wrong.push(`${m.id} (${m.desc}): ${why}`);
        if ('error' in outcome) totals.errors += 1;
        else if (outcome.result.ok) totals.accepted += 1;
        else {
          totals.refused += 1;
          if (verdict.inForm === true) totals.refusedInForm += 1;
        }
        if (answer && !answer.ok && answer.reason === 'ORACLE_UNSURE') totals.unsure += 1;
      }
      expect(wrong).toEqual([]);
    });
  }

  afterAll(() => {
    // One line past the test runner's capture, so that the split shows in logs.
    writeSync(1, `page-image-mutants seed=${SEED} count=${COUNT} accepted=${totals.accepted} refused=${totals.refused} errors=${totals.errors} refused-in-form=${totals.refusedInForm} reference-unsure=${totals.unsure}\n`);
  });

  it('accepts some mutants and refuses others', () => {
    if (COUNT < 1000) return;
    expect(totals.accepted).toBeGreaterThan(COUNT / 20);
    expect(totals.refused).toBeGreaterThan(COUNT / 4);
    // A page inside the form is accepted, and the independent reader can judge every mutant.
    expect(totals.refusedInForm).toBe(0);
    expect(totals.unsure).toBe(0);
  });
});
