// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { stamp } from '../src/index.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { hasVeraPdf, veraPdf } from './support/verapdf.ts';

describe.skipIf(!hasVeraPdf())('veraPDF on stamped PDF/A files', () => {
  it('a valid PDF/A-2b file stays valid, for a gray, an RGB and a CMYK output intent', { timeout: 300_000 }, async () => {
    for (const space of ['rgb', 'gray', 'cmyk'] as const) {
      const input = pdfaInvoice({ title: `Receipt ${space}`, pages: 2, space });
      const before = await veraPdf(input, '2b');
      expect(before.passed, `${space} before\n${before.output}`).toBe(true);
      const { bytes, report } = await stamp(input, { text: 'Beleg · Ayşe Yılmaz · Đorđe Čolić · 2026-12-22' });
      expect(report.pdfaClaim, space).toBe(true);
      const after = await veraPdf(bytes, '2b');
      expect(after.passed, `${space} after\n${after.output}`).toBe(true);
    }
  });

  it('a valid PDF/A-3b file without an output intent stays valid: the stamp is drawn in its own ICC-based grey, or RGB', { timeout: 300_000 }, async () => {
    const input = pdfaInvoice({ title: 'Receipt no intent', pages: 2, part: '3', space: 'calibrated' });
    const before = await veraPdf(input, '3b');
    expect(before.passed, `before\n${before.output}`).toBe(true);
    for (const color of [undefined, [0.8, 0.1, 0.1] as [number, number, number]]) {
      const { bytes, report } = await stamp(input, { text: 'Beleg · Ayşe Yılmaz · 2026-12-22', ...(color ? { color } : {}) });
      expect(report.pdfaClaim).toBe(true);
      const after = await veraPdf(bytes, '3b');
      expect(after.passed, `${String(color)} after\n${after.output}`).toBe(true);
    }
  });

  it('a valid PDF/A-1b file stays valid (the font carries its CIDSet)', { timeout: 120_000 }, async () => {
    const input = pdfaInvoice({ title: 'Receipt part one', part: '1', conformance: 'B' });
    const before = await veraPdf(input, '1b');
    expect(before.passed, `before\n${before.output}`).toBe(true);
    const { bytes, report } = await stamp(input, { text: 'Beleg · Ağaoğlu' });
    expect(report.pdfaClaim).toBe(true);
    const after = await veraPdf(bytes, '1b');
    expect(after.passed, `after\n${after.output}`).toBe(true);
  });
});
