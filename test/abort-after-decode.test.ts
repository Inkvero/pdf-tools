// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// After `abort()` has run, a call rejects with `ABORTED` and never resolves with data: whatever the way the
// abort arrives at the end of a decode (from code that runs inside the call, from a microtask, from a task of
// the event loop, from a timer that has come due), through each place where the reader decodes (an object
// stream, a cross-reference stream, the XMP stream, an embedded file), and where the decode is the last step of
// the call. The decode is replaced by a wrapper that does what it does and sends the abort when it has finished
// (see support/decode-hook.ts).

import { inspect, open, PdfToolsError } from '../src/index.ts';
import { decoding } from './support/decode-hook.ts';
import { letters } from './support/encoders.ts';
import { filtered, type Caller } from './support/filtered.ts';

vi.mock('../src/filters.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/filters.ts')>();
  const { wrapDecode } = await import('./support/decode-hook.ts');
  return { ...actual, decode: wrapDecode(actual.decode as never) };
});

const CALLERS: Caller[] = ['objstm', 'xrefstm', 'xmp', 'embedded'];

/** How the abort is sent when the ASCIIHex stream has been decoded. */
const WAYS: [string, (abort: () => void) => void][] = [
  ['by code inside the call', (abort) => abort()],
  ['from a microtask', (abort) => queueMicrotask(abort)],
  ['from a task of the event loop', (abort) => void setImmediate(abort)],
  [
    'from a timer that has come due',
    (abort) => {
      setTimeout(abort, 1);
      // The timer is due when the decode is over.
      const until = performance.now() + 3;
      while (performance.now() < until);
    },
  ],
];

const CALLS: [string, typeof open | typeof inspect][] = [
  ['open', open],
  ['inspect', inspect],
];

describe('an abort sent when a decode has finished is never followed by data', () => {
  for (const caller of CALLERS) {
    for (const [way, send] of WAYS) {
      for (const [name, call] of CALLS) {
        it(`${name}() through ${caller}: an abort ${way} rejects with ABORTED`, async () => {
          const { bytes } = filtered(caller, [{ name: 'ASCIIHexDecode' }], letters(60_000, 11));
          const controller = new AbortController();
          decoding.turns = 0;
          decoding.after = (names) => {
            if (!names.includes('ASCIIHexDecode')) return;
            decoding.after = undefined;
            send(() => controller.abort());
          };
          let outcome: unknown;
          try {
            outcome = await call(bytes, { signal: controller.signal });
          } catch (error) {
            outcome = error instanceof PdfToolsError ? error.code : error;
          }
          decoding.after = undefined;
          expect(outcome).toBe('ABORTED');
        });
      }
    }
  }
});
