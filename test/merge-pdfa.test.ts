// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// PDF/A-2b kept by merge(): kept when every input allows it, and not kept, with the reason and the input that
// decided it, for each way an input can break the rule; what the merged file then carries (one output intent, a
// new XMP packet, /Lang when every input has the same one), the claims besides PDF/A named with their input, and the
// same bytes for the same inputs. The inputs are made in code (test/support/pdfa.ts).

import { SaxesParser } from 'saxes';
import pkg from '../package.json' with { type: 'json' };
import { createMerger, inspect, merge, open, type MergeOptions, type MergeResult } from '../src/index.ts';
import { Merger } from '../src/merger.ts';
import { PdfDict, PdfName, PdfString } from '../src/values.ts';
import { text } from './support/build.ts';
import { invoiceXmp } from './support/attachments.ts';
import { readBack } from './support/letters.ts';
import { PDFUA_EXTENSION_SCHEMA, pdfaInvoice, rgbProfile, type PdfaInvoiceOptions } from './support/pdfa.ts';
import { LETTER, shop } from './support/shop.ts';
import { abortAfter, countReads, withStillClock } from './support/still-clock.ts';
import { hasTool, runOn } from './support/tools.ts';

const CLAIM = { part: 2, conformance: 'B' };

const invoice = (title: string, o: PdfaInvoiceOptions = {}): Uint8Array => pdfaInvoice({ title, ...o });
const GOOD = [invoice('Invoice 2001'), invoice('Invoice 2002', { conformance: 'U', pages: 2 }), invoice('Invoice 2003', { conformance: 'A' })];

/** How often `needle` occurs in the file's bytes. */
const occurrences = (bytes: Uint8Array, needle: string): number => text(bytes).split(needle).length - 1;

/** The merged file's catalog, read back. */
async function catalogOf(bytes: Uint8Array): Promise<PdfDict> {
  return (await readBack(bytes)).catalog;
}

/** Expects a merged file that claims nothing: no XMP, no output intent. */
async function expectNoClaim(result: MergeResult, reason: string, input: number | null): Promise<void> {
  expect(result.pdfa).toBeNull();
  expect(result.report).toMatchObject({ pdfaReason: reason, pdfaInput: input });
  const catalog = await catalogOf(result.bytes);
  expect(catalog.has('Metadata')).toBe(false);
  expect(catalog.has('OutputIntents')).toBe(false);
  expect(occurrences(result.bytes, '/GTS_PDFA1')).toBe(0);
  expect((await inspect(result.bytes)).pdfa).toBeNull();
}

