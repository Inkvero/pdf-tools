// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The limits of the merged file in merge() (maxMergedObjects, maxMergedBytes): after each input, the part of the
// file no later input can take away is counted (all but the PDF/A objects and /Lang); the whole file is checked once
// the inputs are all in. So merge() refuses a merge if and only if its finished file is over a limit, and a merger
// (createMerger) still counts its file as it stands.

import { createMerger, merge, PdfToolsError, type MergeOptions } from '../src/index.ts';
import { buildPdf, text } from './support/build.ts';
import { invoiceXmpPdfa } from './support/pdfa.ts';
import { shop } from './support/shop.ts';

/** The number of objects of a merged file: its trailer's /Size less one. */
const objectsOf = (bytes: Uint8Array): number => Number(/\/Size (\d+)/.exec(text(bytes).slice(text(bytes).lastIndexOf('trailer')))![1]) - 1;

/** A made-up shop's invoice of `pages` pages that claims PDF/A-2b, with a small output intent, and `/Lang` when given. */
function pdfaInvoice(title: string, pages = 1, lang?: string): Uint8Array {
  const kids = Array.from({ length: pages }, (_, i) => `${10 + 2 * i} 0 R`);
  const objects = [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R /Metadata 4 0 R /OutputIntents [5 0 R] ${lang === undefined ? '' : `/Lang (${lang})`} >>` },
    { num: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>` },
    { num: 4, dict: '/Type /Metadata /Subtype /XML', stream: new TextEncoder().encode(invoiceXmpPdfa('2', 'B')) },
    { num: 5, body: '<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB) /DestOutputProfile 6 0 R >>' },
    { num: 6, dict: '/N 3', stream: 'an RGB profile' },
  ];
  for (let i = 0; i < pages; i += 1) {
    objects.push({ num: 10 + 2 * i, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Contents ${11 + 2 * i} 0 R >>` });
    objects.push({ num: 11 + 2 * i, dict: '', stream: `0 0 1 rg 72 720 200 40 re f % ${title}, page ${i + 1}` });
  }
  return buildPdf({ objects });
}

/** A made-up shop's letter that claims nothing, with `/Lang` when given. */
const letter = (title: string, pages = 1, lang?: string): Uint8Array =>
  shop({ pages, catalog: lang === undefined ? '' : `/Lang (${lang})`, content: `BT /F1 12 Tf 72 760 Td (${title}) Tj ET\n` });

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** The error a call rejects with (it must reject). */
async function refusal(call: Promise<unknown>): Promise<PdfToolsError> {
  const e = await call.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(e).toBeInstanceOf(PdfToolsError);
  return e as PdfToolsError;
}

describe('the limits of the merged file in merge', () => {
  it('take merge([a PDF/A input, a plain input]) at the finished file\'s own size, and refuse it one under', async () => {
    const inputs = [pdfaInvoice('Invoice 8001'), letter('Letter 8002')];
    const finished = await merge(inputs);
    // The plain input breaks the claim: the first input's output intent and XMP are not in the finished file.
    expect(finished.pdfa).toBeNull();
    const size = finished.bytes.length;
    const objects = objectsOf(finished.bytes);
    // The file after the first input alone, with its PDF/A objects, is larger than the finished one.
    const first = createMerger();
    await first.add(inputs[0]);
    expect(first.size).toBeGreaterThan(size);
    const at = await merge(inputs, { limits: { maxMergedBytes: size, maxMergedObjects: objects } });
    expect(same(at.bytes, finished.bytes)).toBe(true);
    // One under: refused after the input that makes it certain, the last.
    expect((await refusal(merge(inputs, { limits: { maxMergedBytes: size - 1 } }))).details).toEqual({ limit: 'maxMergedBytes', value: size - 1, input: 1 });
    expect((await refusal(merge(inputs, { limits: { maxMergedObjects: objects - 1 } }))).details).toEqual({ limit: 'maxMergedObjects', value: objects - 1, input: 1 });
    // A merger counts its file as it stands: after the first input, with its PDF/A objects.
    const m = createMerger({ limits: { maxMergedBytes: size } });
    expect((await refusal(m.add(inputs[0]))).details).toEqual({ limit: 'maxMergedBytes', value: size });
  });

  it('check the finished file, PDF/A objects and /Lang included, once the inputs are all in, naming no input', async () => {
    for (const inputs of [
      [pdfaInvoice('Invoice 8011'), pdfaInvoice('Invoice 8012', 2)],
      [letter('Letter 8013', 1, 'en-GB'), letter('Letter 8014', 1, 'en-GB')],
    ]) {
      const finished = await merge(inputs);
      const size = finished.bytes.length;
      const objects = objectsOf(finished.bytes);
      expect(same((await merge(inputs, { limits: { maxMergedBytes: size, maxMergedObjects: objects } })).bytes, finished.bytes)).toBe(true);
      expect((await refusal(merge(inputs, { limits: { maxMergedBytes: size - 1 } }))).details).toEqual({ limit: 'maxMergedBytes', value: size - 1 });
      // The PDF/A objects are objects of the finished file too (/Lang is not an object).
      if (finished.pdfa !== null) expect((await refusal(merge(inputs, { limits: { maxMergedObjects: objects - 1 } }))).details).toEqual({ limit: 'maxMergedObjects', value: objects - 1 });
    }
  });

  it('still refuse during the work, at the input after which the file is over whatever comes later', async () => {
    const inputs = [letter('Letter 8021', 3), pdfaInvoice('Invoice 8022'), letter('Letter 8023')];
    const firstTwo = (await merge(inputs.slice(0, 2), { pdfa: 'drop' })).bytes.length;
    // Over the limit after the second input, whatever the third brings.
    const e = await refusal(merge(inputs, { limits: { maxMergedBytes: firstTwo - 1 } }));
    expect(e.details).toEqual({ limit: 'maxMergedBytes', value: firstTwo - 1, input: 1 });
  });

  it('refuse an input whose own objects are over maxMergedBytes as they are copied, with the details of any refusal for it', async () => {
    // An order form whose page reaches 40 stamps of about 8 KB each, all different: about 330 KB as merged.
    const stamps = Array.from({ length: 40 }, (_, i) => i);
    const order = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << ${stamps.map((i) => `/S${i} ${10 + i} 0 R`).join(' ')} >> >> /Contents 4 0 R >>` },
        { num: 4, dict: '', stream: 'q /S0 Do Q\n' },
        ...stamps.map((i) => ({ num: 10 + i, dict: '/Type /XObject /Subtype /Form /BBox [0 0 10 10]', stream: `% stamp ${i}\n${'0 0 1 rg 0 0 10 10 re f\n'.repeat(340)}` })),
      ],
    });
    const plain = letter('Letter 8031');
    const value = 100_000;
    const limits = { maxMergedBytes: value };
    expect((await refusal(merge([plain, order, plain], { limits }))).details).toEqual({ limit: 'maxMergedBytes', value, input: 1 });
    expect((await refusal(createMerger({ limits }).add(order))).details).toEqual({ limit: 'maxMergedBytes', value });
    expect((await refusal(merge([order], { limits }))).details).toEqual({ limit: 'maxMergedBytes', value, input: 0 });
    // Within the limit, the same inputs merge as before.
    const finished = await merge([plain, order, plain]);
    expect(same((await merge([plain, order, plain], { limits: { maxMergedBytes: finished.bytes.length } })).bytes, finished.bytes)).toBe(true);
  });

  it('refuse a merge if and only if its finished file is over a limit (random mixes of PDF/A, plain and /Lang inputs)', async () => {
    const langs = [undefined, 'en-GB', 'de-DE'];
    let cases = 0;
    const refused = { during: 0, end: 0 };
    for (const seed of [1, 2, 3, 4]) {
      const next = numbers(seed);
      for (let c = 0; c < 12; c += 1) {
        const count = 2 + Math.floor(next() * 4);
        const inputs: Uint8Array[] = [];
        for (let i = 0; i < count; i += 1) {
          const pages = 1 + Math.floor(next() * 3);
          const lang = langs[Math.floor(next() * langs.length)];
          const title = `Example Shop ${seed}-${c}-${i}`;
          inputs.push(next() < 0.6 ? pdfaInvoice(title, pages, lang) : letter(title, pages, lang));
        }
        const options: MergeOptions = { padToEven: next() < 0.5, pdfa: next() < 0.8 ? 'keep' : 'drop' };
        const finished = await merge(inputs, options);
        const size = finished.bytes.length;
        const objects = objectsOf(finished.bytes);
        const byteLimits = [size, size - 1, Math.floor(size * (0.5 + next() * 0.6))];
        const objectLimits = [objects, objects - 1, Math.floor(objects * (0.5 + next() * 0.6))];
        for (const [limit, value, over] of [
          ...byteLimits.map((v) => ['maxMergedBytes', v, size > v] as const),
          ...objectLimits.map((v) => ['maxMergedObjects', v, objects > v] as const),
        ]) {
          cases += 1;
          const call = merge(inputs, { ...options, limits: { [limit]: value } });
          if (!over) {
            expect(same((await call).bytes, finished.bytes)).toBe(true);
            continue;
          }
          const e = await refusal(call);
          expect(e.code).toBe('LIMIT_EXCEEDED');
          expect(e.details).toMatchObject({ limit, value });
          if (e.details.input === undefined) refused.end += 1;
          else refused.during += 1;
        }
      }
    }
    expect(cases).toBe(4 * 12 * 6);
    // Both kinds of refusal were met.
    expect(refused.during).toBeGreaterThan(10);
    expect(refused.end).toBeGreaterThan(10);
  });
});

/** A generator of numbers from a seed, the same for the same seed. */
function numbers(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = x;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
