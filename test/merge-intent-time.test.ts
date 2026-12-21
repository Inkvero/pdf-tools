// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An output intent that refers many times to what the pages reach: working out the exact length of the merged file
// costs one lookup per reference, so an add keeps to its time limit and gives the event loop turns, and taking an input
// out stays quick. If each reference cost a walk over what the pages reach, the add below would hold the event loop for
// seconds and end long after its time limit, and so would a remove while that input comes first. The inputs are made
// in code (test/support).

import { createMerger, type MergeResult } from '../src/index.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { pdfaInvoice, pdfaPriceList } from './support/pdfa.ts';

const CLAIM = { part: 2, conformance: 'B' };
// A price list whose output intent refers 50,000 times to the last of the 8,000 rows its page lists, and an invoice
// with the same profile and condition.
const LIST = pdfaPriceList(8_000, 50_000);
const INVOICE = pdfaInvoice({ title: 'Invoice 2001' });

/** The result of a merger that only ever had `inputs`, in order. */
async function never(inputs: Uint8Array[]): Promise<MergeResult> {
  const m = createMerger();
  for (const input of inputs) await m.add(input);
  return m.finish();
}

function expectSame(actual: MergeResult, expected: MergeResult, at: string): void {
  expect(Buffer.from(actual.bytes).equals(Buffer.from(expected.bytes)), `${at}: the bytes`).toBe(true);
  expect(actual.pdfa, at).toEqual(expected.pdfa);
  expect(actual.report, at).toEqual(expected.report);
}

/** Adds LIST to a new merger: how long the call took, the longest wait of the event loop meanwhile, and its error code. */
async function timedAdd(timeoutMs?: number): Promise<{ ms: number; gap: number; code: string | undefined }> {
  const m = createMerger();
  let last = performance.now();
  let gap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 1);
  const start = performance.now();
  let code: string | undefined;
  try {
    await m.add(LIST, timeoutMs === undefined ? undefined : { timeoutMs });
  } catch (error) {
    code = (error as { code?: string }).code ?? 'none';
  } finally {
    clearInterval(timer);
  }
  const end = performance.now();
  return { ms: end - start, gap: Math.max(gap, end - last), code };
}

describe('an output intent that refers many times to what the pages reach', () => {
  it('an add gives the event loop turns, and its time limit ends it with TIMEOUT soon after it passes', async () => {
    const before = sample();
    const free = [await timedAdd(), await timedAdd()];
    const factor = slowdown([...before, ...sample()]);
    for (const r of free) expect(r.code).toBeUndefined();
    expect(Math.max(...free.map((r) => r.gap))).toBeLessThan(allowance(100, factor, 300));
    // A time limit a quarter and a half of the way through the add.
    const ms = Math.min(...free.map((r) => r.ms));
    for (const share of [0.25, 0.5]) {
      const timeoutMs = Math.max(1, Math.round(ms * share));
      const r = await timedAdd(timeoutMs);
      expect(r.code, `a time limit of ${timeoutMs} ms`).toBe('TIMEOUT');
      expect(r.ms - timeoutMs, `a time limit of ${timeoutMs} ms`).toBeLessThan(250);
    }
  });

  it('takes that input out at once, and another input at once while that one comes first', async () => {
    const before = sample();
    const m = createMerger();
    await m.add(LIST);
    const { id } = await m.add(INVOICE);
    let start = performance.now();
    m.remove(id);
    const other = performance.now() - start;
    const n = createMerger();
    const { id: list } = await n.add(LIST);
    await n.add(INVOICE);
    start = performance.now();
    n.remove(list);
    const itself = performance.now() - start;
    const factor = slowdown([...before, ...sample()]);
    expect(other).toBeLessThan(allowance(50, factor, 200));
    expect(itself).toBeLessThan(allowance(50, factor, 200));
    const kept = await m.finish();
    expect(kept.pdfa).toEqual(CLAIM);
    expectSame(kept, await never([LIST]), 'without the invoice');
    expectSame(await n.finish(), await never([INVOICE]), 'without the price list');
  });
});
