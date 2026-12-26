// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { open, PdfToolsError, stamp } from '../src/index.ts';
import { readArguments } from '../src/options.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf } from './support/build.ts';
import { availableReaders, darkPixels, extractText, render } from './support/readers.ts';
import { STAMP_CASES, stampCase, type StampCaseName } from './support/stamp-cases.ts';
import { expectCode } from './support/tools.ts';

const T = 'Beleg · Ayşe Yılmaz · durch Đorđe Čolić · 2026-12-22';

/**
 * Cases the stamp refuses as DAMAGED: contents that cannot be ended cleanly or are read differently, a page reached
 * through two paths, and files readers repair each in its own way (no sound last section).
 */
const REFUSED: ReadonlySet<StampCaseName> = new Set([
  'open-inline-image', 'closed-inline-image', 'extra-Q-1025', 'page-in-two-kids-inherited', 'stream-length',
  'startxref-nowhere', 'startxref-nowhere-updated', 'missing-xref-keyword', 'root-broken', 'prev-loop',
  'xref-short-subsection', 'xref-stream-no-W', 'xref-stream-short-rows', 'entry-offsets',
]);

/**
 * Readers that read the input's page tree otherwise than the reading does, so that their view of the stamped file
 * says nothing about the stamp: a kid that is no dictionary is refused by pdf.js and shown as a blank page by MuPDF;
 * Poppler leaves out a page written directly in /Kids.
 */
const READ_OTHERWISE: Partial<Record<StampCaseName, readonly string[]>> = {
  'page-kid-not-dict': ['pdfjs', 'mutool'],
  'direct-page-in-kids': ['poppler'],
};