describe('merge keeps PDF/A-2b', () => {
  it('when every input claims PDF/A-2 (A, B or U) with the same output intent', async () => {
    const result = await merge(GOOD, { padToEven: true });
    expect(result.pdfa).toEqual(CLAIM);
    expect(result.report.pdfaReason).toBeNull();
    expect(result.report.pdfaInput).toBeNull();
    // Each input's own XMP is left out, and reported; the output intent is carried.
    for (const input of result.report.inputs) expect(input.dropped).toEqual([{ kind: 'metadata', reason: 'document-level', count: 1 }]);
    const inspection = await inspect(result.bytes);
    expect(inspection.pdfa).toEqual(CLAIM);
    expect(inspection.version).toBe('1.7');
    expect(inspection.metadata).toEqual({ infoFields: [], customInfoFields: 0, xmp: true });
    expect(text(result.bytes.subarray(0, 9))).toBe('%PDF-1.7\n');
    expect(text(result.bytes)).toMatch(/\/ID\[<[0-9A-F]{32}><[0-9A-F]{32}>\]/);
  });

  it('writes a new XMP packet with the claim, the format and this package as producer, and nothing else', async () => {
    const { bytes } = await merge(GOOD);
    const doc = await open(bytes);
    const { xmp, eInvoice } = doc.readMetadata();
    expect(eInvoice).toBeNull();
    expect(xmp).toContain('<pdfaid:part>2</pdfaid:part>');
    expect(xmp).toContain('<pdfaid:conformance>B</pdfaid:conformance>');
    expect(xmp).toContain('<dc:format>application/pdf</dc:format>');
    expect(xmp).toContain(`<pdf:Producer>${pkg.name} ${pkg.version}</pdf:Producer>`);
    expect(xmp).not.toMatch(/Date|pdfuaid|dc:title/);
    // Well-formed XML.
    const parser = new SaxesParser({ xmlns: true });
    let elements = 0;
    parser.on('opentag', () => (elements += 1));
    parser.write(xmp!.replace(/^\ufeff/, '')).close();
    expect(elements).toBe(7);
    // An unfiltered stream of type Metadata, subtype XML; no Info dictionary.
    const back = await readBack(bytes);
    const metadata = back.reader.resolve(back.catalog.get('Metadata')) as PdfDict;
    expect(metadata.get('Type')).toEqual(new PdfName('Metadata'));
    expect(metadata.get('Subtype')).toEqual(new PdfName('XML'));
    expect(metadata.has('Filter')).toBe(false);
    expect(back.reader.trailer.Info).toBeUndefined();
  });

  it('carries the first input\'s output intent once, its profile once', async () => {
    const result = await merge([...GOOD, ...GOOD]);
    expect(result.pdfa).toEqual(CLAIM);
    expect(occurrences(result.bytes, '/GTS_PDFA1')).toBe(1);
    const back = await readBack(result.bytes);
    const intents = back.reader.resolve(back.catalog.get('OutputIntents')) as unknown[];
    expect(intents).toHaveLength(1);
    const intent = back.reader.resolve(intents[0] as never) as PdfDict;
    expect((back.reader.resolve(intent.get('OutputConditionIdentifier')) as PdfString).bytes()).toEqual(new Uint8Array(Buffer.from('sRGB IEC61966-2.1')));
    expect([...back.objects.values()].filter((v) => v instanceof PdfDict && v.stream && v.get('N') === 3)).toHaveLength(1);
  });

  it('compares the profiles decoded, and writes the first input\'s as it was written', async () => {
    const plain = invoice('Invoice 2004', { plainProfile: true });
    const result = await merge([GOOD[0], plain]);
    expect(result.pdfa).toEqual(CLAIM);
    const back = await readBack(result.bytes);
    const profiles = [...back.objects.values()].filter((v): v is PdfDict => v instanceof PdfDict && !!v.stream && v.get('N') === 3);
    expect(profiles).toHaveLength(1);
    expect(profiles[0].get('Filter')).toEqual(new PdfName('FlateDecode'));
    expect((await merge([plain, GOOD[0]])).pdfa).toEqual(CLAIM);
  });

  it('keeps a profile the pages and the output intent share once, whichever reaches it first', async () => {
    const colour = '/ColorSpace << /CS0 [/ICCBased 7 0 R] >>';
    const shared = invoice('Invoice 2005', { resources: colour });
    for (const inputs of [[shared, GOOD[0]], [GOOD[0], shared], [GOOD[0], shared, shared, GOOD[1]]]) {
      const result = await merge(inputs, { padToEven: true });
      expect(result.pdfa).toEqual(CLAIM);
      const back = await readBack(result.bytes);
      expect([...back.objects.values()].filter((v) => v instanceof PdfDict && v.stream && v.get('N') === 3)).toHaveLength(1);
      if (hasTool('qpdf')) expect(runOn('qpdf', (f) => ['--check', f], result.bytes)).toContain('No syntax or stream encoding errors found');
    }
  });

  it('gives the same bytes for the same inputs, and knows their exact length before they are written', async () => {
    const colour = '/ColorSpace << /CS0 [/ICCBased 7 0 R] >>';
    const inputs = [GOOD[0], invoice('Invoice 2006', { resources: colour }), GOOD[1], GOOD[2], invoice('Invoice 2007', { plainProfile: true, catalog: '/Lang (en-GB)' })];
    const a = await merge(inputs, { padToEven: true });
    const b = await merge(inputs, { padToEven: true });
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    for (const pdfa of ['keep', 'drop'] as const) {
      const m = new Merger({ padToEven: true, pdfa });
      for (const input of inputs) {
        await m.add(input);
        expect(m.size).toBeGreaterThan(0);
      }
      const size = m.size;
      expect((await m.finish()).length).toBe(size);
    }
    // At the limits of the merged file, and one past them. The PDF/A objects and /Lang count in the finished file,
    // which is checked when the inputs are all in, so the refusal names no input.
    const objects = Number(/\/Size (\d+)/.exec(text(a.bytes).slice(text(a.bytes).lastIndexOf('trailer')))![1]) - 1;
    const at = await merge(inputs, { padToEven: true, limits: { maxMergedBytes: a.bytes.length, maxMergedObjects: objects } });
    expect(at.bytes.length).toBe(a.bytes.length);
    const bytes = await merge(inputs, { padToEven: true, limits: { maxMergedBytes: a.bytes.length - 1 } }).catch((e: unknown) => e);
    expect(bytes).toMatchObject({ code: 'LIMIT_EXCEEDED', details: { limit: 'maxMergedBytes', value: a.bytes.length - 1 } });
    expect(bytes).not.toHaveProperty('details.input');
    const count = await merge(inputs, { padToEven: true, limits: { maxMergedObjects: objects - 1 } }).catch((e: unknown) => e);
    expect(count).toMatchObject({ code: 'LIMIT_EXCEEDED', details: { limit: 'maxMergedObjects', value: objects - 1 } });
    expect(count).not.toHaveProperty('details.input');
  });

  it('reads back as a file qpdf and Poppler read without a warning', async () => {
    const { bytes } = await merge(GOOD, { padToEven: true });
    if (hasTool('qpdf')) {
      const out = runOn('qpdf', (f) => ['--check', f], bytes);
      expect(out).toContain('No syntax or stream encoding errors found');
      expect(out).not.toMatch(/WARNING/i);
    }
    if (hasTool('pdfinfo')) {
      const info = runOn('pdfinfo', (f) => [f], bytes);
      expect(info).toMatch(/Pages:\s+6\n/);
      expect(info).toMatch(/Metadata Stream:\s+yes/);
    }
  });
});

