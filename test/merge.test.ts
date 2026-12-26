// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// merge(): its arguments, its report, one input given back as it was, the limits of the merged file at their value
// and one past it, and the time limit and abort signal of the whole call.

import { merge, PdfToolsError } from '../src/index.ts';
import { Merger } from '../src/merger.ts';
import { text } from './support/build.ts';
import { attachmentDoc } from './support/attachments.ts';
import { letter, logo, readBack } from './support/letters.ts';
import { LETTER, pageNum, shop } from './support/shop.ts';
import { abortAfter, countReads, withStillClock } from './support/still-clock.ts';
import { expectCode } from './support/tools.ts';

/** The number of objects of a merged file: its trailer's /Size less one. */
const objectsOf = (bytes: Uint8Array): number => Number(/\/Size (\d+)/.exec(text(bytes).slice(text(bytes).lastIndexOf('trailer')))![1]) - 1;

const invoice = (title: string, pages: number): Uint8Array => letter({ title, pages, picture: logo(11) });

describe('merge', () => {
  it('appends the inputs in order, and reports each', async () => {
    const order = invoice('Invoice 7001 from Example Shop', 3);
    const terms = attachmentDoc({ attachments: [{ name: 'terms.txt', mediaType: 'text/plain', content: 'Terms of Example Shop' }], catalog: '/PageMode /UseAttachments' });
    const result = await merge([order, terms, LETTER], { padToEven: true });
    expect(result.pdfa).toBeNull();
    expect(result.report).toEqual({
      inputs: [
        { pages: 3, padded: true, unchanged: false, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] },
        {
          pages: 1,
          padded: true,
          unchanged: false,
          dropped: [
            { kind: 'attachments', reason: 'document-level', count: 2 },
            { kind: 'viewer-settings', reason: 'document-level', count: 1 },
          ],
          attachments: ['terms.txt'],
          replacedDefinitions: 0,
          claims: [],
        },
        { pages: 1, padded: true, unchanged: false, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] },
      ],
      pdfaReason: 'no-claim',
      pdfaInput: 0,
    });
    const back = await readBack(result.bytes);
    expect(back.pages).toHaveLength(8);
    // The same bytes for the same inputs.
    expect(Buffer.from((await merge([order, terms, LETTER], { padToEven: true })).bytes).equals(Buffer.from(result.bytes))).toBe(true);
  });

  it('names the input an error is about', async () => {
    const e = await expectCode(merge([LETTER, LETTER, new Uint8Array(Buffer.from('not a document'))]), 'NOT_PDF');
    expect(e.details).toEqual({ input: 2 });
    const big = await expectCode(merge([LETTER, invoice('Statement', 3)], { limits: { maxPages: 2 } }), 'LIMIT_EXCEEDED');
    expect(big.details).toEqual({ limit: 'maxPages', value: 2, input: 1 });
  });

  it('claims no PDF/A level for inputs without a claim, nor with pdfa "drop"', async () => {
    const keep = await merge([LETTER, LETTER], { pdfa: 'keep' });
    expect(keep.pdfa).toBeNull();
    expect(keep.report).toMatchObject({ pdfaReason: 'no-claim', pdfaInput: 0 });
    const drop = await merge([LETTER, LETTER], { pdfa: 'drop' });
    expect(drop.pdfa).toBeNull();
    expect(drop.report).toMatchObject({ pdfaReason: 'not-requested', pdfaInput: null });
  });
});

describe('merge with one input', () => {
  it('gives the input back byte for byte, without padding, and says so (need 8)', async () => {
    const one = invoice('Invoice 7101', 3);
    const result = await merge([one], { padToEven: true });
    expect(Buffer.from(result.bytes).equals(Buffer.from(one))).toBe(true);
    expect(result.bytes).not.toBe(one);
    expect(result.report).toEqual({ inputs: [{ pages: 3, padded: false, unchanged: true, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] }], pdfaReason: 'unchanged', pdfaInput: 0 });
    // What would be left out of it in a merge is not: the file is returned as it is.
    const withOutline = shop({ catalog: '/PageMode /UseOutlines /Outlines << /Type /Outlines /Count 0 >>' });
    expect(Buffer.from((await merge([withOutline])).bytes).equals(Buffer.from(withOutline))).toBe(true);
  });

  it('refuses it as it refuses any input', async () => {
    const e = await expectCode(merge([shop({ objects: [{ num: 10, body: '<< /S /JavaScript /JS (app.alert\\(1\\)) >>' }] })]), 'NOT_MERGEABLE');
    expect(e.details).toEqual({ input: 0, reason: 'active-content' });
    await expectCode(merge([shop({ encrypt: { user: '', owner: 'Example Shop' } })]), 'ENCRYPTED');
    await expectCode(merge([shop({ mediaBox: '' })]), 'DAMAGED');
  });

  it('is given back by merge only: the merger inside writes the merged form of one input', async () => {
    const m = new Merger();
    await m.add(LETTER);
    const bytes = await m.finish();
    expect(Buffer.from(bytes).equals(Buffer.from(LETTER))).toBe(false);
    expect((await readBack(bytes)).pages).toHaveLength(1);
  });
});

