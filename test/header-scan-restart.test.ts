// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Many cross-reference entries that point at the same run of white space before an object: each header read passes
// the run once, as one skip over it costs. The call ends inside the default time limit, and the time it takes beyond
// that of the same file with its entries pointing past the run is at most 1.5 times what the skips alone cost.

import { skipSpace, WINDOW } from '../src/bytes.ts';
import { open } from '../src/index.ts';

/** The cross-reference entries that point at the run. */
const ENTRIES = 600;
/** The run of white space, just longer than one bounded skip. */
const RUN = WINDOW + 64;
/** How many times the time of the skips the call may take beyond the control. */
const RATIO = 1.5;

const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** A file whose entries all point at `RUN` spaces before an object (or, with `pastRun`, at that object). */
function build(pastRun: boolean): { bytes: Uint8Array; runAt: number } {
  let s = '%PDF-1.7\n';
  const offsets: number[] = [];
  const add = (text: string): void => {
    offsets.push(s.length);
    s += text;
  };
  add('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  add('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  add('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n');
  const runAt = s.length;
  s += ' '.repeat(RUN);
  const objectAt = s.length;
  s += '9 0 obj\n<< >>\nendobj\n';
  const xrefAt = s.length;
  let table = `xref\n0 ${ENTRIES + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= ENTRIES; n += 1) {
    const at = n <= 3 ? offsets[n - 1] : pastRun ? objectAt : runAt;
    table += `${String(at).padStart(10, '0')} 00000 n \n`;
  }
  s += `${table}trailer\n<< /Size ${ENTRIES + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return { bytes: latin1(s), runAt };
}

/** The shortest of `times` calls, in ms. */
async function shortest(bytes: Uint8Array, times: number): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < times; i += 1) {
    const start = performance.now();
    await open(bytes);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe('a run of white space that many cross-reference entries point at', () => {
  it('is passed once for each entry, and the call ends inside the default time limit', async () => {
    const shape = build(false);
    const control = build(true);
    await open(shape.bytes);
    const skips = (): number => {
      const start = performance.now();
      let sink = 0;
      for (let i = 0; i < ENTRIES - 3; i += 1) sink += skipSpace(shape.bytes, shape.runAt);
      expect(sink).toBeGreaterThan(0);
      return performance.now() - start;
    };
    skips();
    const unit = Math.min(skips(), skips());
    const base = await shortest(control.bytes, 3);
    const total = await shortest(shape.bytes, 3);
    expect(total - base).toBeLessThan(RATIO * unit);
  });
});
