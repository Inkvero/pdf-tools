// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Hybrid-reference files: a cross-reference table whose trailer names a cross-reference stream (/XRefStm) for the
// objects stored in object streams (support/hybrid.ts). The library reads the stored objects through /XRefStm
// when the table leaves them out; a free entry of the table wins over the stream, as for qpdf and pdf.js. What it
// reads is compared with what qpdf and pdf.js read.

import { open } from '../src/index.ts';
import { expectActive } from './support/kinds.ts';
import { HYBRID_FILE, HYBRID_TITLE, hybridDoc } from './support/hybrid.ts';
import { hasTool, runOn } from './support/tools.ts';

/** The form readers of /XRefStm read: the stored objects are not listed in the table. */
const absent = (): Uint8Array => hybridDoc({ compressed: 'absent' });
/** The stored objects marked free in the table: a free entry in the table wins over the stream, for qpdf and pdf.js too. */
const free = (): Uint8Array => hybridDoc({ compressed: 'free' });

describe('hybrid-reference files', () => {
  it('reads the objects stored in the object stream through /XRefStm when the table does not list them', async () => {
    const pdf = await open(absent());
    const result = pdf.inspect();
    expect(result.pages).toBe(1);
    expect(result.structure).toMatchObject({ revisions: 1, objectStreams: true, repaired: false, hiddenObjects: 0, shadowedObjects: 0 });
    expectActive(result, { javascript: 1, openAction: 1, embeddedFile: 1 });
    expect(pdf.readMetadata().info.Title).toBe(HYBRID_TITLE);
    const files = pdf.readEmbeddedFiles().files;
    expect(files.map((f) => [f.name, f.size, f.inNameTree])).toEqual([[HYBRID_FILE.name, HYBRID_FILE.content.length, true]]);
  });

  it('takes a free entry of the table over the stream, and still counts what the object stream holds', async () => {
    const pdf = await open(free());
    const result = pdf.inspect();
    expect(result.pages).toBe(1);
    expect(result.structure).toMatchObject({ revisions: 1, objectStreams: true, repaired: false });
    // Detection looks at every object stream, whatever the cross-reference sections say.
    expectActive(result, { javascript: 1, openAction: 1, embeddedFile: 1 });
    expect(pdf.readMetadata().info.Title).toBeUndefined();
    expect(pdf.readEmbeddedFiles()).toEqual({ files: [], complete: false });
  });

  it('marks the file repaired when the table lists a stored object at an offset that holds another object, and still counts the script', async () => {
    const pdf = await open(hybridDoc({ compressed: 'free', contradict: true }));
    expect(pdf.inspect().structure.repaired).toBe(true);
    expect(pdf.inspect().active.javascript).toBeGreaterThanOrEqual(1);
    expect(pdf.readEmbeddedFiles().complete).toBe(false);
  });
});

describe.skipIf(!hasTool('qpdf'))('hybrid-reference files against qpdf', () => {
  it('qpdf reads the stored objects through /XRefStm when the table does not list them', () => {
    const bytes = absent();
    expect(runOn('qpdf', (f) => ['--check', f], bytes)).toContain('No syntax or stream encoding errors found');
    expect(runOn('qpdf', (f) => ['--show-npages', f], bytes).trim()).toBe('1');
    expect(runOn('qpdf', (f) => ['--show-object=9', f], bytes)).toContain(HYBRID_TITLE);
  });

  it('qpdf takes the free entries of the table, as the library does', () => {
    expect(runOn('qpdf', (f) => ['--show-object=9', f], free())).not.toContain(HYBRID_TITLE);
  });
});

describe('hybrid-reference files against pdf.js (legacy build, in Node)', () => {
  /** What pdf.js reads: pages, title, attachments (name and size of the content) and whether there is a script. */
  const read = async (bytes: Uint8Array): Promise<{ pages: number; title: string | undefined; attachments: [string, number | null][]; scripts: boolean }> => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
    try {
      const d = await task.promise;
      const { info } = (await d.getMetadata()) as { info: { Title?: string } };
      const attachments: [string, number | null][] = [];
      for (const [id, a] of (await d.getAttachments()) ?? []) attachments.push([a.filename, (a.content ?? (await d.getAttachmentContent(id)))?.length ?? null]);
      return { pages: d.numPages, title: info.Title, attachments, scripts: await d.hasJSActions() };
    } finally {
      await task.destroy();
    }
  };

  it('pdf.js reads the same page count, title, attachment and script when the table does not list the stored objects', async () => {
    const bytes = absent();
    const ours = await open(bytes);
    expect(await read(bytes)).toEqual({ pages: 1, title: ours.readMetadata().info.Title, attachments: ours.readEmbeddedFiles().files.map((f) => [f.name, f.size]), scripts: true });
  });

  it('pdf.js takes the free entries of the table too: no title, and an attachment entry without content where the library lists none (and is not complete)', async () => {
    const got = await read(free());
    expect(got.pages).toBe(1);
    expect(got.title).toBeUndefined();
    expect(got.attachments.every(([, size]) => size === null)).toBe(true);
  });
});
