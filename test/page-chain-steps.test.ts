// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page under a long chain of /Pages nodes: after the page is reached, the walk of the page tree leaves every node
// of the chain again, and planning an update looks at every object the file defines. Both give a step after every
// 4,096 of them, so neither runs through the whole chain in one step; what they give is the same as before.

import { analyse, findCatalogRef, readPages, type Reading } from '../src/document.ts';
import { readArguments } from '../src/options.ts';
import { planUpdate } from '../src/update.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

/** One page under a chain of `depth` /Pages nodes, the root with the /MediaBox. */
function chain(depth: number): Uint8Array {
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }];
  for (let k = 2; k < depth + 2; k += 1) objects.push({ num: k, body: `<</Type/Pages/Kids[${k + 1} 0 R]${k > 2 ? `/Parent ${k - 1} 0 R` : '/MediaBox [0 0 300 200]'}/Count 1>>` });
  objects.push({ num: depth + 2, body: `<< /Type /Page /Parent ${depth + 1} 0 R /Resources << >> /Contents ${depth + 3} 0 R >>` }, { num: depth + 3, dict: '', stream: '0 0 1 rg 100 100 50 50 re f' });
  return buildPdf({ objects });
}

async function read(input: Uint8Array): Promise<Reading> {
  const snapshot = readArguments(input, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  await drive(analyse(snapshot, work, reading), work);
  return reading as Reading;
}

describe('a page under a long chain of nodes', () => {
  const depth = 20_000;

  it('is walked with a step after every 4,096 nodes left, besides the step for each node reached', async () => {
    const { reader, catalog } = await read(chain(depth));
    for (const pick of [undefined, 0]) {
      const walked = run(readPages(reader, catalog, pick, []));
      // A step for each node and for the page, and at least one for every 4,096 nodes left on the way back.
      expect(walked.steps).toBeGreaterThanOrEqual(depth + 1 + Math.floor(depth / 4096));
      expect(walked.value.sizes).toEqual([{ w: 300, h: 200, rotate: 0 }]);
      if (pick === 0) expect(walked.value.regular).toBe(true);
    }
  });

  it('has its update planned with a step after every 4,096 objects looked at, numbering as before', async () => {
    const { reader } = await read(chain(depth));
    const planned = run(planUpdate(reader, findCatalogRef(reader), 3));
    expect(planned.steps).toBeGreaterThanOrEqual(Math.floor((depth + 3) / 4096));
    // The file defines objects 1 to depth + 3; the new objects take the numbers after them.
    expect(planned.value.numbers).toEqual([depth + 4, depth + 5, depth + 6]);
  });
});
