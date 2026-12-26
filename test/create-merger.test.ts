// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// createMerger(): inputs added one at a time and taken out again. After any sequence of adds and removes, the file is
// byte for byte the one a merger that only ever had the inputs present writes (with the same claim and report), and
// `size` is its exact length; a stream only a removed input had is not in it. A call that fails leaves the merger as
// it was; the limits of the merged file count the inputs present; one call at a time; and merge() gives what a merger
// fed the same inputs gives. The inputs are made in code (test/support).

import { createMerger, merge, type Merger, type MergeOptions, type MergeResult } from '../src/index.ts';
import { PdfDict, PdfKeyword, PdfName, PdfRef, PdfString } from '../src/values.ts';
import { buildPdf, doc, flate, text } from './support/build.ts';
import { attachmentDoc } from './support/attachments.ts';
import { letter, logo, readBack } from './support/letters.ts';
import { pdfaInvoice, rgbProfile, type PdfaInvoiceOptions } from './support/pdfa.ts';
import { LETTER, pageNum, shop } from './support/shop.ts';
import { abortAfter, countReads, withStillClock } from './support/still-clock.ts';
import { expectCode, hasTool, runOn } from './support/tools.ts';

type MergerOptions = Omit<MergeOptions, 'signal' | 'timeoutMs'>;

const CLAIM = { part: 2, conformance: 'B' };
const bytesOf = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const contains = (haystack: Uint8Array, needle: Uint8Array): boolean => Buffer.from(haystack).indexOf(Buffer.from(needle)) >= 0;