describe('the arguments of merge', () => {
  const invalid = async (promise: Promise<unknown>, path: string): Promise<void> => {
    const e = await expectCode(promise, 'INVALID_ARGUMENT');
    expect(e.details.path).toBe(path);
  };

  it('refuses no inputs (D4) and inputs that are not an array of Uint8Array', async () => {
    await invalid(merge([]), 'inputs');
    await invalid(merge(LETTER as unknown as Uint8Array[]), 'inputs');
    await invalid(merge(undefined as unknown as Uint8Array[]), 'inputs');
    await invalid(merge([LETTER, 'letter' as unknown as Uint8Array]), 'inputs[1]');
    await invalid(merge([LETTER, new Uint16Array(4) as unknown as Uint8Array]), 'inputs[1]');
    // A Buffer is a Uint8Array.
    await expect(merge([Buffer.from(LETTER), LETTER])).resolves.toBeDefined();
  });

  it('refuses options of the wrong kind', async () => {
    const two = [LETTER, LETTER];
    await invalid(merge(two, 'pad' as never), 'options');
    await invalid(merge(two, { colour: true } as never), 'options.colour');
    await invalid(merge(two, { padToEven: 'yes' } as never), 'options.padToEven');
    await invalid(merge(two, { pdfa: 'A' } as never), 'options.pdfa');
    await invalid(merge(two, { timeoutMs: 0 }), 'options.timeoutMs');
    await invalid(merge(two, { timeoutMs: 1.5 }), 'options.timeoutMs');
    await invalid(merge(two, { signal: {} as AbortSignal }), 'options.signal');
    await invalid(merge(two, { limits: { maxSheets: 1 } as never }), 'options.limits.maxSheets');
    await invalid(merge(two, { limits: { maxMergedPages: -1 } }), 'options.limits.maxMergedPages');
    await invalid(merge(two, { limits: { maxInputs: 2.5 } }), 'options.limits.maxInputs');
    await invalid(merge(two, { limits: { timeoutMs: 0 } }), 'options.limits.timeoutMs');
  });

  it('checks the options before the inputs', async () => {
    await invalid(merge([], { padToEven: 1 } as never), 'options.padToEven');
  });
});

