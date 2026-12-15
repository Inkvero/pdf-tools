// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files with the long runs the header scan, the integer-form check and the PDF/A claim reader give way inside
// (line ends, comments, separator lines, white space, repeated keys, colons), at sizes around the borders where
// each loop gives way, read to the same results as release 0.3.1 gave. The expected values were recorded from
// that release (see support/header-scan-expected.ts).

import { createHash } from 'node:crypto';
import { open } from '../src/index.ts';
import { pdfaClaim } from '../src/pdfa.ts';
import { CASES, PACKETS } from './support/header-scan-cases.ts';
import { CLAIMS, RESULTS } from './support/header-scan-expected.ts';

/** What the table holds for a file: a digest of everything the three readers report, and the fields that tell files apart. */
async function result(bytes: Uint8Array): Promise<string> {
  try {
    const doc = await open(bytes);
    const text = JSON.stringify({ i: doc.inspect(), m: doc.readMetadata(), e: doc.readEmbeddedFiles() });
    const i = doc.inspect().structure;
    return `${createHash('sha1').update(text).digest('hex').slice(0, 12)} rep=${i.repaired} sh=${i.shadowedObjects} hid=${i.hiddenObjects} rev=${i.revisions} cplx=${doc.readEmbeddedFiles().complete}`;
  } catch (error) {
    return `error ${(error as { code?: string }).code}`;
  }
}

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

describe('packets with runs of colons give the claims of release 0.3.1', () => {
  it('has a recorded claim for every packet', () => {
    expect(Object.keys(CLAIMS).sort()).toEqual(PACKETS.map((p) => p.id).sort());
  });
  for (const p of PACKETS) {
    it(`${p.id}`, () => {
      const steps = pdfaClaim(p.text(), () => {});
      let step = steps.next();
      while (!step.done) step = steps.next();
      expect(JSON.stringify(step.value ?? null)).toBe(CLAIMS[p.id]);
    });
  }
});