describe('merge does not keep PDF/A-2b', () => {
  /** Each way one input breaks the rule, with the reason given. */
  const BREAKS: [string, Uint8Array, string][] = [
    ['an input whose XMP claims no PDF/A level', invoice('Invoice 2101', { part: null }), 'no-claim'],
    ['an input without XMP metadata', invoice('Invoice 2102', { xmp: null }), 'no-claim'],
    ['a claim of PDF/A-1', invoice('Invoice 2103', { part: '1' }), 'other-part'],
    ['a claim of PDF/A-3', invoice('Invoice 2104', { part: '3' }), 'other-part'],
    ['a claim of PDF/A-2 without a conformance level', invoice('Invoice 2105', { conformance: null }), 'other-conformance'],
    ['a claim of PDF/A-2 with a conformance level of another part', invoice('Invoice 2106', { conformance: 'E' }), 'other-conformance'],
    ['a PDF 2.0 header', invoice('Invoice 2107', { version: '2.0' }), 'pdf-2.0'],
    ['a PDF 2.0 catalog /Version', invoice('Invoice 2108', { catalog: '/Version /2.0' }), 'pdf-2.0'],
    ['no output intent', invoice('Invoice 2109', { outputIntents: '' }), 'no-output-intent'],
    ['an empty list of output intents', invoice('Invoice 2110', { outputIntents: '[]' }), 'no-output-intent'],
    ['an output intent of another kind', invoice('Invoice 2111', { subtype: 'GTS_PDFX' }), 'no-output-intent'],
    ['two output intents', invoice('Invoice 2112', { outputIntents: '[6 0 R 6 0 R]' }), 'several-output-intents'],
    ['an output intent without a profile stream', invoice('Invoice 2113', { destOutputProfile: '<< /N 3 >>' }), 'no-profile'],
    ['a profile that cannot be decoded', invoice('Invoice 2114', { profileObject: { dict: '/N 3 /Filter /FlateDecode', stream: 'not compressed data' } }), 'no-profile'],
    ['another profile', invoice('Invoice 2115', { profile: rgbProfile(1) }), 'other-profile'],
    ['another condition identifier', invoice('Invoice 2116', { condition: 'Example Shop RGB' }), 'other-condition'],
    ['no condition identifier', invoice('Invoice 2117', { condition: null }), 'other-condition'],
  ];

  for (const [what, input, reason] of BREAKS) {
    it(`for ${what}: ${reason}, the input named`, async () => {
      const result = await merge([GOOD[0], input, GOOD[1]]);
      await expectNoClaim(result, reason, 1);
      // Each input's XMP and output intent are left out, and reported.
      for (const i of [0, 2]) expect(result.report.inputs[i].dropped.map((d) => d.kind)).toEqual(['metadata', 'output-intents']);
    });
  }

  it('names the first input that breaks the rule, with the first reason that applies to it', async () => {
    await expectNoClaim(await merge([invoice('Invoice 2201', { part: '3', outputIntents: '' }), invoice('Invoice 2202', { version: '2.0' })]), 'other-part', 0);
    await expectNoClaim(await merge([GOOD[0], GOOD[1], invoice('Invoice 2203', { profile: rgbProfile(2) }), invoice('Invoice 2204', { xmp: null })]), 'other-profile', 2);
    // The first input's profile and condition are the ones compared.
    await expectNoClaim(await merge([invoice('Invoice 2205', { profile: rgbProfile(3) }), GOOD[0], GOOD[1]]), 'other-profile', 1);
    // Inputs that claim nothing at all.
    await expectNoClaim(await merge([LETTER, GOOD[0]]), 'no-claim', 0);
  });

  it('with pdfa "drop", whatever the inputs claim', async () => {
    const result = await merge(GOOD, { pdfa: 'drop' });
    await expectNoClaim(result, 'not-requested', null);
    for (const report of result.report.inputs) expect(report.dropped.map((d) => d.kind)).toEqual(['metadata', 'output-intents']);
  });

  it('for one input given back as it was, which keeps its own claim', async () => {
    const result = await merge([GOOD[0]]);
    expect(Buffer.from(result.bytes).equals(Buffer.from(GOOD[0]))).toBe(true);
    expect(result.pdfa).toBeNull();
    expect(result.report).toMatchObject({ pdfaReason: 'unchanged', pdfaInput: 0 });
    expect((await inspect(result.bytes)).pdfa).toEqual(CLAIM);
  });

  it('when stopped at any point of the call, never resolving with data', async () => {
    // With the clock held the signal is read only at the library's fixed checks, so the counts are the same on every machine.
    const reads = await countReads((signal) => merge(GOOD, { signal }));
    // The floor: 604 reads of this call, counted on releases 0.7.1 and 0.8.0 with the clock held, by a signal that counts its reads (the
    // same 604 on both counts of the run). It is the whole count: a run of fewer reads cannot show a check that is missing, so a
    // library that makes fewer checks fails here. A change that adds or removes a check updates this number on purpose.
    expect(reads).toBeGreaterThanOrEqual(604);
    await withStillClock(async () => {
      for (let n = 0; n < reads; n += 1) await expect(merge(GOOD, { signal: abortAfter(n).signal })).rejects.toMatchObject({ code: 'ABORTED' });
    });
  });
});