describe('the limits of the merged file', () => {
  const two = invoice('Invoice 7201', 2);
  const one = invoice('Invoice 7202', 1);

  it('takes maxInputs inputs, and refuses one more before reading any', async () => {
    await expect(merge([one, one, one], { limits: { maxInputs: 3 } })).resolves.toBeDefined();
    const e = await expectCode(merge([one, one, new Uint8Array(4)], { limits: { maxInputs: 2 } }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxInputs', value: 2 });
  });

  it('takes maxMergedPages pages, padding included, and refuses one more at the input that passes it', async () => {
    const inputs = [one, two, one];
    const pages = (await readBack((await merge(inputs, { padToEven: true })).bytes)).pages.length;
    expect(pages).toBe(6);
    await expect(merge(inputs, { padToEven: true, limits: { maxMergedPages: 6 } })).resolves.toBeDefined();
    const e = await expectCode(merge(inputs, { padToEven: true, limits: { maxMergedPages: 5 } }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedPages', value: 5, input: 2 });
  });

  it('takes maxMergedObjects objects, and refuses one more at the input that passes it', async () => {
    const inputs = [one, two, invoice('Invoice 7203', 3)];
    const objects = objectsOf((await merge(inputs)).bytes);
    await expect(merge(inputs, { limits: { maxMergedObjects: objects } })).resolves.toBeDefined();
    const e = await expectCode(merge(inputs, { limits: { maxMergedObjects: objects - 1 } }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedObjects', value: objects - 1, input: 2 });
  });

  it('takes a merged file of maxMergedBytes bytes, and refuses one byte more before the input that passes it is kept', async () => {
    const inputs = [one, two, invoice('Invoice 7204', 3)];
    const size = (await merge(inputs, { padToEven: true })).bytes.length;
    const at = await merge(inputs, { padToEven: true, limits: { maxMergedBytes: size } });
    expect(at.bytes.length).toBe(size);
    const e = await expectCode(merge(inputs, { padToEven: true, limits: { maxMergedBytes: size - 1 } }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedBytes', value: size - 1, input: 2 });
  });

  it('knows the exact length of the merged file before it is written', async () => {
    const m = new Merger({ padToEven: true });
    for (let i = 0; i < 12; i += 1) {
      await m.add(invoice(`Invoice ${7300 + i}`, 1 + (i % 4)));
      expect(m.size).toBeGreaterThan(0);
    }
    const size = m.size;
    expect((await m.finish()).length).toBe(size);
  });

  it('checks one input given back against the limits of the merged file', async () => {
    await expect(merge([two], { padToEven: true, limits: { maxMergedBytes: two.length, maxMergedPages: 2 } })).resolves.toBeDefined();
    const bytes = await expectCode(merge([two], { limits: { maxMergedBytes: two.length - 1 } }), 'LIMIT_EXCEEDED');
    expect(bytes.details).toEqual({ limit: 'maxMergedBytes', value: two.length - 1, input: 0 });
    const pages = await expectCode(merge([two], { limits: { maxMergedPages: 1 } }), 'LIMIT_EXCEEDED');
    expect(pages.details).toEqual({ limit: 'maxMergedPages', value: 1, input: 0 });
  });

  it('checks one input given back against maxMergedBytes as a merged file of it would be too', async () => {
    // A notice whose page holds a long literal string: as merged, its bytes are written as a hex string, twice as long.
    const notice = shop({ resources: `/Properties << /MC0 << /Note (${'Please print this notice on both sides. '.repeat(800)}) >> >>` });
    const m = new Merger();
    await m.add(notice);
    const merged = m.size;
    expect(merged).toBeGreaterThan(notice.length);
    const at = await merge([notice], { limits: { maxMergedBytes: merged } });
    expect(Buffer.from(at.bytes).equals(Buffer.from(notice))).toBe(true);
    const e = await expectCode(merge([notice], { limits: { maxMergedBytes: merged - 1 } }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxMergedBytes', value: merged - 1, input: 0 });
  });

  it('applies the limits of Limits to each input on its own', async () => {
    // Three inputs of two pages each: each is under maxPages 2, the merged file is not.
    const result = await merge([two, two, two], { limits: { maxPages: 2 } });
    expect((await readBack(result.bytes)).pages).toHaveLength(6);
  });
});

describe('the time limit and the abort signal of merge', () => {
  const inputs = [invoice('Invoice 7401', 3), invoice('Invoice 7402', 2), shop({ pages: 2, page: `/Annots [10 0 R]`, objects: [{ num: 10, body: `<< /Type /Annot /Subtype /Link /Rect [0 0 9 9] /Dest [${pageNum(1)} 0 R /Fit] >>` }] })];

  it('rejects with ABORTED when the signal is aborted at any point of the call, and never resolves with data', async () => {
    // With the clock held, the signal is read only at the library's fixed checks, so every count below is the same on every
    // machine (the checks of a time slice, which depend on speed, are the timer test's).
    const total = await countReads((signal) => merge(inputs, { signal, padToEven: true }));
    // The floor: 164 reads of this call, counted on releases 0.7.1 and 0.8.0 with the clock held, by a signal that counts its reads (the
    // same 164 on both counts of the run). It is the whole count: a run of fewer reads cannot show a check that is missing, so a
    // library that makes fewer checks fails here. A change that adds or removes a check updates this number on purpose.
    expect(total).toBeGreaterThanOrEqual(164);
    await withStillClock(async () => {
      for (let n = 0; n < total; n += 1) await expectCode(merge(inputs, { signal: abortAfter(n).signal, padToEven: true }), 'ABORTED');
      await expect(merge(inputs, { signal: abortAfter(total).signal, padToEven: true })).resolves.toBeDefined();
    });
  });

  it('rejects with ABORTED when the signal is aborted by a timer while it runs', async () => {
    const many = Array.from({ length: 400 }, (_, i) => (i % 2 === 0 ? inputs[0] : inputs[1]));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expectCode(merge(many, { signal: controller.signal }), 'ABORTED');
    const aborted = new AbortController();
    aborted.abort();
    await expectCode(merge(many, { signal: aborted.signal }), 'ABORTED');
  });

  it('bounds the whole call with timeoutMs, while each input alone is well within it', async () => {
    // Each input takes about a millisecond; together they take far longer than the time limit.
    const many = Array.from({ length: 1500 }, () => LETTER);
    const started = performance.now();
    const e = await expectCode(merge(many, { timeoutMs: 100 }), 'TIMEOUT');
    const took = performance.now() - started;
    expect(e.details).toEqual({ limit: 'timeoutMs', value: 100 });
    expect(took).toBeGreaterThanOrEqual(100);
    expect(took).toBeLessThan(100 + 1000);
    // Each input is read within its own time limit, limits.timeoutMs.
    const big = letter({ title: 'Statement', pages: 1500 });
    const own = await expectCode(merge([LETTER, big], { limits: { timeoutMs: 1 } }), 'TIMEOUT');
    expect(own.details).toEqual({ limit: 'timeoutMs', value: 1 });
  });

  it('is a PdfToolsError when stopped', async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(merge([LETTER, LETTER], { signal: aborted.signal })).rejects.toBeInstanceOf(PdfToolsError);
  });
});
