// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Runs the whole reading of a file by hand, the way the driver does, and says how many turns it gave and how
// long its longest step was.

import { analyse } from '../../src/document.ts';
import type { OpenOptions } from '../../src/index.ts';
import { readArguments } from '../../src/options.ts';
import { Work } from '../../src/work.ts';

export interface Run {
  /** How many times the reading gave way (every `yield` that reached the driver). */
  turns: number;
  /** The longest time between two turns, in ms. */
  longest: number;
}

export function run(bytes: Uint8Array, options?: OpenOptions): Run {
  const snapshot = readArguments(bytes, options);
  const work = new Work(snapshot.limits, snapshot.signal);
  const steps = analyse(snapshot, work);
  let turns = 0;
  let longest = 0;
  for (;;) {
    const start = performance.now();
    const step = steps.next();
    longest = Math.max(longest, performance.now() - start);
    if (step.done) return { turns, longest };
    turns += 1;
  }
}

/** The fewest turns, and the shortest longest step, of `times` runs: a long step that is always there shows in every run. */
export function best(bytes: Uint8Array, times = 3): Run {
  let turns = Infinity;
  let longest = Infinity;
  for (let i = 0; i < times; i += 1) {
    const r = run(bytes);
    turns = Math.min(turns, r.turns);
    longest = Math.min(longest, r.longest);
  }
  return { turns, longest };
}