describe('an output intent outside the accepted form', () => {
  /** An invoice whose output intent is object 60, with `extra` entries, and `objects` besides. */
  const badIntent = (title: string, extra: string, o: PdfaInvoiceOptions = {}): Uint8Array =>
    invoice(title, {
      ...o,
      outputIntents: '[60 0 R]',
      objects: [{ num: 60, body: `<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) /DestOutputProfile 7 0 R ${extra} >>` }, ...(o.objects ?? [])],
    });
  const NOTE = '(Example Shop, terms of delivery)';
  const LAYER = { num: 61, body: '<< /Type /OCG /Name (Prices) >>' };
  const BAD: [string, Uint8Array][] = [
    ['an entry a merge refuses anywhere (optional content)', badIntent('Invoice 2401', '/OC 61 0 R', { objects: [LAYER] })],
    ['a reference under another generation than the object in force', badIntent('Invoice 2402', '/Extra 61 1 R', { objects: [{ num: 61, body: NOTE }] })],
    ['an object it reaches with a key written twice', badIntent('Invoice 2403', '/Extra 61 0 R', { objects: [{ num: 61, body: '<< /Note (one) /Note (two) >>' }] })],
    ['a reference to the page tree', badIntent('Invoice 2404', '/Extra 2 0 R')],
    [
      'a damaged object found after another object it reaches was kept',
      badIntent('Invoice 2405', '/Extra [61 0 R 63 0 R]', { objects: [{ num: 61, body: NOTE }, { num: 62, body: '(x)' }, { num: 63, body: '<< /Note 62 1 R >>' }] }),
    ],
    ['an entry a merge refuses, with a profile the page uses too', badIntent('Invoice 2406', '/OC 61 0 R', { resources: '/ColorSpace << /CS0 [/ICCBased 7 0 R] >>', objects: [LAYER] })],
  ];
  /** An input whose page reaches an object equal to one the output intents above reach. */
  const noted = invoice('Invoice 2407', { resources: '/Properties << /P1 70 0 R >>', objects: [{ num: 70, body: NOTE }] });

  for (const [what, bad] of BAD) {
    it(`with ${what}: merges the input without the claim, as with pdfa "drop", and names it`, async () => {
      const inputs = [GOOD[0], bad, noted];
      const kept = await merge(inputs, { padToEven: true });
      await expectNoClaim(kept, 'bad-output-intent', 1);
      const dropped = await merge(inputs, { padToEven: true, pdfa: 'drop' });
      expect(Buffer.from(kept.bytes).equals(Buffer.from(dropped.bytes))).toBe(true);
      expect(kept.report.inputs).toEqual(dropped.report.inputs);
      // As the first input.
      await expectNoClaim(await merge([bad, GOOD[0]]), 'bad-output-intent', 0);
      // An earlier reason of the same input comes first; an earlier input that breaks the rule decides.
      await expectNoClaim(await merge([GOOD[0], bad, invoice('Invoice 2408', { part: null })]), 'bad-output-intent', 1);
      await expectNoClaim(await merge([GOOD[0], invoice('Invoice 2409', { profile: rgbProfile(4) }), bad]), 'other-profile', 1);
    });
  }

  it('still ends the call when it is stopped while that output intent is copied, never resolving with data', async () => {
    const inputs = [GOOD[0], BAD[4][1]];
    const reads = await countReads((signal) => merge(inputs, { signal }));
    // The floor: 436 reads of this call, counted on releases 0.7.1 and 0.8.0 with the clock held, by a signal that counts its reads (the
    // same 436 on both counts of the run). It is the whole count: a run of fewer reads cannot show a check that is missing, so a
    // library that makes fewer checks fails here. A change that adds or removes a check updates this number on purpose.
    expect(reads).toBeGreaterThanOrEqual(436);
    await withStillClock(async () => {
      for (let n = 0; n < reads; n += 1) await expect(merge(inputs, { signal: abortAfter(n).signal })).rejects.toMatchObject({ code: 'ABORTED' });
    });
  });

  it('is not the reason for an input that breaks the rule before its output intent is copied', async () => {
    const bad = badIntent('Invoice 2410', '/OC 61 0 R', { conformance: 'E', objects: [LAYER] });
    await expectNoClaim(await merge([GOOD[0], bad]), 'other-conformance', 1);
  });

  it('in a merger: the claim is decided again when that input is taken out, and the file is that of a merger without it', async () => {
    for (const [, bad] of BAD) {
      for (const at of [0, 1]) {
        const m = createMerger({ padToEven: true });
        const ids: number[] = [];
        for (const input of at === 0 ? [bad, GOOD[0], noted] : [GOOD[0], bad, noted]) ids.push((await m.add(input)).id);
        const size = m.size;
        const dropped = await merge(at === 0 ? [bad, GOOD[0], noted] : [GOOD[0], bad, noted], { padToEven: true, pdfa: 'drop' });
        expect(size).toBe(dropped.bytes.length);
        m.remove(ids[at]);
        const result = await m.finish();
        expect(result.pdfa).toEqual(CLAIM);
        const without = await merge([GOOD[0], noted], { padToEven: true });
        expect(Buffer.from(result.bytes).equals(Buffer.from(without.bytes))).toBe(true);
        expect(result.report).toEqual(without.report);
      }
    }
  });

  it('in a merger: with that input present, gives the bytes of pdfa "drop"', async () => {
    const m = createMerger();
    for (const input of [GOOD[0], BAD[0][1], GOOD[1]]) await m.add(input);
    const result = await m.finish();
    await expectNoClaim(result, 'bad-output-intent', 1);
    const dropped = await merge([GOOD[0], BAD[0][1], GOOD[1]], { pdfa: 'drop' });
    expect(Buffer.from(result.bytes).equals(Buffer.from(dropped.bytes))).toBe(true);
  });
});

