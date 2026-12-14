// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Every loop `readPageImage` adds over something as large as the file makes it gives the event loop a turn and
// checks the time limit and the abort inside itself: the survey of the definitions, the way from the catalog
// down a deep page tree, the scan of the page's content, and a long chain of image filters. Each is driven by
// hand to its first turn inside the loop, then stopped, by an abort or by the time limit: the reading must end
// at the next check, still inside that loop. A loop that gives no turn fails ("no turn inside"), and one that
// gives turns without checking fails too (the next step does not throw). No time is measured.

import { PdfToolsError } from '../src/index.ts';
import { readPageImageArguments } from '../src/options.ts';
import { PageReading, readImagePage } from '../src/page-image.ts';
import { Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';

/** Where the reading is: the loop it is in, or `after <loop>` once it has left it. */
const where = vi.hoisted(() => ({ phase: 'before' }));

vi.mock('../src/document.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/document.ts')>();
  return {
    ...actual,
    surveyDefinitions: function* (...args: Parameters<typeof actual.surveyDefinitions>) {
      where.phase = 'survey';
      const value = yield* actual.surveyDefinitions(...args);
      where.phase = 'after survey';
      return value;
    },
  };
});

type Steps = (...args: unknown[]) => Generator<void, unknown, void>;
const methods = PageReading.prototype as unknown as Record<string, Steps>;
for (const name of ['way', 'content', 'image']) {
  const original = methods[name]!;
  methods[name] = function* (this: unknown, ...args: unknown[]) {
    where.phase = name;
    const value = yield* original.apply(this, args);
    where.phase = `after ${name}`;
    return value;
  };
}

// ---- the files ----

/**
 * The image is never decoded: only its markers up to the scan header are read, with a frame header that says
 * 4 x 4 samples of 8 bits, one component.
 */
const IMAGE_DATA = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 4, 0, 4, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0xff, 0xd9]);
const image = (num: number, filter = '/DCTDecode'): PdfObject => ({
  num,
  dict: `/Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter ${filter}`,
  stream: IMAGE_DATA,
});
const DRAW = 'q 100 0 0 100 0 0 cm /Im0 Do Q\n';
const page = (parent: number, imageNum: number, contentNum: number): string =>
  `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /Im0 ${imageNum} 0 R >> >> /Contents ${contentNum} 0 R >>`;

/** One page; `extra` objects that nothing refers to; the content and the image's filter as given. */
function onePage(parts: { content?: string; filter?: string; extra?: number } = {}): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: page(2, 4, 5) },
    image(4, parts.filter),
    { num: 5, dict: '', stream: parts.content ?? DRAW },
  ];
  for (let i = 0; i < (parts.extra ?? 0); i += 1) objects.push({ num: 6 + i, body: '<< /Note 1 >>' });
  return buildPdf({ objects });
}

/** The page at the bottom of `depth` page tree nodes, each the only kid of the one above. */
function deepTree(depth: number): Uint8Array {
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }];
  for (let i = 0; i < depth; i += 1) {
    const num = 2 + i;
    objects.push({ num, body: `<< /Type /Pages ${i === 0 ? '' : `/Parent ${num - 1} 0 R `}/Kids [${num + 1} 0 R] /Count 1 >>` });
  }
  const leaf = 2 + depth;
  objects.push({ num: leaf, body: page(leaf - 1, leaf + 1, leaf + 2) }, image(leaf + 1), { num: leaf + 2, dict: '', stream: DRAW });
  return buildPdf({ objects });
}

const ACCEPTED = { ok: true, pageIndex: 0, rotate: 0, image: { width: 4, height: 4, components: 1, colorSpace: 'DeviceGray', filter: 'DCTDecode', data: IMAGE_DATA }, mask: null };

const LOOPS: { loop: string; what: string; file: () => Uint8Array; result: unknown }[] = [
  { loop: 'survey', what: 'the survey of 30,000 definitions', file: () => onePage({ extra: 30_000 }), result: ACCEPTED },
  { loop: 'way', what: 'the way down a page tree 3,000 nodes deep', file: () => deepTree(3_000), result: ACCEPTED },
  { loop: 'content', what: 'the scan of 60,000 bytes of comments and white space', file: () => onePage({ content: `%${'x'.repeat(30_000)}\n${' '.repeat(30_000)}${DRAW}` }), result: ACCEPTED },
  { loop: 'content', what: 'the scan of 12,000 operands', file: () => onePage({ content: `${'1 '.repeat(12_000)}${DRAW}` }), result: { ok: false, pageIndex: 0, reason: 'OTHER_CONTENT', detail: 'operators' } },
  { loop: 'image', what: 'a chain of 50,000 image filters', file: () => onePage({ filter: `[${'/A85 '.repeat(50_000)}]` }), result: { ok: false, pageIndex: 0, reason: 'UNSUPPORTED_FILTER', detail: 'other' } },
];

/** The reading of `bytes`, driven to its first turn inside `loop`. */
function driveInto(bytes: Uint8Array, loop: string, signal?: AbortSignal): Generator<void, unknown, void> {
  const snapshot = readPageImageArguments(bytes, signal ? { signal } : undefined);
  const steps = readImagePage(snapshot, new Work(snapshot.limits, snapshot.signal));
  where.phase = 'before';
  for (;;) {
    if (steps.next().done) throw new Error(`no turn inside ${loop}: the reading ended (${where.phase})`);
    if (where.phase === loop) return steps;
    if (where.phase === `after ${loop}`) throw new Error(`no turn inside ${loop}`);
  }
}

const thrownBy = (steps: Generator<void, unknown, void>): unknown => {
  try {
    const step = steps.next();
    return step.done ? 'the reading ended' : 'one more turn, no check';
  } catch (error) {
    return error;
  }
};

describe('readPageImage can be stopped inside its loops', () => {
  for (const { loop, what, file, result } of LOOPS) {
    describe(what, () => {
      const bytes = file();

      it('is read to the end when nothing stops it', () => {
        const snapshot = readPageImageArguments(bytes, undefined);
        const steps = readImagePage(snapshot, new Work(snapshot.limits, snapshot.signal));
        where.phase = 'before';
        let turns = 0;
        let inside = 0;
        for (;;) {
          const step = steps.next();
          if (step.done) {
            expect(step.value).toEqual(result);
            break;
          }
          turns += 1;
          if (where.phase === loop) inside += 1;
        }
        expect(turns).toBeGreaterThan(0);
        // More than one turn inside the loop: a stop after the first still finds the reading in it.
        expect(inside).toBeGreaterThan(1);
      });

      it('ends at the next check inside the loop after an abort', () => {
        const controller = new AbortController();
        const steps = driveInto(bytes, loop, controller.signal);
        controller.abort();
        const error = thrownBy(steps);
        expect(error).toBeInstanceOf(PdfToolsError);
        expect((error as PdfToolsError).code).toBe('ABORTED');
        expect(where.phase).toBe(loop);
      });

      it('ends at the next check inside the loop when the time limit has passed', () => {
        const steps = driveInto(bytes, loop);
        const real = performance.now();
        const clock = vi.spyOn(performance, 'now').mockReturnValue(real + 1e9);
        try {
          const error = thrownBy(steps);
          expect(error).toBeInstanceOf(PdfToolsError);
          expect((error as PdfToolsError).code).toBe('TIMEOUT');
          expect(where.phase).toBe(loop);
        } finally {
          clock.mockRestore();
        }
      });
    });
  }
});
