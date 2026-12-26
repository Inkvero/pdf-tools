// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Where maxObjects and maxValues stop a read of a file with many objects, at settings a server may choose (100,000
// objects, 1,000,000 values): the limit named, its value and the check that fires (the message says which) are
// pinned, for an object count crossed before anything is parsed, in the cross-reference table and in object streams,
// and for a value count crossed in the sequence of objects and in object streams. How the reader keeps what it has
// read must not move any of them.

import { inspect } from '../src/index.ts';
import { chainPdf, objectStreamPdf } from './support/many-objects.ts';

async function refusal(bytes: Uint8Array, limits: Record<string, number>): Promise<unknown> {
  try {
    await inspect(bytes, { limits });
  } catch (error) {
    const e = error as { code: string; message: string; details: unknown };
    return { code: e.code, message: e.message, details: e.details };
  }
  return 'read';
}

const objects = (message: string) => ({
  code: 'LIMIT_EXCEEDED',
  message: `${message} (limit maxObjects = 100000)`,
  details: { limit: 'maxObjects', value: 100000 },
});
const values = {
  code: 'LIMIT_EXCEEDED',
  message: 'too many values (limit maxValues = 1000000)',
  details: { limit: 'maxValues', value: 1000000 },
};

describe('maxObjects 100,000', () => {
  it('more obj keywords than that: refused by the scan, before anything is parsed', async () => {
    expect(await refusal(chainPdf(100_000), { maxObjects: 100_000 })).toEqual(objects('too many obj keywords'));
  });

  it('fewer objects, but more cross-reference entries: refused when the table is read', async () => {
    expect(await refusal(chainPdf(99_990, 20), { maxObjects: 100_000 })).toEqual(objects('too many cross-reference entries'));
  });

  it('few entries, but more objects inside object streams: refused as they are read', async () => {
    expect(await refusal(objectStreamPdf(20_000, 5), { maxObjects: 100_000 })).toEqual(objects('too many objects'));
  });

  it('just under it, the chain is read', async () => {
    expect(await refusal(chainPdf(99_990), { maxObjects: 100_000 })).toBe('read');
  });
});

describe('maxValues 1,000,000', () => {
  it('crossed part-way through the sequence of objects', async () => {
    expect(await refusal(chainPdf(200_000), { maxValues: 1_000_000 })).toEqual(values);
  });

  it('crossed while the object streams are read', async () => {
    expect(await refusal(objectStreamPdf(60_000, 2), { maxValues: 1_000_000 })).toEqual(values);
  });
});
