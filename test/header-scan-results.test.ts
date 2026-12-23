// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files with the long runs the header scan, the integer-form check and the PDF/A claim reader give way inside
// (line ends, comments, separator lines, white space, repeated keys, colons), at sizes around the borders where
// each loop gives way, read to the same results as release 0.3.1 gave. The expected values were recorded from
// that release (see support/header-scan-expected.ts), but for the PDF/A claim of the packets whose comment stands
// inside rdf:RDF: the claim is read from the packet's structure since, and a comment there gives none.

import { open } from '../src/index.ts';
import { pdfaClaim } from '../src/pdfa.ts';
import { CASES, PACKETS } from './support/header-scan-cases.ts';
import { CLAIMS, RESULTS } from './support/header-scan-expected.ts';
import { result as resultOf } from './support/header-scan-result.ts';

const result = (bytes: Uint8Array): Promise<string> => resultOf(open, bytes);

describe('files with long runs read to the results of release 0.3.1', () => {
  it('has a recorded result for every file', () => {
    expect(Object.keys(RESULTS).sort()).toEqual(CASES.map((c) => c.id).sort());
  });
  for (const c of CASES) {
    it(`${c.id}`, async () => {
      expect(await result(c.bytes())).toBe(RESULTS[c.id]);
    });
  }
});

describe('packets with runs of colons give the claims of the structure reading', () => {
  it('has a recorded claim for every packet', () => {
    expect(Object.keys(CLAIMS).sort()).toEqual(PACKETS.map((p) => p.id).sort());
  });
  for (const p of PACKETS) {
    it(`${p.id}`, () => {
      const steps = pdfaClaim(new Uint8Array(Buffer.from(p.text(), 'utf8')), () => {});
      let step = steps.next();
      while (!step.done) step = steps.next();
      expect(JSON.stringify(step.value ?? null)).toBe(CLAIMS[p.id]);
    });
  }
});
