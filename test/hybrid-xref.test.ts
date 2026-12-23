// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Hybrid-reference files: a cross-reference table whose trailer names a cross-reference stream (/XRefStm) for the
// objects stored in object streams (support/hybrid.ts). The library reads the stored objects through /XRefStm,
// whether the table marks them free or leaves them out; what it reads is compared with what qpdf and pdf.js read.

import { inspect, open, readEmbeddedFiles } from '../src/index.ts';
import { expectActive } from './support/kinds.ts';
import { HYBRID_FILE, HYBRID_TITLE, hybridDoc } from './support/hybrid.ts';
import { hasTool, runOn } from './support/tools.ts';

const FORMS = [
  { name: 'the stored objects marked free in the table', bytes: () => hybridDoc({ compressed: 'free' }) },
  { name: 'the stored objects not listed in the table', bytes: () => hybridDoc({ compressed: 'absent' }) },
] as const;

describe('hybrid-reference files', () => {
  for (const form of FORMS) {
    it(`reads the objects stored in the object stream through /XRefStm, with ${form.name}`, async () => {
      const pdf = await open(form.bytes());
      const result = pdf.inspect();
      expect(result.pages).toBe(1);
      expect(result.structure).toMatchObject({ revisions: 1, objectStreams: true, repaired: false, hiddenObjects: 0, shadowedObjects: 0 });
      expectActive(result, { javascript: 1, openAction: 1, embeddedFile: 1 });
      expect(pdf.readMetadata().info.Title).toBe(HYBRID_TITLE);
      const files = pdf.readEmbeddedFiles().files;
      expect(files.map((f) => [f.name, f.size, f.inNameTree])).toEqual([[HYBRID_FILE.name, HYBRID_FILE.content.length, true]]);
    });
  }

  it('marks the file repaired when the table lists a stored object at an offset that holds another object, and still counts the script', async () => {
    const result = await inspect(hybridDoc({ compressed: 'free', contradict: true }));
    expect(result.structure.repaired).toBe(true);
    expect(result.active.javascript).toBe(1);
    expect((await readEmbeddedFiles(hybridDoc({ compressed: 'free', contradict: true }))).complete).toBe(false);
  });
});

describe.skipIf(!hasTool('qpdf'))('hybrid-reference files against qpdf', () => {
  for (const form of FORMS) {
    it(`qpdf reads ${form.name} without errors, as one page with the stored title`, () => {
      const bytes = form.bytes();
      expect(runOn('qpdf', (f) => ['--check', f], bytes)).toContain('No syntax or stream encoding errors found');
      expect(runOn('qpdf', (f) => ['--show-npages', f], bytes).trim()).toBe('1');
      expect(runOn('qpdf', (f) => ['--show-object=9', f], bytes)).toContain(HYBRID_TITLE);
    });
  }
});

describe('hybrid-reference files against pdf.js (legacy build, in Node)', () => {
  for (const form of FORMS) {
    it(`pdf.js reads the same page count, title, attachment and script with ${form.name}`, async () => {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const bytes = form.bytes();
      const ours = await open(bytes);
      const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
      try {
        const d = await task.promise;
        expect(d.numPages).toBe(ours.inspect().pages);
        const { info } = (await d.getMetadata()) as { info: { Title?: string } };
        expect(info.Title).toBe(ours.readMetadata().info.Title);
        const found = (await d.getAttachments()) as Map<string, { filename: string; content: Uint8Array }> | null;
        expect([...(found?.values() ?? [])].map((a) => [a.filename, a.content.length])).toEqual(ours.readEmbeddedFiles().files.map((f) => [f.name, f.size]));
        expect(await d.hasJSActions()).toBe(ours.inspect().active.javascript > 0);
      } finally {
        await task.destroy();
      }
    });
  }
});
