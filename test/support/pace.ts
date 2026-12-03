// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Time bounds that follow the speed of the machine. A fixed workload, close to what the reader does (scanning
// bytes, building small strings and objects), is timed in the same process; a machine on which it runs
// twice as slowly as on the reference machine gets twice the time, up to a ceiling set by each test.

/**
 * What one run of the workload takes on the reference machine, in ms: an Apple M2 laptop with nothing else
 * running, where the budget tests' bounds were set. A faster machine keeps those bounds (the factor is at
 * least 1), so that no machine gets less room than the bounds were written for.
 */
const REFERENCE_MS = 16;

const data = new Uint8Array(1 << 20);
for (let i = 0, s = 1; i < data.length; i += 1) {
  s = (s * 1103515245 + 12345) % 2147483648;
  data[i] = s >>> 16;
}

/** The fixed workload; returns a value that depends on all of it, so none of it can be left out. */
function workload(): number {
  let sum = 0;
  for (let round = 0; round < 2; round += 1) {
    let token = '';
    const tokens: { text: string; at: number }[] = [];
    for (let i = 0; i < data.length; i += 1) {
      const c = data[i];
      if (c < 0x30) {
        if (token.length > 0) tokens.push({ text: token, at: i });
        token = '';
      } else if (token.length < 8) {
        token += String.fromCharCode(c);
      }
    }
    for (const t of tokens) sum = (sum + t.text.length + t.at) % 1_000_003;
  }
  return sum;
}

/** Times `n` runs of the workload, in ms each. */
export function sample(n = 3): number[] {
  const times: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const start = performance.now();
    if (workload() < 0) throw new Error('unreachable');
    times.push(performance.now() - start);
  }
  return times;
}

// The first runs compile the workload; they are not counted.
sample(2);

/** How many times slower than the reference machine this one was over `times` (the median), at least 1. */
export function slowdown(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.max(1, median / REFERENCE_MS);
}

/** `ms` on the reference machine, scaled by `factor` (from `slowdown`), and never more than `ceiling`. */
export function allowance(ms: number, factor: number, ceiling: number): number {
  return Math.min(ms * factor, ceiling);
}