/** `bytes` as the reading sees them: the reader, and each page (the version in force) in page order. */
async function readBack(bytes: Uint8Array): Promise<{ reading: Reading; pages: PageNode[] }> {
  const snapshot = readArguments(bytes, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  await drive(analyse(snapshot, work, reading), work);
  const leaves: PageNode[] = [];
  await drive(readPages(reading.reader!, reading.catalog!, undefined, leaves), work);
  return { reading: reading as Reading, pages: leaves };
}

const keysOf = (d: PdfDict): string[] => [...new Set(d.entries.map(([k]) => k))].sort();
const refText = (v: PdfValue | undefined): string => (v instanceof PdfRef ? `${v.num} ${v.gen} R` : String(v));

/** The decoded data of a stream given by reference (the stamp's streams are not compressed). */
function streamText(reading: Reading, v: PdfValue | undefined): string {
  const d = reading.reader.resolve(v);
  if (!(d instanceof PdfDict) || !d.stream) throw new Error(`not a stream: ${refText(v)}`);
  return Buffer.from(d.stream.data).toString('latin1');
}

/** A page's /Contents as written: reference texts, with the stamp's own streams named by role. */
function contentsOf(reading: Reading, page: PdfDict, firstNew: number): string[] {
  const c = reading.reader.resolve(page.get('Contents'));
  const list = Array.isArray(c) ? c : [page.get('Contents')];
  return list.map((v) => {
    if (!(v instanceof PdfRef) || v.num < firstNew) return refText(v);
    const s = streamText(reading, v);
    if (/^\n(q ?)+\n$/.test(s)) return 'open';
    if (/^\n(ET\n)?(Q ?)+\n$/.test(s)) return 'close';
    return 'stamp';
  });
}

/** The first new object number of the stamped file: one past the input's highest. */
async function firstNewOf(input: Uint8Array): Promise<number> {
  const { reading } = await readBack(input);
  return (await drive(reading.reader.highestObjectNumber(), reading.reader.work)) + 1;
}

test('every page carries the text, in every reader, for every generated case', { timeout: 300_000 }, async () => {
  for (const name of STAMP_CASES) {
    const input = stampCase(name);
    let opened: Awaited<ReturnType<typeof open>> | undefined;
    let openError: PdfToolsError | undefined;
    try {
      opened = await open(input);
    } catch (error) {
      openError = error as PdfToolsError;
    }
    if (openError) {
      // A file open() refuses is refused the same way.
      await expectCode(stamp(input, { text: T }), openError.code);
      continue;
    }
    if (REFUSED.has(name)) {
      await expectCode(stamp(input, { text: T }), 'DAMAGED');
      continue;
    }
    const { bytes, report } = await stamp(input, { text: T });
    expect(report.pages, name).toBe(opened!.pageCount);
    for (const tool of availableReaders()) {
      if (READ_OTHERWISE[name]?.includes(tool)) continue;
      const pages = await extractText(tool, bytes);
      expect(pages.length, `${name} ${tool}`).toBe(report.pages);
      for (const p of pages) expect(p.replace(/\s+/g, ' '), `${name} ${tool}`).toContain(T);
    }
  }
});

test('the stamp is deterministic', async () => {
  const input = stampCase('xref-table');
  const a = await stamp(input, { text: T });
  const b = await stamp(input, { text: T });
  expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
  // The input's own bytes come first, unchanged.
  expect(Buffer.from(a.bytes.subarray(0, input.length)).equals(Buffer.from(input))).toBe(true);
});

test('the page version keeps every other key, writes the inherited boxes and wraps the contents', async () => {
  const input = stampCase('inherited-resources-and-boxes');
  const before = await readBack(input);
  const { bytes } = await stamp(input, { text: 'x' });
  const after = await readBack(bytes);
  const firstNew = await firstNewOf(input);
  const page = after.pages[0].node;
  expect(keysOf(page)).toEqual(expect.arrayContaining(keysOf(before.pages[0].node)));
  expect(contentsOf(after.reading, page, firstNew)).toEqual(['open', '4 0 R', 'close', 'stamp']);
  expect(page.get('MediaBox')).toEqual([0, 0, 595, 842]);
  expect(page.get('CropBox')).toEqual([10, 10, 585, 832]);
  expect(page.get('Rotate')).toBe(90);
  expect(page.get('Resources')).toBeInstanceOf(PdfDict);
  // The page keeps its number and generation; the node above it has no new version.
  expect(after.pages[0].via).toEqual(before.pages[0].via);
  expect(after.reading.reader.definitionsOf(2)).toHaveLength(1);
});

test('every stream the stamp writes starts and ends with an end of line', async () => {
  for (const name of ['xref-table', 'extra-Q-2', 'open-BT', 'contents-array', 'no-contents', 'clipped-scaled-no-eol'] as const) {
    const input = stampCase(name);
    const firstNew = await firstNewOf(input);
    const { reading, pages } = await readBack((await stamp(input, { text: T })).bytes);
    for (const page of pages) {
      const c = reading.reader.resolve(page.node.get('Contents'));
      for (const v of Array.isArray(c) ? c : [page.node.get('Contents')]) {
        if (!(v instanceof PdfRef) || v.num < firstNew) continue;
        const s = streamText(reading, v);
        expect(s.startsWith('\n') && s.endsWith('\n'), `${name}: ${JSON.stringify(s.slice(0, 20))}`).toBe(true);
      }
    }
  }
});

test('missing /Contents gives [stamp]; a reference to an array is inlined; an array is kept', async () => {
  // The page of each case: in 'no-contents' it is the second page that has no /Contents.
  const cases: [StampCaseName, number, string[]][] = [
    ['no-contents', 1, ['stamp']],
    ['contents-indirect-array', 0, ['open', '4 0 R', '8 0 R', 'close', 'stamp']],
    ['contents-array', 0, ['open', '4 0 R', '8 0 R', 'close', 'stamp']],
  ];
  for (const [name, index, expected] of cases) {
    const input = stampCase(name);
    const firstNew = await firstNewOf(input);
    const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
    expect(contentsOf(reading, pages[index].node, firstNew), name).toEqual(expected);
  }
  // An empty array is kept: the wrap is written around nothing.
  const empty = buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 300] >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << >> /Contents [] >>' },
    ],
  });
  const { reading, pages } = await readBack((await stamp(empty, { text: 'x' })).bytes);
  expect(contentsOf(reading, pages[0].node, 4)).toEqual(['open', 'close', 'stamp']);
});

