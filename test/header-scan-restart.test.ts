// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Many cross-reference entries that point at the same run of white space before an object: each header read passes
// the run once, as one skip over it costs, and the call ends inside the default time limit. The passing is counted,
// not timed: the three functions of bytes.ts that skip white space add how far each call moved, and the bytes passed
// beyond those of the same file with its entries pointing past the run are at most 1.5 times one run for each entry
// (a read that passed the run again from its start for each entry would pass it twice). The count is the same on
// every machine at every load.

import { WINDOW } from '../src/bytes.ts';
import { open } from '../src/index.ts';

/** The bytes passed so far by the white-space skips. */
const passed = vi.hoisted(() => ({ bytes: 0 }));

// The module as it is, with its three skips adding what each call moved (a bounded skip that stops returns -(i + 1),
// `i` being where it stopped). Skips that one of them makes inside bytes.ts itself are not counted a second time.
vi.mock('../src/bytes.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bytes.ts')>();
  return {
    ...actual,
    skipSpace: (bytes: Uint8Array, at: number): number => {
      const end = actual.skipSpace(bytes, at);
      passed.bytes += end - at;
      return end;
    },
    skipSpaceBounded: (bytes: Uint8Array, at: number): number => {
      const end = actual.skipSpaceBounded(bytes, at);
      passed.bytes += (end < 0 ? -end - 1 : end) - at;
      return end;
    },
    skipSpaceSteps: function* (bytes: Uint8Array, at: number): Generator<void, number, void> {
      const end = yield* actual.skipSpaceSteps(bytes, at);
      passed.bytes += end - at;
      return end;
    },
  };
});

/** The cross-reference entries that point at the run. */
const ENTRIES = 600;
/** The run of white space, just longer than one bounded skip. */
const RUN = WINDOW + 64;
/** How many runs the skips may pass beyond the control for each entry that points at the run. */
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

/** The bytes the white-space skips pass in one `open` of `bytes`, at the default limits (a time-out would fail the test). */
async function passedBy(bytes: Uint8Array): Promise<number> {
  passed.bytes = 0;
  await open(bytes);
  return passed.bytes;
}

describe('a run of white space that many cross-reference entries point at', () => {
  it('is passed once for each entry, and the call ends inside the default time limit', async () => {
    const shape = build(false);
    const control = build(true);
    const beyond = (await passedBy(shape.bytes)) - (await passedBy(control.bytes));
    // The floor keeps the count from passing with nothing counted: the run was passed at least once.
    expect(beyond).toBeGreaterThanOrEqual(RUN);
    // Today each of the entries that point at the run passes it exactly once (597 runs, entries 4 to 600).
    expect(beyond).toBeLessThanOrEqual(RATIO * (ENTRIES - 3) * RUN);
  });
});

/** The nonzero generation number of the object that sits behind the run. */
const GENERATION = 4;
/** The run of white space between the generation and `obj`, longer than two bounded skips. */
const LONG_RUN = 2 * WINDOW + 5;

/** A file whose cross-reference entry for object 9 (generation `GENERATION`) points at its header, with `gap` between the generation and `obj`. */
function withGap(gap: string): Uint8Array {
  let s = '%PDF-1.7\n';
  const offsets: number[] = [];
  const add = (text: string): void => {
    offsets.push(s.length);
    s += text;
  };
  add('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  add('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  add('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Action 9 4 R >>\nendobj\n');
  add(`9 ${GENERATION}${gap}obj\n<< /S /JavaScript /JS (x) >>\nendobj\n`);
  const xrefAt = s.length;
  let table = 'xref\n0 10\n0000000000 65535 f \n';
  for (let n = 1; n <= 9; n += 1) {
    const at = n <= 3 ? offsets[n - 1] : n === 9 ? offsets[3] : 0;
    table += `${String(at).padStart(10, '0')} ${String(n === 9 ? GENERATION : 0).padStart(5, '0')} ${n <= 3 || n === 9 ? 'n' : 'f'} \n`;
  }
  s += `${table}trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return latin1(s);
}

describe('a header read that resumes after a long skip', () => {
  it('keeps the generation number when the white space before `obj` is longer than one skip', async () => {
    const control = await (await open(withGap(' '), { limits: { timeoutMs: 60_000 } })).inspect();
    const long = await (await open(withGap(' '.repeat(LONG_RUN)), { limits: { timeoutMs: 60_000 } })).inspect();
    expect(control.active.javascript).toBe(1);
    expect(long).toEqual(control);
  });
});
