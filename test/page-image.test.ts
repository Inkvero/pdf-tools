// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `readPageImage` on generated files: one per accepted shape, one per refusal reason and `detail`, and files that
// break two rules so that the order of the checks decides. Every file is built by the test's own writer
// (support/page-image-build.mjs); the expectation of each is stated in the fixture list and checked twice more,
// against a checker of the model the file was built from and against an independent reader of its bytes.

import { execFileSync } from 'node:child_process';
import { inspect, open, PdfToolsError, readPageImage } from '../src/index.ts';
import { againstModel, againstReference, outcomeOf, referenceOf } from './support/page-image-check.ts';
import { fixtures, type Fixture } from './support/page-image-fixtures.mjs';
import { oracle as modelOracle } from './support/page-image-model.mjs';

const all = fixtures();
const byId = (id: string): Fixture => {
  const f = all.find((x) => x.id === id);
  if (!f) throw new Error(`no fixture ${id}`);
  return f;
};

const has = (tool: string): boolean => {
  try {
    execFileSync(tool, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const tools = new Map<string, boolean>();
const available = (tool: string): boolean => {
  if (!tools.has(tool)) tools.set(tool, has(tool));
  return tools.get(tool)!;
};

const REASONS = ['ENCRYPTED', 'NOT_SINGLE_READING', 'NO_PAGE', 'NO_IMAGE', 'MORE_THAN_ONE_IMAGE', 'OTHER_CONTENT', 'NOT_WHOLE_PAGE', 'UNSUPPORTED_FILTER', 'UNSUPPORTED_IMAGE', 'TOO_LARGE'];
const DETAILS: Record<string, string[]> = {
  NOT_SINGLE_READING: ['revisions', 'linearized'],
  OTHER_CONTENT: ['page-keys', 'annotations', 'content-filter', 'content-limits', 'text', 'images', 'paint', 'operators'],
  NOT_WHOLE_PAGE: ['crop-box', 'placement', 'clip'],
  UNSUPPORTED_FILTER: ['JBIG2Decode', 'JPXDecode', 'CCITTFaxDecode', 'FlateDecode', 'LZWDecode', 'RunLengthDecode', 'other', 'filter-chain'],
};

describe('readPageImage on generated files', () => {
  for (const f of all) {
    it(`${f.group}: ${f.id} (${f.desc})`, async (context) => {
      if (f.needs && !available(f.needs)) return context.skip();
      const bytes = f.bytes();
      const outcome = await outcomeOf(bytes, f.options);
      const e = f.expect;
      if (e === 'ok') {
        expect('result' in outcome && outcome.result.ok).toBe(true);
      } else if ('throws' in e) {
        expect('error' in outcome ? outcome.error.code : 'no error').toBe(e.throws[0]);
        return;
      } else if ('error' in outcome) {
        // Only a file that is damaged beyond reading may end as an error instead of the refusal.
        expect(e.orThrows ?? []).toContain(outcome.error.code);
        return;
      } else {
        expect(outcome.result.ok).toBe(false);
        if (outcome.result.ok) return;
        expect(outcome.result.reason).toBe(e.reasons[0]);
        expect(outcome.result.detail).toBe(e.detail);
        expect('detail' in outcome.result).toBe(e.detail !== undefined);
        expect(Object.keys(outcome.result).sort()).toEqual(e.detail === undefined ? ['ok', 'pageIndex', 'reason'] : ['detail', 'ok', 'pageIndex', 'reason']);
      }
      expect(againstModel(outcome, modelOracle(f.model, f.options))).toBe('');
      const answer = referenceOf(bytes, f.options);
      if (answer && !f.noByteOracle) expect(againstReference(outcome, answer, bytes)).toBe('');
    });
  }

  it('has a file for every reason and every detail', () => {
    const seen = new Set<string>();
    for (const f of all) if (typeof f.expect === 'object' && 'reasons' in f.expect) seen.add(`${f.expect.reasons[0]}/${f.expect.detail ?? ''}`);
    for (const reason of REASONS) {
      if (reason !== 'OTHER_CONTENT' && reason !== 'NOT_WHOLE_PAGE' && reason !== 'UNSUPPORTED_FILTER') expect([...seen]).toContain(`${reason}/`);
      for (const detail of DETAILS[reason] ?? []) expect([...seen]).toContain(`${reason}/${detail}`);
    }
  });
});

describe('the result of readPageImage', () => {
  it('describes the image and returns its stored bytes', async () => {
    const f = byId('ok-two-part-thumb');
    const bytes = f.bytes();
    const result = await readPageImage(bytes);
    const expected = modelOracle(f.model, {}).expected!;
    expect(result).toEqual({
      ok: true,
      pageIndex: 0,
      rotate: 0,
      image: { width: 40, height: 56, components: 3, colorSpace: 'DeviceRGB', filter: 'DCTDecode', data: new Uint8Array(expected.image.data) },
      mask: null,
    });
  });

  it('returns a view of its own copy of the input, never of the caller\'s buffer', async () => {
    const bytes = byId('ok-two-part-thumb').bytes();
    const result = await readPageImage(bytes);
    if (!result.ok) throw new Error('not accepted');
    const { data } = result.image;
    expect(data.buffer).not.toBe(bytes.buffer);
    expect(data.buffer.byteLength).toBe(bytes.length);
    const before = Buffer.from(data);
    bytes.fill(0);
    expect(Buffer.compare(before, data)).toBe(0);
    // The bytes are those of the input at the same place.
    const again = byId('ok-two-part-thumb').bytes();
    expect(Buffer.compare(again.subarray(data.byteOffset, data.byteOffset + data.length), data)).toBe(0);
  });

  it('takes the page from options.pageIndex, page 1 by default', async () => {
    const f = byId('ok-second-page');
    const bytes = f.bytes();
    expect(f.options).toEqual({ pageIndex: 1 });
    expect(await readPageImage(bytes, { pageIndex: 1 })).toMatchObject({ ok: true, pageIndex: 1 });
    expect(await readPageImage(bytes)).toEqual({ ok: false, pageIndex: 0, reason: 'NO_IMAGE' });
    expect(await readPageImage(bytes, {})).toEqual({ ok: false, pageIndex: 0, reason: 'NO_IMAGE' });
    expect(await readPageImage(bytes, { pageIndex: 2 })).toEqual({ ok: false, pageIndex: 2, reason: 'NO_PAGE' });
    expect(await readPageImage(bytes, { pageIndex: -0 })).toEqual({ ok: false, pageIndex: 0, reason: 'NO_IMAGE' });
  });

  it('returns the image data as stored, without checking that it can be decoded', async () => {
    const f = byId('ok-image-data-cut');
    const result = await readPageImage(f.bytes());
    if (!result.ok) throw new Error('not accepted');
    const { data } = result.image;
    // The start of a JPEG, and no end marker: the scan is cut off.
    expect([data[0], data[1]]).toEqual([0xff, 0xd8]);
    expect([data[data.length - 2], data[data.length - 1]]).not.toEqual([0xff, 0xd9]);
    expect(Buffer.compare(data, modelOracle(f.model, {}).expected!.image.data)).toBe(0);
  });

  it('does not refuse a file whose only damage is in its metadata stream', async () => {
    const bytes = byId('ok-metadata-stream-damaged').bytes();
    const inspection = await inspect(bytes);
    expect(inspection.structure.repaired).toBe(true);
    expect(inspection.metadata.xmp).toBe(false);
    expect(await readPageImage(bytes)).toMatchObject({ ok: true, pageIndex: 0 });
  });

  it('reports a mask without its data', async () => {
    const result = await readPageImage(byId('ok-two-part-mask-g4').bytes());
    expect(result).toMatchObject({ ok: true, mask: { width: 64, height: 90, filter: 'CCITTFaxDecode' } });
    if (result.ok) expect(Object.keys(result.mask!).sort()).toEqual(['filter', 'height', 'width']);
  });
});

describe('the arguments of readPageImage', () => {
  const bytes = byId('ok-two-part-thumb').bytes();
  const rejection = async (run: () => Promise<unknown>): Promise<PdfToolsError> => {
    try {
      await run();
    } catch (error) {
      if (error instanceof PdfToolsError) return error;
      throw error;
    }
    throw new Error('did not reject');
  };

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '0', null, [0], 0n, true])('refuses pageIndex %s as an invalid argument', async (pageIndex) => {
    const error = await rejection(() => readPageImage(bytes, { pageIndex } as never));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details).toEqual({ path: 'options.pageIndex' });
  });

  it('refuses a bad pageIndex before it looks at the input', async () => {
    const error = await rejection(() => readPageImage('not bytes' as never, { pageIndex: -1 }));
    expect(error.details).toEqual({ path: 'options.pageIndex' });
  });

  it('takes no password: every encrypted file is the refusal', async () => {
    const error = await rejection(() => readPageImage(bytes, { password: 'x' } as never));
    expect(error.code).toBe('INVALID_ARGUMENT');
    expect(error.details).toEqual({ path: 'options.password' });
    for (const id of ['encrypted-rc4-40', 'encrypted-aes-128', 'encrypted-aes-128-empty-user-password']) {
      expect(await readPageImage(byId(id).bytes())).toEqual({ ok: false, pageIndex: 0, reason: 'ENCRYPTED' });
    }
  });

  it('checks the other options as open does', async () => {
    expect((await rejection(() => readPageImage(bytes, { other: 1 } as never))).details).toEqual({ path: 'options.other' });
    expect((await rejection(() => readPageImage(bytes, { limits: { maxBytes: -1 } }))).details).toEqual({ path: 'options.limits.maxBytes' });
    expect((await rejection(() => readPageImage(bytes, [] as never))).details).toEqual({ path: 'options' });
    expect((await rejection(() => readPageImage([1, 2] as never))).details).toEqual({ path: 'bytes' });
    expect((await rejection(() => readPageImage(bytes, { limits: { maxBytes: 100 } }))).details).toEqual({ limit: 'maxBytes', value: 100 });
    const controller = new AbortController();
    controller.abort();
    expect((await rejection(() => readPageImage(bytes, { signal: controller.signal }))).code).toBe('ABORTED');
    expect((await rejection(() => readPageImage(new Uint8Array(64)))).code).toBe('NOT_PDF');
  });

  it('leaves open and inspect refusing pageIndex', async () => {
    for (const call of [open, inspect]) {
      const error = await rejection(() => call(bytes, { pageIndex: 0 } as never));
      expect(error.code).toBe('INVALID_ARGUMENT');
      expect(error.details).toEqual({ path: 'options.pageIndex' });
    }
  });

  it('stops at the limits of the call', async () => {
    expect((await rejection(() => readPageImage(bytes, { limits: { maxObjects: 2 } }))).details).toEqual({ limit: 'maxObjects', value: 2 });
    expect((await rejection(() => readPageImage(bytes, { limits: { maxPages: 0 } }))).details).toEqual({ limit: 'maxPages', value: 0 });
  });
});
