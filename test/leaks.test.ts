// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Results and errors never carry text from the file: no script, no URI, no file name, no metadata value.

import { inspect, open, PdfToolsError } from '../src/index.ts';
import { appendUpdate, doc, latin1, text } from './support/build.ts';
import { CASES, caseParts } from './support/kinds.ts';
import { attachmentDoc, invoiceXmp } from './support/attachments.ts';

/** Every marker the test files carry starts with one of these. */
const MARKERS = ['SECRET', 'secret.example'];

const noMarkers = (value: unknown): void => {
  const json = JSON.stringify(value, (_k, v: unknown) => (v instanceof Error ? { ...v, message: v.message } : v));
  for (const m of MARKERS) expect(json).not.toContain(m);
};

/** A document with every kind of active content, an Info dictionary and a custom key named with a marker. */
const everything = (): Uint8Array => {
  const objects = CASES.filter((c) => c.kind !== 'openAction').flatMap((c, i) => {
    const parts = caseParts(c);
    // Renumber each case's objects so they do not collide.
    const base = 100 + i * 20;
    return parts.objects!.map((o) => ({
      ...o,
      num: o.num + base,
      body: o.body?.replace(/(\d+) 0 R/g, (_, n: string) => `${Number(n) + base} 0 R`),
      dict: o.dict,
    }));
  });
  return doc({
    trailer: '/Info 9 0 R',
    catalog: '/Names << /JavaScript << /Names [{{SECRET-name}} 109 0 R] >> >> /OpenAction << /S /URI /URI {{https://secret.example.invalid}} >>',
    objects: [{ num: 9, body: '<< /Title {{SECRET-TITLE}} /SECRET-key {{SECRET-VALUE}} >>' }, ...objects],
  });
};

describe('no text from the file in results', () => {
  it('a document with every kind of active content', async () => {
    const pdf = await open(everything());
    const result = pdf.inspect();
    expect(Object.entries(result.active).every(([k, n]) => k === 'unresolved' || n >= 1)).toBe(true);
    noMarkers(result);
  });

  it('every case on its own', async () => {
    for (const c of CASES) noMarkers(await inspect(doc(caseParts(c))));
  });

  it('a document with embedded files: their names are only in readEmbeddedFiles', async () => {
    const pdf = await open(secretAttachments());
    noMarkers(pdf.inspect());
    const files = pdf.readEmbeddedFiles();
    expect(files.files.map((f) => f.name)).toEqual(['SECRET-invoice.xml', 'SECRET-logo.png']);
    expect(pdf.readMetadata().eInvoice?.documentFileName).toBe('SECRET-invoice.xml');
  });
});

/** Embedded files whose names, media types, relationships and XMP declaration carry markers. */
const secretAttachments = (): Uint8Array =>
  attachmentDoc({
    attachments: [
      { name: 'SECRET-invoice.xml', mediaType: 'text/SECRET-xml', relationship: 'SECRET-Data' },
      { name: 'SECRET-logo.png', content: 'a'.repeat(5000) },
    ],
    xmp: invoiceXmp({ props: { DocumentFileName: 'SECRET-invoice.xml', DocumentType: 'SECRET-TYPE' } }),
  });

describe('no text from the file in errors', () => {
  const failures: [string, () => Uint8Array, object?][] = [
    ['a truncated file', () => everything().subarray(0, 900)],
    ['a broken object', () => latin1(text(everything()).replace('/Title', '/Title ]]]'))],
    ['a file over the object limit', () => everything(), { limits: { maxObjects: 3 } }],
    ['a file over the value limit', () => everything(), { limits: { maxValues: 30 } }],
    ['a file over the depth limit', () => everything(), { limits: { maxDepth: 1 } }],
    ['an encrypted file without a password', () => doc({ ...caseParts(CASES[0]), encrypt: { user: 'SECRET-PASSWORD', owner: 'SECRET-OWNER' } })],
    ['an encrypted file with a wrong password', () => doc({ ...caseParts(CASES[0]), encrypt: { user: 'SECRET-PASSWORD', owner: 'SECRET-OWNER' } }), { password: 'SECRET-GUESS' }],
    ['embedded files over the stream limit', () => secretAttachments(), { limits: { maxStreamBytes: 100 } }],
    ['embedded files over the time limit', () => secretAttachments(), { limits: { timeoutMs: 1 } }],
    ['an update with a broken object', () => appendUpdate(everything(), { objects: [{ num: 9, body: '<< /Title {{SECRET-TITLE-2}} ]' }] })],
  ];
  for (const [name, make, options] of failures) {
    it(name, async () => {
      let caught: unknown;
      try {
        // Some damage is read now (marked repaired): then the result must not leak either.
        noMarkers(await inspect(make(), options));
        return;
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PdfToolsError);
      const e = caught as PdfToolsError;
      noMarkers({ message: e.message, details: e.details, stack: e.stack, cause: (e as { cause?: unknown }).cause });
      expect(JSON.stringify(e.details).length).toBeLessThan(200);
      expect(e.message.length).toBeLessThan(200);
    });
  }
});