test('the font name is unused in the copied /Font and the copied /Resources are shallow', async () => {
  const input = stampCase('font-named-like-ours');
  const firstNew = await firstNewOf(input);
  const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
  const res = pages[0].node.get('Resources') as PdfDict;
  expect(res).toBeInstanceOf(PdfDict);
  expect(res.get('ProcSet')).toEqual([new PdfName('PDF'), new PdfName('Text')]);
  const fonts = res.get('Font') as PdfDict;
  expect(fonts).toBeInstanceOf(PdfDict);
  // Every original entry is the same value (references stay references); the stamp's font takes the next name.
  expect(refText(fonts.get('F1'))).toBe('5 0 R');
  expect(refText(fonts.get('IvStamp'))).toBe('5 0 R');
  const ours = fonts.get('IvStamp1');
  expect(ours).toBeInstanceOf(PdfRef);
  expect((ours as PdfRef).num).toBeGreaterThanOrEqual(firstNew);
  const type0 = reading.reader.resolve(ours) as PdfDict;
  expect(type0.get('Subtype')).toEqual(new PdfName('Type0'));
  // The stamp draws with that name.
  const stampRef = (reading.reader.resolve(pages[0].node.get('Contents')) as PdfValue[]).at(-1);
  expect(streamText(reading, stampRef)).toContain('/IvStamp1 ');
});

describe('page trees that readers read differently are refused as DAMAGED, naming the kind and the page', () => {
  const page = (extra: string): string => `<< /Type /Page ${extra} /Contents 4 0 R >>`;
  const content = { num: 4, dict: '', stream: 'BT /F1 12 Tf 20 200 Td (Page) Tj ET\n' };
  const font = { num: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' };
  const RES = '/Resources << /Font << /F1 5 0 R >> >>';
  const refused = async (input: Uint8Array, kind: keyof typeof PAGE_TREE_REASONS, at: number): Promise<void> => {
    const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
    expect(e.details).toEqual({ reason: PAGE_TREE_REASONS[kind], page: at });
  };

  it('a page object two paths reach with different inherited values; with equal ones it is stamped, counted twice', async () => {
    // The page's /Parent is the root, without the /Rotate and /CropBox the first listing node gives: refused at the
    // first path already, as a /Parent that leads to other values (a value absent along one path counts).
    await refused(stampCase('page-in-two-kids-inherited'), 'parent', 1);
    for (const [key, a, b] of [
      ['MediaBox', '[0 0 300 300]', '[0 0 400 300]'],
      ['CropBox', '[0 0 200 200]', '[0 0 250 200]'],
      ['Rotate', '90', '180'],
      ['Resources', '<< /Font << /F1 5 0 R >> >>', '<< /Font << /F2 5 0 R >> >>'],
    ] as const) {
      const two = (x: string, y: string): Uint8Array =>
        buildPdf({
          objects: [
            { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
            { num: 2, body: `<< /Type /Pages /Kids [10 0 R 11 0 R] /Count 2 /MediaBox [0 0 300 300] ${RES} >>` },
            { num: 3, body: page('/Parent 10 0 R') },
            content,
            font,
            { num: 10, body: `<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 /${key} ${x} >>` },
            { num: 11, body: `<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 /${key} ${y} >>` },
          ],
        });
      await refused(two(a, b), 'twoPaths', 2);
      const { report } = await stamp(two(a, a), { text: T });
      expect(report.pages, key).toBe(2);
    }
  });

  it('a page whose /Parent leads to other inherited values than the node listing it, or none, or a root with a /Parent', async () => {
    const tree = (pageParent: string, extra: { num: number; body: string }[] = [], root = ''): Uint8Array =>
      buildPdf({
        objects: [
          { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 300] ${RES} ${root} >>` },
          { num: 3, body: page(pageParent) },
          content,
          font,
          ...extra,
        ],
      });
    const other = { num: 9, body: '<< /Type /Pages /Kids [] /Count 0 /Rotate 90 >>' };
    await refused(tree('/Parent 9 0 R', [other]), 'parent', 1);
    await refused(tree('/Parent << /Type /Pages /Rotate 90 >>'), 'parent', 1);
    await refused(tree('/Parent 2 0 R', [other], '/Parent 9 0 R'), 'parent', 1);
    // A /Parent that leads to none of the values the listing node gives, or no /Parent: a key absent along one path
    // counts as a value of its own (readers that inherit through /Parent give such a page the default box).
    await refused(tree(''), 'parent', 1);
    await refused(tree('/Parent 9 0 R', [{ num: 9, body: '<< /Type /Pages /Kids [] /Count 0 >>' }]), 'parent', 1);
    await refused(tree('/Parent 9 0 R', [{ num: 9, body: `<< /Type /Pages /Kids [] /Count 0 ${RES} >>` }]), 'parent', 1);
    // A /Parent that leads to the same values, a key absent along both paths counting as the same, is stamped.
    const same = { num: 9, body: `<< /Type /Pages /Kids [] /Count 0 /MediaBox [0 0 300 300] ${RES} >>` };
    for (const input of [tree('/Parent 2 0 R'), tree('/Parent 9 0 R', [same]), tree(`/MediaBox [0 0 300 300] ${RES}`)]) {
      expect((await stamp(input, { text: T })).report.pages).toBe(1);
    }
    // Nothing of the four along either path (the page has its own /MediaBox and /Resources, no node has any): stamped,
    // with its /Parent naming another node, and with no /Parent.
    const bare = (pageParent: string, extra: { num: number; body: string }[] = []): Uint8Array =>
      buildPdf({
        objects: [
          { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
          { num: 3, body: `<< /Type /Page ${pageParent} /MediaBox [0 0 300 300] ${RES} /Contents 4 0 R >>` },
          content,
          font,
          ...extra,
        ],
      });
    for (const input of [bare('/Parent 9 0 R', [{ num: 9, body: '<< /Type /Pages /Kids [] /Count 0 >>' }]), bare('')]) {
      expect((await stamp(input, { text: T })).report.pages).toBe(1);
    }
    // Only along /Parent, or only along the listing node, a /CropBox refuses the page; on both, equal, it is stamped.
    const crop = '/CropBox [0 0 250 250]';
    await refused(tree('/Parent 9 0 R', [{ num: 9, body: `<< /Type /Pages /Kids [] /Count 0 /MediaBox [0 0 300 300] ${RES} ${crop} >>` }]), 'parent', 1);
    await refused(tree('/Parent 9 0 R', [same], crop), 'parent', 1);
    expect((await stamp(tree('/Parent 9 0 R', [{ num: 9, body: `<< /Type /Pages /Kids [] /Count 0 /MediaBox [0 0 300 300] ${RES} ${crop} >>` }], crop), { text: T })).report.pages).toBe(1);
  });

  it('/Resources null or not a dictionary on the page while a node above has usable ones', async () => {
    for (const value of ['null', '7', '[ ]', '99 0 R']) {
      const input = buildPdf({
        objects: [
          { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 300] ${RES} >>` },
          { num: 3, body: page(`/Parent 2 0 R /Resources ${value}`) },
          content,
          font,
        ],
      });
      await refused(input, 'resources', 1);
    }
    // Without resources above, such a page is stamped.
    const alone = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 300] >>' },
        { num: 3, body: page('/Parent 2 0 R /Resources null') },
        content,
      ],
    });
    expect((await stamp(alone, { text: T })).report.pages).toBe(1);
  });
});

