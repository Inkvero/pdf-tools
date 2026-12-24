// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A reference to a very high object number moves the stamp's new numbers up, but must not make the update grow with
// that number: the cross-reference section lists the numbers written, in subsections, in either form.

import { stamp } from '../src/index.ts';
import { ENTRIES_ONLY_KIND } from './support/repair-kinds.ts';
import { buildPdf, text } from './support/build.ts';
import { availableReaders, extractText } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';

/** An ordinary file (no repair) whose catalog holds `extra`. */
function plain(extra: string): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${extra} >>` },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
      { num: 4, dict: '', stream: '0 0 1 rg 72 600 300 120 re f' },
    ],
  });
}

/** How many bytes the stamp added. */
async function growth(input: Uint8Array, maxObjects?: number): Promise<{ added: number; out: Uint8Array }> {
  const { bytes } = await stamp(input, { text: T, ...(maxObjects ? { limits: { maxObjects } } : {}) });
  return { added: bytes.length - input.length, out: bytes };
}

for (const [form, make] of [['an ordinary update', plain], ['the file written again whole', ENTRIES_ONLY_KIND]] as const) {
  describe(form, () => {
    test('a reference to 8388606 0 R is LIMIT_EXCEEDED at once, whatever maxObjects allows', async () => {
      const input = make('/Extra 8388606 0 R');
      const started = Date.now();
      const error = await expectCode(stamp(input, { text: T, limits: { maxObjects: 9_000_000 } }), 'LIMIT_EXCEEDED');
      expect(error.details).toMatchObject({ limit: 'maxObjects' });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    test('a reference just below the largest number readers accept adds no more than a low one, and the section lists only what is written', async () => {
      const low = await growth(make('/Extra 9 0 R'));
      const started = Date.now();
      const high = await growth(make('/Extra 8388000 0 R'), 9_000_000);
      expect(Date.now() - started).toBeLessThan(2000);
      // The same objects are written; only the longer numbers in their headers, references and subsections differ.
      expect(high.added - low.added).toBeLessThan(400);
      const tail = text(high.out).slice(text(high.out).lastIndexOf('\nxref'));
      expect(tail).toMatch(/\n8388001 \d+\r\n/);
      expect(tail).toContain('/Size 8388');
      expect((tail.match(/ n\r\n| f\r\n/g) ?? []).length).toBeLessThan(40);
      // Every reader reads the section with its gaps without a syntax error, and finds the stamp.
      for (const tool of availableReaders()) expect((await extractText(tool, high.out))[0], tool).toContain(T);
    });
  });
}
