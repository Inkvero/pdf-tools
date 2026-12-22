// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A merger holds one string for each `/Lang` value and output condition its inputs present hold, found by the value's
// SHA-256 (worked out in steps of 1 MiB): equal values are then one string, which `remove()`'s fold over the inputs
// compares at once. The strings are counted in as inputs are added and out as they are taken out; what a merger gives
// is that of one that never had the input taken out. The files are made in code.

import { createHash } from 'node:crypto';
import { Merger, textDigest } from '../src/merger.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { Work } from '../src/work.ts';
import { pdfaInvoice } from './support/pdfa.ts';

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

const sha256 = (s: string): string => createHash('sha256').update(Buffer.from(s, 'latin1')).digest('hex');
const CONDITION = 'sRGB IEC61966-2.1';

/** A PDF/A-2b invoice of a made-up shop with `/Lang (lang)` (none when null). */
const invoice = (lang: string | null, title = 'Example Shop invoice'): Uint8Array => pdfaInvoice({ title, catalog: lang === null ? '' : `/Lang (${lang})` });

/** The texts a merger holds: each value's count, by value. */
function held(m: Merger): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, { value, held: n }] of m['texts']) {
    expect(key).toBe(sha256(value));
    out[value.length > 40 ? `${value.slice(0, 8)}… (${value.length})` : value] = n;
  }
  return out;
}

describe('the texts a merger shares', () => {
  it("one string for each /Lang value and output condition, counted in and out", async () => {
    const m = new Merger({ pdfa: 'keep' });
    const a = await m.add(invoice('en-GB', 'First'));
    const b = await m.add(invoice('en-GB', 'Second'));
    await m.add(invoice('de-DE', 'Third'));
    const d = await m.add(invoice(null, 'Fourth'));
    expect(held(m)).toEqual({ 'en-GB': 2, 'de-DE': 1, [CONDITION]: 4 });
    // The inputs that hold a value hold the merger's string for it.
    const inputs = m['inputs'];
    expect(inputs[1].lang).toBe(m['texts'].get(sha256('en-GB'))!.value);
    m.remove(a.id);
    expect(held(m)).toEqual({ 'en-GB': 1, 'de-DE': 1, [CONDITION]: 3 });
    m.remove(b.id);
    m.remove(d.id);
    expect(held(m)).toEqual({ 'de-DE': 1, [CONDITION]: 1 });
  });

  it('an add that fails or is stopped counts nothing', async () => {
    const m = new Merger({ pdfa: 'keep' });
    await m.add(invoice('en-GB'));
    const controller = new AbortController();
    controller.abort();
    await expect(m.add(invoice('en-GB', 'Second'), { signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' });
    await expect(m.add(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: 'NOT_PDF' });
    expect(held(m)).toEqual({ 'en-GB': 1, [CONDITION]: 1 });
  });

  it('a merger that had an input taken out gives what one that never had it gives, with long values shared', async () => {
    const long = 'en-GB '.repeat(400_000);
    const files = [invoice(long, 'First'), invoice(long, 'Second'), invoice('de-DE', 'Third'), invoice(long, 'Fourth')];
    const taken = new Merger({ pdfa: 'keep' });
    const ids: number[] = [];
    for (const f of files) ids.push((await taken.add(f)).id);
    expect(held(taken)).toEqual({ [`en-GB en… (${long.length})`]: 3, 'de-DE': 1, [CONDITION]: 4 });
    taken.remove(ids[2]);
    const never = new Merger({ pdfa: 'keep' });
    for (const f of [files[0], files[1], files[3]]) await never.add(f);
    expect(Buffer.from(await taken.finish()).equals(Buffer.from(await never.finish()))).toBe(true);
  });

  it("each value's digest is worked out in steps of 1 MiB, with a checkpoint between two", () => {
    const work = new Work(DEFAULT_LIMITS, undefined);
    for (const [n, steps] of [[0, 0], [5, 0], [1 << 20, 0], [(3 << 20) + 1, 3]]) {
      const s = 'é'.repeat(n);
      const r = run(textDigest(s, work));
      expect(r.value).toBe(sha256(s));
      expect(r.steps).toBe(steps);
    }
    const late = new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined);
    expect(() => run(textDigest('a'.repeat(2 << 20), late))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
  });
});