test('a shared resource dictionary is not changed for other pages or objects', async () => {
  const input = stampCase('shared-resources');
  const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
  // Object 8, the shared resources, has no new version; each page has its own direct copy.
  expect(reading.reader.definitionsOf(8)).toHaveLength(1);
  for (const page of pages) {
    const res = page.node.get('Resources');
    expect(res).toBeInstanceOf(PdfDict);
    expect(refText(((res as PdfDict).get('Font') as PdfDict).get('F1'))).toBe('5 0 R');
  }
});

test('a direct page in /Kids and one page in two /Kids are each stamped once', async () => {
  for (const name of ['direct-page-in-kids', 'page-in-two-kids'] as const) {
    const input = stampCase(name);
    const { bytes, report } = await stamp(input, { text: 'Once' });
    for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p.match(/Once/g), `${name} ${tool}`).toHaveLength(1);
    expect(report.pages).toBe((await open(input)).pageCount);
  }
  // The direct page is stamped through a new version of the node that holds it.
  const input = stampCase('direct-page-in-kids');
  const firstNew = await firstNewOf(input);
  const { reading, pages } = await readBack((await stamp(input, { text: 'Once' })).bytes);
  expect(reading.reader.definitionsOf(2)).toHaveLength(2);
  expect(contentsOf(reading, pages[1].node, firstNew)).toEqual(['open', '7 0 R', 'close', 'stamp']);
  // The page held by reference is stamped by its own number.
  expect(reading.reader.definitionsOf(3)).toHaveLength(2);
});

