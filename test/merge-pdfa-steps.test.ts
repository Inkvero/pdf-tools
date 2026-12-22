// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What an input brings to the PDF/A decision, read in steps: the input's /Lang is decoded in a step apart from the
// decoding of its output intent's profile, with a checkpoint between them. The steps are counted by the test, not
// timed. The files are made in code.

import { readArguments } from '../src/options.ts';
import { Merger } from '../src/merger.ts';
import { PdfString } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { flate } from './support/build.ts';
import { pdfaInvoice, rgbProfile } from './support/pdfa.ts';

/** A PDF/A-2b invoice of a made-up shop with a long /Lang, and its profile under one Flate filter. */
const LANG = `(${'en-GB '.repeat(50_000)})`;
const PROFILE = rgbProfile();
const INVOICE = pdfaInvoice({ catalog: `/Lang ${LANG}`, profileObject: { dict: '/N 3 /Filter /FlateDecode', stream: flate(PROFILE) } });

/**
 * An add's reading of the invoice, by a merger that keeps the claim, step by step: `seen` gets the step in which the
 * /Lang's bytes are last decoded before the profile is inflated, and the step of that inflation; `atLang` runs when
 * the /Lang is decoded.
 */
function read(seen: { langAt: number; profileAt: number }, signal?: AbortSignal, atLang?: () => void): void {
  const snapshot = readArguments(INVOICE, {});
  const steps = new Merger({ pdfa: 'keep' })['read'](snapshot, new Work(snapshot.limits, signal));
  let step = 0;
  const bytesOf = PdfString.prototype.bytes;
  const inflate = Work.prototype.inflate;
  const decoded = vi.spyOn(PdfString.prototype, 'bytes').mockImplementation(function (this: PdfString) {
    if (this.written === LANG.length - 2 && seen.profileAt < 0) {
      seen.langAt = step;
      atLang?.();
    }
    return bytesOf.call(this);
  });
  const inflated = vi.spyOn(Work.prototype, 'inflate').mockImplementation(function (this: Work, n: number) {
    if (n === PROFILE.length && seen.profileAt < 0) seen.profileAt = step;
    inflate.call(this, n);
  });
  try {
    while (!steps.next().done) step += 1;
  } finally {
    decoded.mockRestore();
    inflated.mockRestore();
  }
}

describe("an input's /Lang and its PDF/A profile", () => {
  it('are decoded in different steps', () => {
    const seen = { langAt: -1, profileAt: -1 };
    read(seen);
    expect(seen.langAt).toBeGreaterThanOrEqual(0);
    expect(seen.profileAt).toBeGreaterThan(seen.langAt);
  });

  it('with a checkpoint between them: an abort during the /Lang is seen before the profile is decoded', () => {
    const controller = new AbortController();
    const seen = { langAt: -1, profileAt: -1 };
    expect(() => read(seen, controller.signal, () => controller.abort())).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    expect(seen.langAt).toBeGreaterThanOrEqual(0);
    expect(seen.profileAt).toBe(-1);
  });
});
