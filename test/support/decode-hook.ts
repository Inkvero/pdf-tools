// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A wrapper for the library's `decode`, for the test files that replace it (vi.mock of src/filters.ts): it
// does what `decode` does, and tells the test when a turn is given inside it and when it has finished. It
// works whether `decode` returns the bytes or a generator that steps to them, so the same test describes the
// library before and after its decoders give turns.

/** What the wrapper reports; reset by the test before each call. */
export const decoding = {
  /** Turns given inside a decode (a `yield` of the decode itself). */
  turns: 0,
  /** Decodes that have finished. */
  finished: 0,
  /** Called when a decode has finished, with the names of its filters, before its result goes on to the caller. */
  after: undefined as ((names: string[]) => void) | undefined,
};

type Decode = (data: Uint8Array, names: string[], parms: unknown[], work: unknown) => unknown;

const isSteps = (value: unknown): value is Generator<void, Uint8Array, void> => typeof (value as { next?: unknown } | null)?.next === 'function';

export function wrapDecode(original: Decode): Decode {
  return (data, names, parms, work) => {
    const result = original(data, names, parms, work);
    if (!isSteps(result)) {
      decoding.finished += 1;
      decoding.after?.(names);
      return result;
    }
    return (function* (): Generator<void, Uint8Array, void> {
      for (;;) {
        const step = result.next();
        if (step.done) {
          decoding.finished += 1;
          decoding.after?.(names);
          return step.value;
        }
        decoding.turns += 1;
        yield;
      }
    })();
  };
}
