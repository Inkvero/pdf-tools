// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// 3 000 generated files of the shapes of the header scan, the integer-form check and the PDF/A claim reader, read to
// what release 0.3.1 gave for each (support/header-scan-generated-expected.ts). The same generator, at greater
// length and against both builds, is the differential run kept outside the repository; this file is its short form.
// It takes about three seconds.

import { open } from '../src/index.ts';
import { generated } from './support/header-scan-generated.ts';
import { GENERATED_RESULTS } from './support/header-scan-generated-expected.ts';
import { result } from './support/header-scan-result.ts';

const COUNT = 3000;
const SEED = 7001;

describe('generated files read to the results of release 0.3.1', () => {
  it(`gives the recorded result for each of ${COUNT} files`, async () => {
    expect(GENERATED_RESULTS.length).toBe(COUNT);
    const different: number[] = [];
    const shapes = new Set<number>();
    let i = 0;
    for (const file of generated(COUNT, SEED)) {
      shapes.add(file.shape);
      if ((await result(open, file.bytes)).slice(0, GENERATED_RESULTS[i].length) !== GENERATED_RESULTS[i]) different.push(i);
      i += 1;
    }
    expect(different).toEqual([]);
    // Every shape of the generator is reached.
    expect(shapes.size).toBeGreaterThanOrEqual(15);
  });
});