describe('the language of a merged file', () => {
  const lang = (code: string | null, o: PdfaInvoiceOptions = {}): Uint8Array => invoice(`Invoice ${code ?? 'none'}`, { ...o, catalog: code === null ? '' : `/Lang (${code})` });

  async function langOf(inputs: Uint8Array[], options?: MergeOptions): Promise<{ lang: string | null; dropped: string[][] }> {
    const result = await merge(inputs, options);
    const value = (await catalogOf(result.bytes)).get('Lang');
    return { lang: value instanceof PdfString ? Buffer.from(value.bytes()).toString('latin1') : null, dropped: result.report.inputs.map((r) => r.dropped.map((d) => d.kind)) };
  }

  it('is the /Lang every input has, then not reported', async () => {
    expect(await langOf([lang('en-GB'), lang('en-GB'), lang('en-GB')])).toEqual({ lang: 'en-GB', dropped: [['metadata'], ['metadata'], ['metadata']] });
  });

  it('is left out, and reported for each input that had one, when one input has another or none', async () => {
    expect(await langOf([lang('en-GB'), lang('en-US')])).toEqual({ lang: null, dropped: [['metadata', 'language'], ['metadata', 'language']] });
    expect(await langOf([lang('en-GB'), lang(null), lang('en-GB')])).toEqual({ lang: null, dropped: [['metadata', 'language'], ['metadata'], ['metadata', 'language']] });
    expect(await langOf([lang(null), lang('en-GB')])).toEqual({ lang: null, dropped: [['metadata'], ['metadata', 'language']] });
  });

  it('follows the same rule when the merged file claims no PDF/A level', async () => {
    const gb = shop({ catalog: '/Lang (en-GB)' });
    expect(await langOf([gb, gb])).toEqual({ lang: 'en-GB', dropped: [[], []] });
    expect(await langOf([lang('en-GB'), lang('en-GB')], { pdfa: 'drop' })).toEqual({ lang: 'en-GB', dropped: [['metadata', 'output-intents'], ['metadata', 'output-intents']] });
    expect(await langOf([gb, LETTER])).toEqual({ lang: null, dropped: [['language'], []] });
  });
});

