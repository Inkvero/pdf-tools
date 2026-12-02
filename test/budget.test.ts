// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that cost a lot: they must end quickly in a result or a PdfToolsError, under the default
// limits, and an abort must take effect within a bounded time.

import { deflateSync } from 'node:zlib';
import { inspect, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { latin1 } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const head =
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n';
const tail = 'trailer\n<< /Root 1 0 R >>\n%%EOF\n';

/** The files: each small, each expensive for a careless reader. */
export const REPRODUCERS: { name: string; make: () => Uint8Array }[] = [
  {
    // 40 cross-reference streams of 499 000 one-byte entries each, from about 500 bytes of compressed zeros.
    name: 'many cross-reference streams with large /Index',
    make: () => {
      const zeros = new Uint8Array(deflateSync(new Uint8Array(499_000), { level: 9 }));
      const parts: Uint8Array[] = [latin1(head)];
      for (let i = 0; i < 40; i += 1) {
        parts.push(latin1(`${10 + i} 0 obj\n<< /Type /XRef /W [0 0 1] /Index [0 499000] /Size 499000 /Filter /FlateDecode /Length ${zeros.length} >>\nstream\n`), zeros, latin1('\nendstream\nendobj\n'));
      }
      parts.push(latin1(tail));
      return new Uint8Array(Buffer.concat(parts));
    },
  },
  {
    // 20 000 definitions of object 5 and an array of 20 000 actions whose /S refers to it.
    name: 'many definitions of one object, referred to many times',
    make: () => {
      let s = head;
      for (let i = 0; i < 20_000; i += 1) s += `5 0 obj\n/N${i}\nendobj\n`;
      s += `6 0 obj\n[${'<</S 5 0 R>>'.repeat(20_000)}]\nendobj\n`;
      return latin1(s + tail);
    },
  },
  {
    name: 'one array of 4.9 million empty dictionaries',
    make: () => latin1(`${head}4 0 obj\n[${'<<>>'.repeat(4_900_000)}]\nendobj\n${tail}`),
  },
  {
    name: 'stream data full of headers that open unterminated strings',
    make: () => {
      const data = ' 1 0 obj ('.repeat(1_900_000);
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'stream data full of headers that open strings closed only at the end',
    make: () => {
      const n = 900_000;
      const data = ' 1 0 obj ('.repeat(n) + ')'.repeat(n);
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'stream data full of headers that open hex strings closed only at the end',
    make: () => {
      const data = ' 1 0 obj <'.repeat(1_800_000) + '>';
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'a million tiny objects',
    make: () => latin1(head + Array.from({ length: 1_000_000 }, (_, i) => `${10 + i} 0 obj null endobj\n`).join('') + tail),
  },
];

/** Settles the call and returns the time it took. */
async function settle(bytes: Uint8Array, options?: OpenOptions): Promise<{ ms: number; error?: PdfToolsError }> {
  const start = performance.now();
  try {
    await inspect(bytes, options);
    return { ms: performance.now() - start };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { ms: performance.now() - start, error };
  }
}

describe('expensive small files, default limits', () => {
  for (const r of REPRODUCERS) {
    it(`${r.name}: ends within 3 s`, async () => {
      const bytes = r.make();
      expect(bytes.length).toBeLessThanOrEqual(20_000_000);
      const { ms } = await settle(bytes);
      expect(ms).toBeLessThan(3_000);
    });

    it(`${r.name}: an abort at 200 ms settles the call by 500 ms`, async () => {
      const bytes = r.make();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 200);
      const { ms } = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      expect(ms).toBeLessThan(500);
    });

    it(`${r.name}: timeoutMs 1000 holds within 1 300 ms`, async () => {
      const { ms } = await settle(r.make(), { limits: { timeoutMs: 1_000 } });
      expect(ms).toBeLessThan(1_300);
    });
  }

  it('counts the cross-reference entries of all sections against maxObjects', async () => {
    const error = await expectCode(inspect(REPRODUCERS[0].make()), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjects');
  });

  it('stops one object with too many values', async () => {
    const error = await expectCode(inspect(REPRODUCERS[2].make()), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjectValues');
  });
});
