// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Data under several filters: a step after each Flate inflation that another filter follows, so that consecutive
// inflations (each one native call) never run in one step; the decoded bytes are as before. Counted, not timed.

import { decode } from '../src/filters.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { Work } from '../src/work.ts';
import { flate } from './support/build.ts';
import { encodeHex } from './support/encoders.ts';

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

const work = (): Work => new Work(DEFAULT_LIMITS, undefined);
const DATA = new Uint8Array(Buffer.from('A registration form of a made-up club, written out several times. '.repeat(200), 'latin1'));

/** `data` under `layers` Flate filters. */
function layered(data: Uint8Array, layers: number): Uint8Array {
  let out = data;
  for (let i = 0; i < layers; i += 1) out = flate(out);
  return out;
}

describe('consecutive Flate filters', () => {
  it('give a step after each inflation that another filter follows', () => {
    for (const layers of [1, 2, 5]) {
      const r = run(decode(layered(DATA, layers), Array(layers).fill('FlateDecode'), [], work()));
      expect(Buffer.from(r.value).equals(Buffer.from(DATA)), `${layers} layers`).toBe(true);
      expect(r.steps, `${layers} layers`).toBe(layers - 1);
    }
  });

  it('and before any other filter that follows one', () => {
    // Flate, then ASCIIHex: the hex decoder's own steps come after the one between the two.
    const hex = encodeHex(DATA);
    const r = run(decode(flate(hex), ['Fl', 'AHx'], [], work()));
    expect(Buffer.from(r.value).equals(Buffer.from(DATA))).toBe(true);
    expect(r.steps).toBeGreaterThanOrEqual(1);
    expect(run(decode(hex, ['AHx'], [], work())).steps).toBe(r.steps - 1);
  });
});