// A made-up shop's letters: three share its logo, two have fonts of their own.
const SHOP_LOGO = logo(21);
const A = letter({ title: 'Invoice 8001 from Example Shop', pages: 3, picture: SHOP_LOGO });
const B = letter({ title: 'Letter to a customer', pages: 2 });
const C = letter({ title: 'Invoice 8002 from Example Shop', pages: 1, picture: SHOP_LOGO, fontProgram: bytesOf('a font program of Example Shop Sans') });
const D = letter({ title: 'Order 8003', pages: 2, picture: logo(22), fontProgram: bytesOf('a font program of Example Shop Serif') });
// A statement whose picture and font no other input has.
const ONLY_LOGO = logo(23);
const ONLY_FONT = bytesOf('a font program used by one statement only');
const ONLY = letter({ title: 'Statement 8100', pages: 2, picture: ONLY_LOGO, fontProgram: ONLY_FONT });
// A price list whose page reaches 2,000 objects of its own, with the shop's logo and font as the letters have them.
const PRICES = buildPdf({
  objects: [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [10 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Font << /F1 4 0 R >> /XObject << /Logo 7 0 R >> /Properties << /Rows 9 0 R >> /ProcSet [/PDF /Text /ImageC] >>' },
    { num: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
    { num: 7, dict: '/Type /XObject /Subtype /Image /Width 4 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms 8 0 R', stream: flate(SHOP_LOGO) },
    { num: 8, body: '<< /Predictor 1 /Colors 3 /Columns 4 /BitsPerComponent 8 >>' },
    { num: 9, body: `[${Array.from({ length: 2_000 }, (_, i) => `${100 + i} 0 R`).join(' ')}]` },
    { num: 10, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources 3 0 R /Contents 11 0 R >>' },
    { num: 11, dict: '', stream: 'q 120 0 0 60 400 740 cm /Logo Do Q\nBT /F1 14 Tf 72 760 Td (Price list of Example Shop) Tj ET\n' },
    ...Array.from({ length: 2_000 }, (_, i) => ({ num: 100 + i, body: `<< /Item ${i} /Price ${(i % 97) + 1} >>` })),
  ],
});

// Invoices that claim PDF/A-2, and inputs that break the claim one way each.
const invoice = (title: string, o: PdfaInvoiceOptions = {}): Uint8Array => pdfaInvoice({ title, ...o });
const GOOD = [invoice('Invoice 2001'), invoice('Invoice 2002', { conformance: 'U', pages: 2 }), invoice('Invoice 2003', { conformance: 'A', pages: 3 })];
const NO_CLAIM = invoice('Invoice 2101', { part: null });
const OTHER_PROFILE = invoice('Invoice 2102', { profile: rgbProfile(1) });
const PDF_2 = invoice('Invoice 2103', { version: '2.0' });
/** An invoice whose pages use the profile of its output intent. */
const SHARED_PROFILE = invoice('Invoice 2104', { resources: '/ColorSpace << /CS0 [/ICCBased 7 0 R] >>' });
const lang = (code: string | null, title: string): Uint8Array => invoice(title, { catalog: code === null ? '' : `/Lang (${code})` });

/** A step: an input to add, or the place (counted from 0 among the adds) of the add whose input is taken out. */
type Step = Uint8Array | number;

/** The result of a merger that only ever had `inputs`, in order. */
async function never(inputs: Uint8Array[], options?: MergerOptions): Promise<MergeResult> {
  const m = createMerger(options);
  for (const input of inputs) await m.add(input);
  return m.finish();
}

/** Runs `steps` on a new merger; returns it, with the ids its adds gave, in order. */
async function run(steps: Step[], options?: MergerOptions): Promise<{ m: Merger; ids: number[] }> {
  const m = createMerger(options);
  const ids: number[] = [];
  for (const step of steps) {
    if (typeof step === 'number') m.remove(ids[step]);
    else ids.push((await m.add(step)).id);
  }
  return { m, ids };
}

/** The pages of a merged file, from its report. */
const pagesOf = (result: MergeResult): number => result.report.inputs.reduce((n, r) => n + r.pages + (r.padded ? 1 : 0), 0);

function expectSame(actual: MergeResult, expected: MergeResult, at: string): void {
  expect(Buffer.from(actual.bytes).equals(Buffer.from(expected.bytes)), `${at}: the bytes`).toBe(true);
  expect(actual.pdfa, at).toEqual(expected.pdfa);
  expect(actual.report, at).toEqual(expected.report);
}

/**
 * Runs `steps` and checks after each: `size` and `pages` are those of the file a merger that only ever had the inputs
 * present writes, and the same steps on a new merger, finished there, write that file. Returns the file the merger
 * gives at the end.
 */
async function check(steps: Step[], options?: MergerOptions): Promise<MergeResult> {
  const m = createMerger(options);
  const added: { id: number; input: Uint8Array; present: boolean }[] = [];
  const present = (): Uint8Array[] => added.filter((a) => a.present).map((a) => a.input);
  for (let s = 0; s < steps.length; s += 1) {
    const step = steps[s];
    if (typeof step === 'number') {
      expect(m.remove(added[step].id)).toBeUndefined();
      added[step].present = false;
    } else {
      added.push({ id: (await m.add(step)).id, input: step, present: true });
    }
    const at = `after step ${s + 1} of ${steps.length}`;
    const inputs = present();
    if (inputs.length === 0) {
      expect(m.size, at).toBe(0);
      expect(m.pages, at).toBe(0);
      continue;
    }
    const expected = await never(inputs, options);
    expect(m.size, `${at}: size`).toBe(expected.bytes.length);
    expect(m.pages, `${at}: pages`).toBe(pagesOf(expected));
    const { m: again } = await run(steps.slice(0, s + 1), options);
    expectSame(await again.finish(), expected, at);
  }
  const result = await m.finish();
  expect(result.bytes.length).toBe(m.size);
  expectSame(result, await never(present(), options), 'at the end');
  return result;
}

/** A generator of numbers from a seed, the same for the same seed. */
function numbers(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('createMerger: an input taken out', () => {
  it('leaves the file of a merger that never had it: the first input, a middle one, the last one', async () => {
    for (const padToEven of [false, true]) {
      await check([A, B, C, D, 0], { padToEven });
      await check([A, B, C, D, 1], { padToEven });
      await check([A, B, C, D, 3], { padToEven });
    }
  });

  it('keeps a picture shared with others once, numbered where the next input that has it reaches it', async () => {
    // A kept the shop's logo first; C has it too, B not: once A is out, the logo is numbered where C reaches it.
    const result = await check([A, B, C, 0]);
    expect(contains(result.bytes, flate(SHOP_LOGO))).toBe(true);
    expect(text(result.bytes).split('/Subtype/Image').length - 1).toBe(1);
    // Taken out the other way round, and both: then the logo is gone.
    await check([A, B, C, 2]);
    expect(contains((await check([A, B, C, 0, 2])).bytes, flate(SHOP_LOGO))).toBe(false);
    await check([C, A, D, A, 0, 3]);
  });

  it('still finds what the inputs present share after one with more objects than all of them is taken out, or one with fewer', async () => {
    // PRICES has far more objects than A: taken out beside it, the objects it shares with A (the logo, the font) stay,
    // and C, added after, is found to share them; PRICES added again keeps its own objects anew.
    await check([PRICES, A, 0, C]);
    await check([PRICES, A, 0, PRICES]);
    await check([PRICES, A, C, 0, 1, PRICES, A]);
    // A has far fewer: taken out beside PRICES and C, and added again.
    await check([A, PRICES, C, 0, A]);
    await check([A, PRICES, 1, PRICES, 0, C], { padToEven: true });
    // The profile of the first invoice's output intent, which the file carries, is also what the second's first page and
    // its picture use: once the second is out, only the intent holds it; added again (its numbers passing 100), its pages
    // refer to it as before.
    const picture = invoice('Invoice 2202', {
      pages: 60,
      resources: '/ColorSpace << /CS0 [/ICCBased 7 0 R] >> /XObject << /Im0 50 0 R >>',
      objects: [{ num: 50, dict: '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace [/ICCBased 7 0 R] /BitsPerComponent 8', stream: '\x80\x80\x80' }],
    });
    await check([GOOD[0], picture, 1, picture]);
  });

  it('leaves out every stream only that input had', async () => {
    const { m } = await run([A, ONLY, C]);
    const kept = await m.finish();
    for (const needle of [ONLY_FONT, flate(ONLY_LOGO), bytesOf('Statement 8100')]) expect(contains(kept.bytes, needle)).toBe(true);
    const result = await check([A, ONLY, C, 1]);
    for (const needle of [ONLY_FONT, flate(ONLY_LOGO), bytesOf('Statement 8100')]) expect(contains(result.bytes, needle)).toBe(false);
    // What the others share with it stays.
    expect(contains(result.bytes, flate(SHOP_LOGO))).toBe(true);
    if (hasTool('qpdf')) expect(runOn('qpdf', (f) => ['--check', f], result.bytes)).toContain('No syntax or stream encoding errors found');
  });

  it('gives the PDF/A-2b claim back when the only input that breaks it is taken out', async () => {
    for (const [breaker, reason] of [
      [NO_CLAIM, 'no-claim'],
      [OTHER_PROFILE, 'other-profile'],
      [PDF_2, 'pdf-2.0'],
    ] as const) {
      const { m } = await run([GOOD[0], breaker, GOOD[1]]);
      const before = await m.finish();
      expect(before.pdfa).toBeNull();
      expect(before.report).toMatchObject({ pdfaReason: reason, pdfaInput: 1 });
      const after = await check([GOOD[0], breaker, GOOD[1], 1]);
      expect(after.pdfa).toEqual(CLAIM);
      expect(after.report).toMatchObject({ pdfaReason: null, pdfaInput: null });
    }
    // The first input breaks it: once it is out, the next input's output intent is carried.
    expect((await check([OTHER_PROFILE, GOOD[0], GOOD[1], 0])).pdfa).toEqual(CLAIM);
    // The claim goes with an input that breaks it, and comes back when it goes.
    expect((await check([GOOD[0], GOOD[1], NO_CLAIM, 2, GOOD[2]])).pdfa).toEqual(CLAIM);
    // Out, it names the input that breaks it among those present.
    expect((await check([GOOD[0], GOOD[1], NO_CLAIM, 0])).report).toMatchObject({ pdfaReason: 'no-claim', pdfaInput: 1 });
  });

  it('carries the output intent of the input that comes first once the first is out, also where pages use its profile', async () => {
    // The pages of SHARED_PROFILE reach the profile that the first input's output intent alone reaches.
    for (const steps of [
      [GOOD[0], SHARED_PROFILE, GOOD[1], 0],
      [GOOD[0], SHARED_PROFILE, GOOD[1], 1],
      [SHARED_PROFILE, GOOD[0], 0],
      [SHARED_PROFILE, GOOD[0], SHARED_PROFILE, 0, 2, GOOD[1]],
    ]) {
      const result = await check(steps, { padToEven: true });
      expect(result.pdfa).toEqual(CLAIM);
      const back = await readBack(result.bytes);
      expect([...back.objects.values()].filter((v) => v instanceof PdfDict && v.stream && v.get('N') === 3)).toHaveLength(1);
    }
  });

  it('carries /Lang again when the only input with another one is taken out', async () => {
    const languageOf = async (result: MergeResult): Promise<string | null> => {
      const value = (await readBack(result.bytes)).catalog.get('Lang');
      return value instanceof PdfString ? Buffer.from(value.bytes()).toString('latin1') : null;
    };
    const gb = lang('en-GB', 'Invoice 2201');
    const result = await check([gb, lang('en-US', 'Invoice 2202'), lang('en-GB', 'Invoice 2203'), 1]);
    expect(await languageOf(result)).toBe('en-GB');
    expect(result.report.inputs.map((r) => r.dropped.map((d) => d.kind))).toEqual([['metadata'], ['metadata']]);
    expect(await languageOf(await check([gb, lang(null, 'Invoice 2204'), 1]))).toBe('en-GB');
    expect(await languageOf(await check([gb, lang(null, 'Invoice 2205'), 0]))).toBeNull();
  });

  it('takes every input out, and new ones after', async () => {
    await check([A, B, 0, 1, C, D], { padToEven: true });
    const m = createMerger({ padToEven: true });
    const { id: a } = await m.add(A);
    const { id: b } = await m.add(GOOD[0]);
    m.remove(b);
    m.remove(a);
    expect(m.size).toBe(0);
    expect(m.pages).toBe(0);
    // With no input there is no file to write; the merger takes more inputs.
    await expectCode(m.finish(), 'INVALID_ARGUMENT');
    await m.add(GOOD[1]);
    await m.add(GOOD[2]);
    expectSame(await m.finish(), await never([GOOD[1], GOOD[2]], { padToEven: true }), 'after every input was out');
  });

  it('takes more inputs after one is taken out', async () => {
    await check([A, B, C, 1, D, A]);
    await check([GOOD[0], ONLY, GOOD[1], 1, GOOD[2], 0, SHARED_PROFILE], { padToEven: true });
  });

  it('numbers the file right where its numbers pass 10, 100 and 1,000, also inside an input', async () => {
    const statement = letter({ title: 'Statement', pages: 60, picture: SHOP_LOGO });
    const annual = letter({ title: 'Annual statement', pages: 480 });
    await check([A, statement, B, annual, C, 0, 2, D], { padToEven: true });
    await check([annual, A, statement, 0, annual, 1]);
  }, 60_000);

  it('follows random sequences of adds and removes', async () => {
    const pool = [A, B, C, D, ONLY, GOOD[0], GOOD[1], GOOD[2], NO_CLAIM, SHARED_PROFILE, lang('en-GB', 'Invoice 2301'), lang('en-GB', 'Invoice 2302'), letter({ title: 'Statement', pages: 40, picture: SHOP_LOGO })];
    for (const seed of [1, 2, 3, 4]) {
      const next = numbers(seed);
      const steps: Step[] = [];
      const present: number[] = [];
      let adds = 0;
      for (let s = 0; s < 14; s += 1) {
        if (present.length === 0 || next() < 0.6) {
          steps.push(pool[Math.floor(next() * pool.length)]);
          present.push(adds++);
        } else {
          steps.push(present.splice(Math.floor(next() * present.length), 1)[0]);
        }
      }
      // (A file needs an input.)
      if (present.length === 0) steps.push(pool[0]);
      await check(steps, { padToEven: seed % 2 === 0, pdfa: seed === 3 ? 'drop' : 'keep' });
    }
  }, 60_000);
});

describe('createMerger: a call that fails leaves the merger as it was', () => {
  it('after an add refused, for any reason', async () => {
    const m = createMerger({ limits: { maxPages: 3 } });
    const ids = [(await m.add(A)).id, (await m.add(B)).id, (await m.add(C)).id];
    m.remove(ids[1]);
    const { size, pages } = m;
    for (const [promise, code] of [
      [() => m.add(doc({ encrypt: { user: '', owner: 'shop owner' } })), 'ENCRYPTED'],
      [() => m.add(bytesOf('%PDF-1.7\n1 0 obj\n<< /Type /Font >>\nendobj\n')), 'DAMAGED'],
      [() => m.add(bytesOf('not a document')), 'NOT_PDF'],
      [() => m.add(shop({ objects: [{ num: 10, body: '<< /S /JavaScript /JS (app.alert\\(1\\)) >>' }] })), 'NOT_MERGEABLE'],
      [() => m.add(letter({ title: 'Statement', pages: 4 })), 'LIMIT_EXCEEDED'],
      [() => m.add('a letter' as unknown as Uint8Array), 'INVALID_ARGUMENT'],
      [() => m.add(A, { timeoutMs: 0 }), 'INVALID_ARGUMENT'],
    ] as const) {
      await expectCode(promise(), code);
      expect(m.size).toBe(size);
      expect(m.pages).toBe(pages);
    }
    await m.add(D);
    expectSame(await m.finish(), await never([A, C, D]), 'after the refusals');
  });

  it('after an add stopped by its time limit', async () => {
    const big = letter({ title: 'Statement', pages: 1500 });
    let stopped = 0;
    for (const timeoutMs of [1, 2, 3]) {
      const { m } = await run([A, B, 0]);
      const { size, pages } = m;
      try {
        await m.add(big, { timeoutMs });
        continue;
      } catch (error) {
        expect((error as { code?: string }).code).toBe('TIMEOUT');
        stopped += 1;
      }
      expect(m.size).toBe(size);
      expect(m.pages).toBe(pages);
      await m.add(C);
      expectSame(await m.finish(), await never([B, C]), `after a time limit of ${timeoutMs} ms`);
    }
    expect(stopped).toBeGreaterThan(0);
  });

  it('after an add stopped by its signal at any of its checks', async () => {
    const middle = letter({ title: 'Invoice 8201', pages: 3, picture: SHOP_LOGO, fontProgram: new Uint8Array(70_000).fill(3) });
    const expected = await never([A, D], { padToEven: true });
    // How many times the add looks at its signal, all the way through, on a merger with the same history, with the clock held:
    // the signal is then read only at the library's fixed checks, the same on every machine.
    const total = await countReads(async (signal) => {
      await (await run([A, C, 1], { padToEven: true })).m.add(middle, { signal });
    });
    // The floor: 54 reads of this add, counted on releases 0.7.1 and 0.8.0 with the clock held, by a signal that counts its reads (the
    // same 54 on both counts of the run). It is the whole count: a run of fewer reads cannot show a check that is missing, so a
    // library that makes fewer checks fails here. A change that adds or removes a check updates this number on purpose.
    expect(total).toBeGreaterThanOrEqual(54);
    await withStillClock(async () => {
      for (let n = 0; n < total; n += 1) {
        // A merger that had an input taken out before.
        const { m } = await run([A, C, 1], { padToEven: true });
        const { size, pages } = m;
        await expectCode(m.add(middle, { signal: abortAfter(n).signal }), 'ABORTED');
        expect(m.size).toBe(size);
        expect(m.pages).toBe(pages);
        await m.add(D);
        expectSame(await m.finish(), expected, `stopped at check ${n + 1} of ${total}`);
      }
    });
  });

  it('after a finish stopped by its signal', async () => {
    const { m } = await run([A, B, C, 1]);
    const total = await countReads(async (signal) => {
      const { m: probe } = await run([A, B, C, 1]);
      await probe.finish({ signal });
    });
    // The floor: 41 reads of this finish, counted on releases 0.7.1 and 0.8.0 with the clock held, by a signal that counts its reads (the
    // same 41 on both counts of the run). It is the whole count: a run of fewer reads cannot show a check that is missing, so a
    // library that makes fewer checks fails here. A change that adds or removes a check updates this number on purpose.
    expect(total).toBeGreaterThanOrEqual(41);
    const { size } = m;
    await withStillClock(async () => {
      for (let n = 0; n < total; n += 1) {
        await expectCode(m.finish({ signal: abortAfter(n).signal }), 'ABORTED');
        expect(m.size).toBe(size);
      }
    });
    expectSame(await m.finish(), await never([A, C]), 'after the stopped finishes');
  });
});

describe('createMerger: the limits of the merged file, for the inputs present', () => {
  const objectsOf = (bytes: Uint8Array): number => Number(/\/Size (\d+)/.exec(text(bytes).slice(text(bytes).lastIndexOf('trailer')))![1]) - 1;

  it('maxInputs', async () => {
    const m = createMerger({ limits: { maxInputs: 2 } });
    const { id } = await m.add(A);
    await m.add(B);
    const { size } = m;
    const e = await expectCode(m.add(C), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxInputs', value: 2 });
    expect(m.size).toBe(size);
    m.remove(id);
    await m.add(C);
    expectSame(await m.finish(), await never([B, C]), 'maxInputs');
  });

  it('maxMergedPages, blank pages included', async () => {
    const one = letter({ title: 'Order 8301', pages: 1 });
    const two = letter({ title: 'Order 8302', pages: 2 });
    const at = createMerger({ padToEven: true, limits: { maxMergedPages: 4 } });
    await at.add(one);
    await at.add(two);
    expect(at.pages).toBe(4);
    const over = createMerger({ padToEven: true, limits: { maxMergedPages: 3 } });
    const { id } = await over.add(one);
    const { size, pages } = over;
    const e = await expectCode(over.add(two), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedPages', value: 3 });
    expect([over.size, over.pages]).toEqual([size, pages]);
    over.remove(id);
    await over.add(two);
    expect(over.pages).toBe(2);
  });

  it('maxMergedObjects, the catalog and the page tree included', async () => {
    const objects = objectsOf((await never([A, B, C])).bytes);
    const at = createMerger({ limits: { maxMergedObjects: objects } });
    for (const input of [A, B, C]) await at.add(input);
    expect(objectsOf((await at.finish()).bytes)).toBe(objects);
    const { m: over } = await run([A, B], { limits: { maxMergedObjects: objects - 1 } });
    const { size } = over;
    const e = await expectCode(over.add(C), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedObjects', value: objects - 1 });
    expect(over.size).toBe(size);
    // With B out, C fits.
    over.remove(1);
    await over.add(C);
    expectSame(await over.finish(), await never([A, C]), 'maxMergedObjects');
  });

  it('maxMergedBytes, with the exact length before the input is kept', async () => {
    const length = (await never([A, B, C], { padToEven: true })).bytes.length;
    const { m: at } = await run([A, B, C], { padToEven: true, limits: { maxMergedBytes: length } });
    expect(at.size).toBe(length);
    expect((await at.finish()).bytes.length).toBe(length);
    const { m: over } = await run([A, B], { padToEven: true, limits: { maxMergedBytes: length - 1 } });
    const { size } = over;
    const e = await expectCode(over.add(C), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedBytes', value: length - 1 });
    expect(over.size).toBe(size);
    over.remove(1);
    await over.add(C);
    expect(over.size).toBe((await never([A, C], { padToEven: true })).bytes.length);
  });
});

describe('createMerger: its calls', () => {
  const invalid = (call: () => unknown, path: string): void => {
    let error: unknown;
    try {
      call();
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', details: { path } });
  };

  it('checks its options as merge checks them, and throws', () => {
    invalid(() => createMerger('pad' as never), 'options');
    invalid(() => createMerger({ colour: true } as never), 'options.colour');
    invalid(() => createMerger({ padToEven: 'yes' } as never), 'options.padToEven');
    invalid(() => createMerger({ pdfa: 'A' } as never), 'options.pdfa');
    invalid(() => createMerger({ limits: { maxSheets: 1 } as never }), 'options.limits.maxSheets');
    invalid(() => createMerger({ limits: { maxMergedPages: -1 } }), 'options.limits.maxMergedPages');
    invalid(() => createMerger({ limits: { timeoutMs: 0 } }), 'options.limits.timeoutMs');
    // The signal and the time limit are those of each call.
    invalid(() => createMerger({ signal: new AbortController().signal } as never), 'options.signal');
    invalid(() => createMerger({ timeoutMs: 100 } as never), 'options.timeoutMs');
    expect(createMerger({ padToEven: true, pdfa: 'drop', limits: { maxPages: 10, maxInputs: 3 } }).size).toBe(0);
  });

  it('checks the options of each call', async () => {
    const m = createMerger();
    await expect(m.add(A, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { path: 'options.timeoutMs' } });
    await expect(m.add(A, { signal: {} as AbortSignal })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { path: 'options.signal' } });
    await expect(m.add(A, 'soon' as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { path: 'options' } });
    const aborted = new AbortController();
    aborted.abort();
    await expectCode(m.add(A, { signal: aborted.signal }), 'ABORTED');
    await m.add(A);
    await expect(m.finish({ timeoutMs: 1.5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { path: 'options.timeoutMs' } });
    await expectCode(m.finish({ signal: aborted.signal }), 'ABORTED');
    expect(m.pages).toBe(3);
  });

  it('refuses a call while another runs, and gives the state before it meanwhile', async () => {
    const m = createMerger();
    const { id } = await m.add(A);
    const { size } = m;
    const running = m.add(B);
    expect(m.size).toBe(size);
    await expect(m.add(C)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { path: 'merger' } });
    await expectCode(m.finish(), 'INVALID_ARGUMENT');
    invalid(() => m.remove(id), 'merger');
    await running;
    const finishing = m.finish();
    await expectCode(m.add(C), 'INVALID_ARGUMENT');
    invalid(() => m.remove(id), 'merger');
    await expectCode(m.finish(), 'INVALID_ARGUMENT');
    expectSame(await finishing, await never([A, B]), 'the call that ran');
  });

  it('refuses every call after finish, and keeps the size and pages of the file it gave', async () => {
    const { m, ids } = await run([A, B, C, 1], { padToEven: true });
    const result = await m.finish();
    await expectCode(m.add(D), 'INVALID_ARGUMENT');
    await expectCode(m.finish(), 'INVALID_ARGUMENT');
    invalid(() => m.remove(ids[0]), 'merger');
    expect(m.size).toBe(result.bytes.length);
    expect(m.pages).toBe(pagesOf(result));
  });

  it('refuses an id it does not hold, and one taken out already', async () => {
    const { m, ids } = await run([A, B]);
    const { size } = m;
    for (const id of [2, -1, 0.5, Number.NaN, '0' as unknown as number, undefined as unknown as number]) invalid(() => m.remove(id), 'id');
    expect(m.size).toBe(size);
    m.remove(ids[0]);
    invalid(() => m.remove(ids[0]), 'id');
    expectSame(await m.finish(), await never([B]), 'after the refused removes');
  });

  it('never gives an id twice', async () => {
    const m = createMerger();
    const a = await m.add(A);
    const b = await m.add(B);
    m.remove(b.id);
    const c = await m.add(C);
    m.remove(a.id);
    m.remove(c.id);
    const d = await m.add(D);
    expect([a, b, c, d]).toEqual([
      { id: 0, pages: 3, padded: false },
      { id: 1, pages: 2, padded: false },
      { id: 2, pages: 1, padded: false },
      { id: 3, pages: 2, padded: false },
    ]);
    invalid(() => m.remove(a.id), 'id');
  });

  it('writes one input as a merged file of one input: only merge gives it back as it was', async () => {
    const m = createMerger({ padToEven: true });
    expect(await m.add(C)).toEqual({ id: 0, pages: 1, padded: true });
    const result = await m.finish();
    expect(Buffer.from(result.bytes).equals(Buffer.from(C))).toBe(false);
    expect(result.report.inputs).toEqual([{ pages: 1, padded: true, unchanged: false, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] }]);
    expect((await readBack(result.bytes)).pages).toHaveLength(2);
    expect(Buffer.from((await merge([C], { padToEven: true })).bytes).equals(Buffer.from(C))).toBe(true);
    // One PDF/A input: the merged file claims PDF/A-2b.
    const pdfa = createMerger();
    await pdfa.add(GOOD[0]);
    expect((await pdfa.finish()).pdfa).toEqual(CLAIM);
  });
});

describe('merge and createMerger', () => {
  it('give the same file, claim and report for the same inputs', async () => {
    const terms = attachmentDoc({ attachments: [{ name: 'terms.txt', mediaType: 'text/plain', content: 'Terms of Example Shop' }], catalog: '/PageMode /UseAttachments' });
    const linked = shop({ pages: 2, page: '/Annots [10 0 R]', objects: [{ num: 10, body: `<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] /Dest [${pageNum(1)} 0 R /Fit] >>` }] });
    const sets: [Uint8Array[], MergerOptions | undefined][] = [
      [[A, B, C, D], { padToEven: true }],
      [[A, terms, linked, LETTER], undefined],
      [GOOD, { padToEven: true }],
      [[GOOD[0], NO_CLAIM, GOOD[1]], undefined],
      [[lang('en-GB', 'Invoice 2401'), SHARED_PROFILE, lang('en-GB', 'Invoice 2402')], { pdfa: 'drop' }],
    ];
    for (const [inputs, options] of sets) expectSame(await never(inputs, options), await merge(inputs, options), `${inputs.length} inputs`);
  });
});

describe('what the merger keeps of an input', () => {
  /** What can be reached from `root` through its properties, its arrays, maps and sets, that holds on to an input. */
  function holds(root: unknown): { problems: string[]; arrays: number } {
    const problems: string[] = [];
    const seen = new Set<unknown>();
    const stack: [unknown, string][] = [[root, 'merger']];
    let arrays = 0;
    while (stack.length > 0) {
      const [v, path] = stack.pop()!;
      if (typeof v === 'function') {
        problems.push(`${path}: a function`);
        continue;
      }
      if (v === null || typeof v !== 'object' || seen.has(v)) continue;
      seen.add(v);
      if (ArrayBuffer.isView(v)) {
        arrays += 1;
        if (v.byteOffset !== 0 || v.byteLength !== v.buffer.byteLength) problems.push(`${path}: a view of a larger buffer`);
        continue;
      }
      if (v instanceof PdfDict || v instanceof PdfString || v instanceof PdfRef || v instanceof PdfName || v instanceof PdfKeyword) {
        problems.push(`${path}: a value read from an input`);
        continue;
      }
      if (v instanceof Map) {
        for (const [key, value] of v) stack.push([key, `${path} (key)`], [value, `${path}.get()`]);
        continue;
      }
      if (v instanceof Set) {
        for (const value of v) stack.push([value, `${path} (member)`]);
        continue;
      }
      for (const key of Object.keys(v)) stack.push([(v as Record<string, unknown>)[key], `${path}.${key}`]);
    }
    return { problems, arrays };
  }

  it('holds nothing of an input but bytes and strings of its own', async () => {
    // An output intent written in the catalog itself, a shared logo, an attachment, a link, a language.
    const direct = invoice('Invoice 2501', { outputIntents: '[<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) /DestOutputProfile 7 0 R >>]', catalog: '/Lang (en-GB)' });
    const terms = attachmentDoc({ attachments: [{ name: 'terms.txt', mediaType: 'text/plain', content: 'Terms of Example Shop' }] });
    const linked = shop({ pages: 2, page: '/Annots [10 0 R]', objects: [{ num: 10, body: `<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] /Dest [${pageNum(1)} 0 R /Fit] >>` }] });
    const m = createMerger();
    const ids: number[] = [];
    for (const input of [direct, GOOD[0], A, C, terms, linked]) ids.push((await m.add(input)).id);
    m.remove(ids[2]);
    const { problems, arrays } = holds(m);
    expect(problems).toEqual([]);
    expect(arrays).toBeGreaterThan(20);
    // The output intent written in the catalog is carried.
    const pair = createMerger();
    await pair.add(direct);
    await pair.add(GOOD[0]);
    expect((await pair.finish()).pdfa).toEqual(CLAIM);
  });
});
