// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What the general-purpose filters give, pinned through the public calls: every decoder (ASCIIHex, ASCII85,
// RunLength, LZW), every predictor (TIFF, PNG) and a chain, each reached through one of the four places where
// the reader decodes (an object stream, a cross-reference stream, the XMP stream, an embedded file). A call
// that returns a value of the wrong kind where the decoded bytes belong cannot give these results: the data of
// a stream is read from them, and a file that is damaged gives another result than the intact one.

import { open, PdfToolsError } from '../src/index.ts';
import { decode, filtersOf } from '../src/filters.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { PdfDict, PdfName } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { encodeChain, letters, type Stage } from './support/encoders.ts';
import { CASES, columnsOf, filtered, type Caller } from './support/filtered.ts';

/** What the call that reads the caller's stream reports, or the error code. */
async function observe(caller: Caller, bytes: Uint8Array): Promise<unknown> {
  try {
    const doc = await open(bytes);
    if (caller === 'xmp') return doc.readMetadata();
    // (`complete` is false for a stream with a filter that is not Flate: the data cannot be checked against its checksum.)
    if (caller === 'embedded') return doc.readEmbeddedFiles().files;
    return doc.inspect();
  } catch (error) {
    if (error instanceof PdfToolsError) return `error ${error.code}`;
    throw error;
  }
}

describe('the general-purpose filters decode, through each place the reader decodes', () => {
  for (const c of CASES) {
    describe(c.id, () => {
      it('gives the result of the file whose stream is not filtered', async () => {
        const filler = c.filler();
        const made = filtered(c.caller, c.chain, filler);
        const plain = filtered(c.caller, [], filler, undefined, columnsOf(c.chain));
        expect(made.payload).toEqual(plain.payload);
        const got = await observe(c.caller, made.bytes);
        const want = await observe(c.caller, plain.bytes);
        expect(typeof got).not.toBe('string');
        expect(got).toEqual(want);
      });

      it('reads what the stream holds', async () => {
        const made = filtered(c.caller, c.chain, c.filler());
        const got = (await observe(c.caller, made.bytes)) as Record<string, unknown>;
        if (c.caller === 'objstm' || c.caller === 'xrefstm') expect(got.pages).toBe(1);
        if (c.caller === 'xmp') expect(got.xmp).toBe(Buffer.from(made.payload).toString('utf8'));
        if (c.caller === 'embedded') expect((got as unknown as { size: number | null }[])[0].size).toBe(made.payload.length);
      });

      it('gives another result for data that is damaged', async () => {
        const filler = c.filler();
        const intact = await observe(c.caller, filtered(c.caller, c.chain, filler).bytes);
        const damaged = await observe(c.caller, filtered(c.caller, c.chain, filler, c.damage).bytes);
        expect(damaged).not.toEqual(intact);
      });
    });
  }
});

describe('decode gives back what the encoders were given', () => {
  /** The chain as the library reads it from a stream dictionary. */
  const dictOf = (chain: Stage[]): PdfDict => {
    const parms = chain.map((s) => new PdfDict(s.predictor === undefined ? [] : [['Predictor', s.predictor], ['Columns', s.columns!]]));
    return new PdfDict([['Filter', chain.map((s) => new PdfName(s.name))], ['DecodeParms', parms]]);
  };
  /** The decoded bytes, whether `decode` returns them or steps to them. */
  const decoded = (data: Uint8Array, chain: Stage[]): Uint8Array => {
    const { names, parms } = filtersOf(dictOf(chain), (v) => v as never);
    const result = decode(data, names, parms, new Work({ ...DEFAULT_LIMITS }, undefined)) as unknown;
    if (result instanceof Uint8Array) return result;
    const steps = result as Generator<void, Uint8Array, void>;
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  };
  for (const c of CASES) {
    it(`${c.id}: the file's stream decodes to its payload`, () => {
      const payload = new Uint8Array(Buffer.concat([Buffer.from('payload '), c.filler().subarray(0, 20_000)]));
      const fit = columnsOf(c.chain) === undefined ? payload : payload.subarray(0, payload.length - (payload.length % columnsOf(c.chain)!));
      expect(decoded(encodeChain(c.chain, fit), c.chain)).toEqual(fit);
    });
  }
  it('empty data and one byte', () => {
    for (const name of ['ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'LZWDecode'] as const) {
      for (const data of [new Uint8Array(0), letters(1, 9)]) expect(decoded(encodeChain([{ name }], data), [{ name }])).toEqual(data);
    }
  });
});
