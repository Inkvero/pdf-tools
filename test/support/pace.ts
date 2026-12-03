// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Time bounds that follow the speed of the machine. A fixed workload, close to what the reader does (scanning
// bytes, building small strings and objects), is timed in the same process; a machine on which it runs
// twice as slowly as on a typical developer machine gets twice the time, up to a fixed ceiling.

/** What the workload takes on a typical developer machine, in ms. */
const REFERENCE_MS = 40;

const data = new Uint8Array(1 << 20);
for (let i = 0, s = 1; i < data.length; i += 1) {
  s = (s * 1103515245 + 12345) % 2147483648;
  data[i] = s >>> 16;
}

/** The fixed workload; returns a value that depends on all of it, so none of it can be left out. */
function workload(): number {
  let sum = 0;
  for (let round = 0; round < 4; round += 1) {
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

/** Times the workload once and returns how many times slower than the reference this machine is now, at least 1. */
export function slowdown(): number {
  const start = performance.now();
  if (workload() < 0) throw new Error('unreachable');
  return Math.max(1, (performance.now() - start) / REFERENCE_MS);
}

/** `ms` on a typical developer machine, scaled by `factor` (from `slowdown`), and never more than `ceiling`. */
export function allowance(ms: number, factor: number, ceiling: number): number {
  return Math.min(ms * factor, ceiling);
}
