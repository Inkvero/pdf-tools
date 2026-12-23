// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// 3 000 generated files of the shapes of the header scan, the integer-form check and the PDF/A claim reader, read to
// what release 0.3.1 gave for each (support/header-scan-generated-expected.ts). The same generator, at greater
// length and against both builds, is the differential run kept outside the repository; this file is its short form.
// It takes about three seconds.
//
// One change since then: the PDF/A claim is read from the structure of the XMP packet. In the files of
// CLAIM_READ_AGAIN the declaration (part 2) stands inside an XML comment after the root of the packet (see
// support/filtered.ts), whose head is written in Latin-1 (its U+FEFF the byte 0xFF, which is not UTF-8) and whose
// comment the declaration's own comment closes early: a packet that does not decode, is not well-formed, and holds
// the declaration in a comment gives no claim, where 0.3.1 read part 2 from the raw text. For those the claim must
// be null, and everything else as recorded: the result is taken with the old claim put back.

import { open } from '../src/index.ts';
import { generated } from './support/header-scan-generated.ts';
import { GENERATED_RESULTS } from './support/header-scan-generated-expected.ts';
import { result } from './support/header-scan-result.ts';

const COUNT = 3000;
const CLAIM_READ_AGAIN = new Set([54, 70, 105, 183, 329, 333, 386, 396, 402, 437, 466, 469, 580, 616, 618, 656, 702, 757, 836, 885, 886, 976, 1003, 1012, 1190, 1237, 1265, 1269, 1378, 1429, 1541, 1595, 1699, 1701, 1717, 1735, 1754, 1801, 1817, 1846, 1880, 1915, 1935, 1959, 1990, 1993, 1997, 2030, 2056, 2062, 2066, 2117, 2125, 2141, 2190, 2198, 2199, 2234, 2240, 2273, 2330, 2380, 2386, 2457, 2466, 2551, 2561, 2624, 2756, 2761, 2821, 2965, 2988]);
const OLD_CLAIM = { part: 2, conformance: null };
const SEED = 7001;

describe('generated files read to the results of release 0.3.1', () => {
  it(`gives the recorded result for each of ${COUNT} files`, async () => {
    expect(GENERATED_RESULTS.length).toBe(COUNT);
    const different: number[] = [];
    const shapes = new Set<number>();
    let i = 0;
    for (const file of generated(COUNT, SEED)) {
      shapes.add(file.shape);
      const reading = CLAIM_READ_AGAIN.has(i)
        ? await result(async (bytes) => {
            const doc = await open(bytes);
            if (doc.inspect().pdfa !== null) different.push(i);
            return { inspect: () => ({ ...doc.inspect(), pdfa: OLD_CLAIM }), readMetadata: () => doc.readMetadata(), readEmbeddedFiles: () => doc.readEmbeddedFiles() };
          }, file.bytes)
        : await result(open, file.bytes);
      if (reading.slice(0, GENERATED_RESULTS[i].length) !== GENERATED_RESULTS[i]) different.push(i);
      i += 1;
    }
    expect(different).toEqual([]);
    // Every shape of the generator is reached.
    expect(shapes.size).toBeGreaterThanOrEqual(15);
  });
});
