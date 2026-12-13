// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The page's content is inflated into no more than the cap on decoded content leaves: zlib is told to stop
// there (`maxOutputLength`), so content that would inflate to megabytes costs neither their time nor their
// memory. Every inflation `readPageImage` asks for is recorded with the room it was given; a reading that
// inflates first and counts afterwards gives zlib more room, or none, and fails here.

import { readPageImage } from '../src/index.ts';
import { fixtures } from './support/page-image-fixtures.mjs';

const CAP = 65_536;

/** The `maxOutputLength` of every `inflateSync` call while `on`, and how many bytes each gave. */
const seen = vi.hoisted(() => ({ on: false, calls: [] as { room: number | undefined; bytes: number }[] }));

vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:zlib')>();
  const inflateSync = (data: Parameters<typeof actual.inflateSync>[0], options?: Parameters<typeof actual.inflateSync>[1]) => {
    const record = { room: options?.maxOutputLength, bytes: -1 };
    if (seen.on) seen.calls.push(record);
    const out = actual.inflateSync(data, options);
    // (With `info`, zlib returns the data beside what it read.)
    record.bytes = (Buffer.isBuffer(out) ? out : (out as unknown as { buffer: Buffer }).buffer).length;
    return out;
  };
  return { ...actual, inflateSync, default: { ...actual, inflateSync } };
});

const byId = (id: string) => {
  const f = fixtures().find((x) => x.id === id);
  if (!f) throw new Error(`no fixture ${id}`);
  return f;
};

/** The inflations of one call, and its result. */
async function inflationsOf(bytes: Uint8Array): Promise<{ result: Awaited<ReturnType<typeof readPageImage>>; calls: typeof seen.calls }> {
  seen.calls = [];
  seen.on = true;
  try {
    const result = await readPageImage(bytes);
    return { result, calls: seen.calls };
  } finally {
    seen.on = false;
  }
}

describe('the inflation of page content stops at the cap', () => {
  it('gives zlib no more room than the cap for content that would inflate to 64 MB', async () => {
    const bytes = byId('decoded-64mb').bytes();
    const { result, calls } = await inflationsOf(bytes);
    expect(result).toEqual({ ok: false, pageIndex: 0, reason: 'OTHER_CONTENT', detail: 'content-limits' });
    // One inflation, of the first stream, stopped by zlib itself: it never returned.
    expect(calls).toEqual([{ room: CAP, bytes: -1 }]);
  });

  it('gives each stream only what the streams before it left', async () => {
    const f = byId('ok-decoded-65536');
    const { result, calls } = await inflationsOf(f.bytes());
    expect(result.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    let left = CAP;
    for (const call of calls) {
      expect(call.room).toBe(Math.max(1, left));
      expect(call.bytes).toBeLessThanOrEqual(left);
      left -= call.bytes;
    }
    expect(left).toBe(0);
  });

  it('refuses one byte more than the cap without inflating past it', async () => {
    const { result, calls } = await inflationsOf(byId('decoded-65537').bytes());
    expect(result).toEqual({ ok: false, pageIndex: 0, reason: 'OTHER_CONTENT', detail: 'content-limits' });
    for (const call of calls) expect(call.room).toBeLessThanOrEqual(CAP);
    expect(calls.reduce((n, call) => n + Math.max(0, call.bytes), 0)).toBeLessThanOrEqual(CAP);
  });
});