test('a page without a usable media box gets the box every reader uses, and the stamp', async () => {
  // pdf.js, Poppler and MuPDF all draw such a page at 612 by 792.
  const input = stampCase('no-mediabox');
  const { bytes } = await stamp(input, { text: 'Letter' });
  const { pages } = await readBack(bytes);
  for (const page of pages) expect(page.node.get('MediaBox')).toEqual([0, 0, 612, 792]);
  for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p).toContain('Letter');
});

test('the contents walk: the q opened before, what closes after', async () => {
  const cases: [StampCaseName, string, string][] = [
    ['xref-table', '\nq\n', '\nQ\n'],
    ['extra-Q-2', '\nq q q\n', '\nQ\n'],
    ['extra-Q-then-state', '\nq q q\n', '\nQ\n'],
    ['open-BT', '\nq\n', '\nET\nQ\n'],
    ['non-nested-q-Q', '\nq q q\n', '\nQ Q Q\n'],
    ['q-and-Q-in-strings', '\nq\n', '\nQ\n'],
  ];
  for (const [name, openText, closeText] of cases) {
    const { reading, pages } = await readBack((await stamp(stampCase(name), { text: 'x' })).bytes);
    const list = reading.reader.resolve(pages[0].node.get('Contents')) as PdfValue[];
    expect(streamText(reading, list[0]), name).toBe(openText);
    expect(streamText(reading, list.at(-2)), name).toBe(closeText);
  }
  // At most 1,024 extra q are opened; contents that need more are DAMAGED.
  {
    const { reading, pages } = await readBack((await stamp(stampCase('extra-Q-1024'), { text: 'x' })).bytes);
    const list = reading.reader.resolve(pages[0].node.get('Contents')) as PdfValue[];
    expect(streamText(reading, list[0])).toBe(`\n${Array.from({ length: 1025 }, () => 'q').join(' ')}\n`);
    expect(streamText(reading, list.at(-2))).toBe('\nQ\n');
    expect((await expectCode(stamp(stampCase('extra-Q-1025'), { text: 'x' }), 'DAMAGED')).message).toMatch(/unbalanced/);
  }
  // A page whose contents hold an inline image, ended or not, is refused.
  for (const name of ['open-inline-image', 'closed-inline-image'] as const) {
    const e = await expectCode(stamp(stampCase(name), { text: 'x' }), 'DAMAGED');
    expect(e.details, name).toEqual({ reason: 'page contents with an inline image', page: 1 });
  }
});

describe('the contents walk closes marked content as every reader needs', () => {
  /** One page with `content`, and `catalog` and `resources` added to its catalog and its resources. */
  const page = (content: string, catalog = '', resources = '', extra: { num: number; body: string }[] = []): Uint8Array =>
    buildPdf({
      objects: [
        { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${catalog} >>` },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents 4 0 R >>` },
        { num: 4, dict: '', stream: content },
        ...extra,
      ],
    });
  const wrapOf = async (input: Uint8Array): Promise<[string, string]> => {
    const { reading, pages } = await readBack((await stamp(input, { text: 'x' })).bytes);
    const list = reading.reader.resolve(pages[0].node.get('Contents')) as PdfValue[];
    return [streamText(reading, list[0]), streamText(reading, list.at(-2))];
  };

  test('marked content left open is closed before the stamp, so optional content cannot hide it', async () => {
    expect(await wrapOf(page('/Span BMC /P << /MCID 0 >> BDC 1 0 0 rg 10 10 50 50 re f EMC\n'))).toEqual(['\nq\n', '\nEMC\nQ\n']);
    expect(await wrapOf(page('q BT /Span BMC\n'))).toEqual(['\nq\n', '\nET\nEMC\nQ Q\n']);
    // An EMC with nothing open is ignored by readers, and closes nothing here.
    expect(await wrapOf(page('EMC /Span BMC EMC EMC\n'))).toEqual(['\nq\n', '\nQ\n']);
    // Inside an array or an inline image's dictionary, BMC is no operator.
    expect(await wrapOf(page('[ /Span BMC ] pop\n'))).toEqual(['\nq\n', '\nQ\n']);

    // A page whose content leaves a sequence of an optional content group open, the group off: the stamp is drawn.
    const input = page(
      '/OC /oc1 BDC 0 0 1 rg 300 300 50 50 re f\n',
      '/OCProperties << /OCGs [5 0 R] /D << /OFF [5 0 R] >> >>',
      '/Properties << /oc1 5 0 R >>',
      [{ num: 5, body: '<< /Type /OCG /Name (Hidden) >>' }],
    );
    const { bytes } = await stamp(input, { text: 'MMMMMMMMMM', size: 12 });
    for (const tool of availableReaders().filter((t) => t !== 'pdfjs')) {
      // The stamp's line: 24 points from the left, its baseline 12 points above the bottom of the 842-point page.
      expect(darkPixels(await render(tool, bytes, 0), 24, 842 - 12 - 10, 24 + 90, 842 - 12), tool).toBeGreaterThan(50);
    }
  });
});

