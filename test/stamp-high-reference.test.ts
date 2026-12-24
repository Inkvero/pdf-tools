// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A reference to a very high object number must not make the update grow with that number: the new objects are
// numbered near the file's own, and the cross-reference section lists the numbers written, in subsections, in either form.

import { stamp } from '../src/index.ts';
import { ENTRIES_ONLY_KIND } from './support/repair-kinds.ts';
import { buildPdf, text } from './support/build.ts';
import { availableReaders, extractText } from './support/readers.ts';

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
    for (const high of [8388606, 8388000]) {
      test(`a reference to ${high} 0 R adds no more than a low one, and the section lists only what is written`, async () => {
        const low = await growth(make('/Extra 9 0 R'));
        const started = Date.now();
        const got = await growth(make(`/Extra ${high} 0 R`));
        expect(Date.now() - started).toBeLessThan(2000);
        // The same objects are written, numbered near the file's own: the high reference moves nothing.
        expect(Math.abs(got.added - low.added)).toBeLessThan(100);
        const tail = text(got.out).slice(text(got.out).lastIndexOf('\nxref'));
        expect(tail).not.toContain('/Size 8388');
        expect((tail.match(/ n\r\n| f\r\n/g) ?? []).length).toBeLessThan(40);
        for (const tool of availableReaders()) expect((await extractText(tool, got.out))[0], tool).toContain(T);
      });
    }
  });
}
