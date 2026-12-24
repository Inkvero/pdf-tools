// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Which update the stamp writes: an ordinary one after a sound last cross-reference section, also for a file the
// reading repaired; the file again whole only when its sole damage is table entries that lead elsewhere; and
// DAMAGED for every other file readers repair each in its own way.

import { open, stamp } from '../src/index.ts';
import { READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { REPAIRED_DIFFERENTLY } from '../src/update.ts';
import { lastStartxref, text } from './support/build.ts';
import { availableReaders, extractText } from './support/readers.ts';
import { CONTENTS_LENGTH_INDIRECT, CONTENTS_LENGTH_WRONG, ENTRIES_ONLY_KIND, NOT_REPAIRED_BY_READING, REFUSED_REPAIR_KINDS, SOUND_REPAIR_KINDS, type RefusedRepairKind, type SoundRepairKind } from './support/repair-kinds.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';
const tailOf = (input: Uint8Array, out: Uint8Array): string => text(out.subarray(input.length));
const prevOf = (tail: string): number | undefined => {
  const m = /\/Prev (\d+)/.exec(tail);
  return m ? Number(m[1]) : undefined;
};

describe('a repaired file with a sound last section takes an ordinary update', () => {
  for (const kind of Object.keys(SOUND_REPAIR_KINDS) as SoundRepairKind[]) {
    test(kind, async () => {
      const input = SOUND_REPAIR_KINDS[kind]();
      const inspection = (await open(input, kind === 'encrypted-stream-length' ? { password: '' } : undefined)).inspect();
      expect(inspection.structure.repaired).toBe(!NOT_REPAIRED_BY_READING.has(kind));
      const { bytes } = await stamp(input, { text: T });
      expect(Buffer.from(bytes.subarray(0, input.length)).equals(Buffer.from(input))).toBe(true);
      const tail = tailOf(input, bytes);
      expect(prevOf(tail)).toBe(lastStartxref(input));
      // Only the stamp's objects and the page: no object of the input is written again but the page (3).
      const own = Math.max(...[...text(input).matchAll(/(\d+) 0 obj/g)].map((m) => Number(m[1])));
      const written = [...tail.matchAll(/(?:^|\n)(\d+) 0 obj\n/g)].map((m) => Number(m[1]));
      expect(written.filter((n) => n <= own)).toEqual([3]);
      for (const tool of availableReaders()) {
        const pages = await extractText(tool, bytes, true);
        expect(pages[0], `${tool}`).toContain(T);
      }
    });
  }
});

test('the producer forms passed for an ordinary update still leave the embedded files described as incomplete', async () => {
  for (const kind of ['subsection-header-spaces', 'xref-after-space', 'unused-entries-at-zero'] as const) {
    expect((await open(SOUND_REPAIR_KINDS[kind]())).readEmbeddedFiles().complete, kind).toBe(false);
  }
});

test('a file whose only damage is table entries that lead elsewhere is written again whole', async () => {
  const input = ENTRIES_ONLY_KIND();
  expect((await open(input)).inspect().structure.repaired).toBe(true);
  const { bytes } = await stamp(input, { text: T });
  const tail = tailOf(input, bytes);
  expect(prevOf(tail)).toBeUndefined();
  const written = new Set([...tail.matchAll(/(?:^|\n)(\d+) 0 obj\n/g)].map((m) => Number(m[1])));
  for (const n of [1, 2, 3, 4, 5, 6]) expect(written.has(n)).toBe(true);
  for (const tool of availableReaders()) {
    const pages = await extractText(tool, bytes);
    expect(pages[0], `${tool}`).toContain(T);
    expect(pages[0], `${tool}`).toContain('Page one');
  }
});

describe('every other file readers repair differently is DAMAGED', () => {
  for (const kind of Object.keys(REFUSED_REPAIR_KINDS) as RefusedRepairKind[]) {
    test(kind, async () => {
      const error = await expectCode(stamp(REFUSED_REPAIR_KINDS[kind](), { text: T }), 'DAMAGED');
      expect(error.details).toMatchObject({ reason: REPAIRED_DIFFERENTLY });
    });
  }
});

test('the reason is the documented text', () => {
  expect(REPAIRED_DIFFERENTLY).toBe('a file that readers repair differently');
});

test('page contents whose /Length is not the length of their data are read differently: DAMAGED', async () => {
  // pdf.js and MuPDF end the data at `endstream`, poppler reads the bytes /Length gives and on into what follows.
  const error = await expectCode(stamp(CONTENTS_LENGTH_WRONG(), { text: T }), 'DAMAGED');
  expect(error.details).toMatchObject({ reason: READ_DIFFERENTLY });
});

test('an indirect /Length that is the length of the data is stamped; one that is not is DAMAGED', async () => {
  const right = CONTENTS_LENGTH_INDIRECT(true);
  expect((await open(right)).inspect().structure.repaired).toBe(false);
  const { bytes } = await stamp(right, { text: T });
  expect(prevOf(tailOf(right, bytes))).toBe(lastStartxref(right));
  for (const tool of availableReaders()) expect((await extractText(tool, bytes))[0], tool).toContain(T);
  const wrong = await expectCode(stamp(CONTENTS_LENGTH_INDIRECT(false), { text: T }), 'DAMAGED');
  expect(wrong.details).toMatchObject({ reason: READ_DIFFERENTLY });
});