describe('claims besides PDF/A', () => {
  it('are named in the report with the input they came from, and not carried', async () => {
    const ua = invoice('Invoice 2301', { pdfua: true });
    const result = await merge([GOOD[0], ua, GOOD[1]]);
    expect(result.pdfa).toEqual(CLAIM);
    expect(result.report.inputs.map((r) => r.claims)).toEqual([[], ['pdf-ua'], []]);
    expect((await open(result.bytes)).readMetadata().xmp).not.toContain('pdfua');
    // Also when no claim is kept.
    expect((await merge([ua, LETTER], { pdfa: 'drop' })).report.inputs.map((r) => r.claims)).toEqual([['pdf-ua'], []]);
  });

  it('name an e-invoice declaration, whose invoice file is not carried either', async () => {
    const xmp = invoiceXmp({ pdfa: { part: 3, conformance: 'B' } });
    const declared = invoice('Invoice 2302', { xmp, pdfua: true });
    const result = await merge([GOOD[0], declared]);
    await expectNoClaim(result, 'other-part', 1);
    expect(result.report.inputs.map((r) => r.claims)).toEqual([[], ['e-invoice']]);
    const both = invoice('Invoice 2303', { xmp: xmp.replace('</rdf:RDF>', '<rdf:Description rdf:about="" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/" pdfuaid:part="1"/></rdf:RDF>') });
    expect((await merge([both, GOOD[0]])).report.inputs[0].claims).toEqual(['pdf-ua', 'e-invoice']);
  });

  it('do not name a PDF/UA part that is not one digit', async () => {
    const xmp = invoiceXmpWith('<rdf:Description rdf:about="" xmlns:ua="http://www.aiim.org/pdfua/ns/id/"><ua:part>x</ua:part></rdf:Description>');
    expect((await merge([invoice('Invoice 2304', { xmp }), GOOD[0]])).report.inputs[0].claims).toEqual([]);
  });

  it('do not name the PDF/A extension schema that describes the PDF/UA schema, which claims nothing', async () => {
    const described = invoice('Invoice 2305', { xmp: invoiceXmpWith(PDFUA_EXTENSION_SCHEMA) });
    expect((await inspect(described)).pdfa).toEqual(CLAIM);
    expect((await merge([described, GOOD[0]])).report.inputs[0].claims).toEqual([]);
    // A file that claims PDF/A-2 and PDF/UA-1 carries both the schema and the claim: the claim is named.
    const claimed = invoice('Invoice 2306', { conformance: 'A', pdfua: true });
    expect(text(claimed)).toContain('<pdfaSchema:namespaceURI>http://www.aiim.org/pdfua/ns/id/</pdfaSchema:namespaceURI>');
    expect((await inspect(claimed)).pdfa).toEqual({ part: 2, conformance: 'A' });
    expect((await merge([claimed, GOOD[0]])).report.inputs[0].claims).toEqual(['pdf-ua']);
  });
});

/** An XMP packet that claims PDF/A-2b, with `extra` in it. */
function invoiceXmpWith(extra: string): string {
  return `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" pdfaid:part="2" pdfaid:conformance="B"/>${extra}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
}
