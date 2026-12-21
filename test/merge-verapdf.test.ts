// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The merged file checked by an independent validator: veraPDF's PDF/A-2b profile, in Docker (test/support/verapdf.ts).
// The inputs are PDF/A-2 documents made in code, with vector drawing and text in a Type 3 font of block letters, so
// that no font file is needed. Skipped where no Docker daemon answers; required in CI.

import { inspect, merge } from '../src/index.ts';
import { readBack } from './support/letters.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { hasVeraPdf, veraPdf } from './support/verapdf.ts';

const inputs = [
  pdfaInvoice({ title: 'Invoice 3001', conformance: 'B', catalog: '/Lang (en-GB)' }),
  pdfaInvoice({ title: 'Invoice 3002', conformance: 'U', pages: 2, catalog: '/Lang (en-GB)' }),
  pdfaInvoice({ title: 'Invoice 3003', conformance: 'A', pdfua: true, plainProfile: true, catalog: '/Lang (en-GB)' }),
];

describe.skipIf(!hasVeraPdf())('veraPDF on merged files', () => {
  it('passes PDF/A-2b for a merge of PDF/A-2 inputs of each conformance level, padded', async () => {
    const result = await merge(inputs, { padToEven: true });
    expect(result.pdfa).toEqual({ part: 2, conformance: 'B' });
    const { passed, output } = await veraPdf(result.bytes, '2b');
    expect(passed, output).toBe(true);
  });

  it('passes PDF/A-2b for each input alone, as made for these tests', async () => {
    for (const input of inputs) {
      const { passed, output } = await veraPdf(input, '2b');
      expect(passed, output).toBe(true);
    }
  });

  it('gives no claim when one input lacks one', async () => {
    const result = await merge([inputs[0], pdfaInvoice({ title: 'Invoice 3004', part: null }), inputs[1]]);
    expect(result.pdfa).toBeNull();
    expect(result.report).toMatchObject({ pdfaReason: 'no-claim', pdfaInput: 1 });
    expect((await inspect(result.bytes)).pdfa).toBeNull();
    expect((await readBack(result.bytes)).catalog.has('Metadata')).toBe(false);
    // veraPDF finds no claim to check against: the file does not pass as PDF/A-2b.
    expect((await veraPdf(result.bytes, '2b')).passed).toBe(false);
  });
});