test('unbalanced q/Q and an open text object: the stamp is drawn where it belongs', async () => {
  const tools = availableReaders().filter((t) => t !== 'pdfjs');
  for (const name of ['extra-Q-then-state', 'extra-Q-5', 'open-BT', 'non-nested-q-Q'] as const) {
    const input = stampCase(name);
    const { bytes } = await stamp(input, { text: 'MMMMMMMMMM', size: 12 });
    for (const tool of tools) {
      const before = await render(tool, input, 0);
      const after = await render(tool, bytes, 0);
      // The stamp's line: 24 points from the left, its baseline 12 points above the bottom of the 842-point page.
      const region = [24, 842 - 12 - 10, 24 + 90, 842 - 12] as const;
      expect(darkPixels(before, ...region), `${name} ${tool} before`).toBe(0);
      expect(darkPixels(after, ...region), `${name} ${tool} after`).toBeGreaterThan(50);
    }
  }
});

test('the output cap: input + 1,024 bytes a page + maxAddedBytes, also for a file the reading repaired', async () => {
  // Many distinct letters, so that the font alone takes more than the allowance per page.
  const text = 'The quick brown fox jumps over the lazy dog · ÄÖÜ äöü ß · Ayşe Yılmaz · Đorđe Čolić · 0123456789';
  for (const [name, repaired] of [['xref-table', false], ['missing-endobj', true]] as const) {
    const input = stampCase(name);
    const { bytes, report } = await stamp(input, { text });
    expect(report.repaired, name).toBe(repaired);
    // The smallest maxAddedBytes that lets this output through.
    const least = bytes.length - input.length - 1024 * report.pages;
    expect(least, name).toBeGreaterThan(0);
    expect(Buffer.compare((await stamp(input, { text, limits: { maxAddedBytes: least } })).bytes, bytes), name).toBe(0);
    const e = await expectCode(stamp(input, { text, limits: { maxAddedBytes: least - 1 } }), 'LIMIT_EXCEEDED');
    expect(e.details.limit, name).toBe('maxAddedBytes');
  }
});

test('the report says what was done and what the file holds', async () => {
  const { report } = await stamp(stampCase('xref-table'), { text: 'x' });
  expect(report).toEqual({
    pages: 2,
    lines: 1,
    truncated: false,
    replaced: [],
    repaired: false,
    encrypted: false,
    signed: false,
    certifiedNoChanges: false,
    activeContent: [],
    pdfaClaim: false,
  });
  expect((await stamp(stampCase('missing-endobj'), { text: 'x' })).report.repaired).toBe(true);
});

test('a stream listed among /Kids is no page: it is left as it is, and the page beside it is stamped', async () => {
  const input = buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 1 /MediaBox [0 0 300 300] >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>' },
      { num: 4, dict: '', stream: 'q 100 0 0 100 0 0 cm /Im0 Do Q\n' },
      { num: 5, dict: '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', stream: '\x80' },
    ],
  });
  const { bytes } = await stamp(input, { text: 'Kids' });
  const { reading } = await readBack(bytes);
  expect(reading.reader.definitionsOf(5)).toHaveLength(1);
  expect(reading.reader.definitionsOf(3)).toHaveLength(2);
  for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p).toContain('Kids');
});
