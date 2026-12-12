// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Two results pinned through the public calls, in places the other pins do not reach: the TIFF predictor over
// rows of 4,096 bytes or more (a row longer than one stretch of work), and a cross-reference stream that the
// reader finds at `startxref` although it has neither `/Type /XRef` nor `/W`.

import { open } from '../src/index.ts';
import { letters } from './support/encoders.ts';
import { filtered, type Caller } from './support/filtered.ts';

const setFirstByte = (encoded: Uint8Array): Uint8Array => {
  const copy = encoded.slice();
  copy[0] = 0;
  return copy;
};

describe('the TIFF predictor over rows of 4,096 bytes or more', () => {
  const caller: Caller = 'xrefstm';
  const filler = letters(200_000, 11);
  // One byte per colour at Colors 1: 5,000 columns make a row of 5,000 bytes (the file's predictor parameters carry Columns only).
  const chain = [{ name: 'FlateDecode' as const, predictor: 2 as const, columns: 5000 }];

  it('gives the result of the file whose stream is not filtered', async () => {
    const made = filtered(caller, chain, filler);
    const plain = filtered(caller, [], filler, undefined, 5000);
    expect(made.payload).toEqual(plain.payload);
    const got = (await open(made.bytes)).inspect();
    const want = (await open(plain.bytes)).inspect();
    expect(got.pages).toBe(1);
    expect(got).toEqual(want);
  });

  it('gives another result for data that is damaged', async () => {
    const intact = (await open(filtered(caller, chain, filler).bytes)).inspect();
    let damaged: unknown;
    try {
      damaged = (await open(filtered(caller, chain, filler, setFirstByte).bytes)).inspect();
    } catch (error) {
      damaged = String(error);
    }
    expect(damaged).not.toEqual(intact);
  });
});

describe('a cross-reference stream at startxref with neither /Type /XRef nor /W', () => {
  const head = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
  const file = (rest: string, at = head.length): Uint8Array => new TextEncoder().encode(`${head}${rest}startxref\n${at}\n%%EOF\n`);

  it('is read as a cross-reference stream', async () => {
    const stream = '3 0 obj\n<< /Size 4 /Root 1 0 R /Length 3 >>\nstream\nabc\nendstream\nendobj\n';
    const info = (await open(file(stream))).inspect();
    expect(info.structure.xrefStreams).toBe(true);
    expect(info.structure.repaired).toBe(true);
    expect(info.pages).toBe(0);
  });

  it('is not one when the offset names a plain object', async () => {
    const plain = '3 0 obj\n<< /Size 4 /Root 1 0 R >>\nendobj\n';
    const info = (await open(file(plain))).inspect();
    expect(info.structure.xrefStreams).toBe(false);
  });
});
