// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The merger inside: pages copied in order with what they reach, inherited attributes made explicit, padding, equal
// objects kept once, cycles kept as they are, the same bytes for the same inputs, and the clock: an add stopped at
// any point leaves the merger as it was.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyInput, type Chunk, type CopyRules } from '../src/copy.ts';
import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { inspect, PdfToolsError } from '../src/index.ts';
import { checkDocument, InputRules, PAGE_DROPS } from '../src/mergeable.ts';
import { Merger } from '../src/merger.ts';
import { readArguments } from '../src/options.ts';
import { isName, PdfDict, PdfRef, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, doc, text } from './support/build.ts';
import { letter, logo, readBack, streamsWith } from './support/letters.ts';
import { abortAfter, countReads, withStillClock } from './support/still-clock.ts';
import { expectCode, hasTool, runOn } from './support/tools.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function merge(inputs: Uint8Array[], padToEven = false): Promise<Uint8Array> {
  const m = new Merger({ padToEven });
  for (const input of inputs) await m.add(input);
  return m.finish();
}

const refOf = (v: PdfValue | undefined): PdfRef => {
  expect(v).toBeInstanceOf(PdfRef);
  return v as PdfRef;
};

/** qpdf finds nothing wrong, and pdfinfo counts `pages` pages. */
function checkWithTools(bytes: Uint8Array, pages: number): void {
  if (hasTool('qpdf')) {
    const out = runOn('qpdf', (f) => ['--check', f], bytes);
    expect(out).toContain('No syntax or stream encoding errors found');
    expect(out).not.toMatch(/WARNING/i);
  }
  if (hasTool('pdfinfo')) expect(runOn('pdfinfo', (f) => [f], bytes)).toMatch(new RegExp(`Pages:\\s+${pages}\\n`));
}

const invoice = (title: string, pages: number, extra: Partial<Parameters<typeof letter>[0]> = {}): Uint8Array => letter({ title, pages, ...extra });

/**
 * Copies what the pages of `bytes` reach as the first input of a merger, with `room` bytes for it, counting the
 * streams whose data the copy takes; gives that count, and the error the copy ended with.
 */
async function copyCounting(bytes: Uint8Array, room: number): Promise<{ data: number; error: unknown }> {
  const snapshot = readArguments(bytes, {});
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  const { regular } = await drive(readPages(reader, catalog, 0, leaves), work);
  const { findings, inherited } = await drive(checkDocument(reader, analysis, catalog, leaves, regular, work), work);
  const rules = new InputRules(reader, leaves, findings);
  let data = 0;
  const counting: CopyRules = {
    reference: (ref, d) => rules.reference(ref, d),
    definition: (d) => rules.definition(d),
    cut: () => rules.cut(),
    objectSteps: (v) => rules.objectSteps(v),
    pageSteps: (p) => rules.pageSteps(p),
    data: (d) => {
      data += 1;
      return rules.data(d);
    },
  };
  const settings = { padToEven: false, pageDrops: PAGE_DROPS, rules: counting, objects: { room: 1_000_000, limit: 1_000_000 }, bytes: { room, limit: room }, inherited };
  try {
    await drive(copyInput(reader, work, catalog, leaves, { count: 0, find: () => undefined }, settings), work);
  } catch (error) {
    return { data, error };
  }
  return { data, error: undefined };
}

describe('the merger', () => {
  it('copies the pages in order, with /Parent leading to the merged page tree and the dropped page entries left out', async () => {
    const a = invoice('Invoice 1001 from Example Shop', 3, { firstPage: '/StructParents 0 /Thumb 9 0 R /Tabs /S' });
    const b = invoice('Letter to a customer', 2);
    const bytes = await merge([a, b]);
    const back = await readBack(bytes);
    expect(back.pages).toHaveLength(5);
    const tree = refOf(back.catalog.get('Pages'));
    for (const page of back.pages) {
      expect(refOf(page.node.get('Parent')).num).toBe(tree.num);
      expect(page.up?.up).toBeUndefined();
    }
    const first = back.pages[0].node;
    expect(first.has('StructParents')).toBe(false);
    expect(first.has('Thumb')).toBe(false);
    expect(isName(first.get('Tabs'), 'S')).toBe(true);
    // The content of each page as in its input, in order.
    const contents = back.pages.map((p) => text((back.reader.resolve(p.node.get('Contents')) as PdfDict).stream!.data));
    expect(contents.map((c) => /\((.*) - page (\d)\)/.exec(c)!.slice(1).join(' '))).toEqual([
      'Invoice 1001 from Example Shop 1',
      'Invoice 1001 from Example Shop 2',
      'Invoice 1001 from Example Shop 3',
      'Letter to a customer 1',
      'Letter to a customer 2',
    ]);
    // The document objects: a catalog with only the page tree, no Info, a classic table, /ID from the file's bytes.
    expect(back.catalog.entries.map(([k]) => k)).toEqual(['Type', 'Pages']);
    const t = text(bytes);
    expect(t.startsWith('%PDF-1.7\n')).toBe(true);
    expect(t).not.toContain('/Info');
    const xrefAt = t.lastIndexOf('\nxref\n') + 1;
    const id = createHash('sha256').update(bytes.subarray(0, xrefAt)).digest('hex').slice(0, 32).toUpperCase();
    expect(t.slice(xrefAt)).toMatch(new RegExp(`trailer\\n<</Size \\d+/Root 1 0 R/ID\\[<${id}><${id}>\\]>>\\nstartxref\\n${xrefAt}\\n%%EOF\\n$`));
    const inspection = await inspect(bytes);
    expect(inspection.pages).toBe(5);
    expect(inspection.structure).toMatchObject({ revisions: 1, repaired: false, hiddenObjects: 0, shadowedObjects: 0, xrefStreams: false, objectStreams: false });
    expect(inspection.metadata.infoFields).toEqual([]);
    checkWithTools(bytes, 5);
    if (hasTool('pdfinfo')) {
      const words = runOn('pdftotext', (f) => ['-f', '4', '-l', '4', f, '-'], bytes);
      expect(words).toContain('Letter to a customer - page 1');
    }
  });

  it('makes inherited /Resources, /MediaBox, /CropBox and /Rotate explicit on each page', async () => {
    // A registration form whose page tree holds the attributes: the root has the resources, a Letter box and a
    // quarter turn; a node below it a crop box; the second page has its own box, turn and resources.
    const form = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 /Resources 5 0 R /MediaBox [0 0 612 792] /Rotate 90 >>' },
        { num: 3, body: '<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count 1 /CropBox [10 10 500 700] >>' },
        { num: 4, body: '<< /Type /Page /Parent 3 0 R /Contents 7 0 R >>' },
        { num: 5, body: '<< /Font << /F1 8 0 R >> >>' },
        { num: 6, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Rotate 0 /Resources << /Font << /F1 8 0 R >> >> /Contents 7 0 R >>' },
        { num: 7, dict: '', stream: 'BT /F1 12 Tf 72 700 Td (Registration form) Tj ET\n' },
        { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
      ],
    });
    const bytes = await merge([form]);
    const back = await readBack(bytes);
    const [p1, p2] = back.pages.map((p) => p.node);
    // The merged tree holds no attribute: each page has its own.
    const tree = back.reader.resolve(back.catalog.get('Pages')) as PdfDict;
    expect(tree.entries.map(([k]) => k)).toEqual(['Type', 'Kids', 'Count']);
    expect(back.reader.resolve(p1.get('MediaBox'))).toEqual([0, 0, 612, 792]);
    expect(back.reader.resolve(p1.get('CropBox'))).toEqual([10, 10, 500, 700]);
    expect(p1.get('Rotate')).toBe(90);
    const res1 = back.reader.resolve(p1.get('Resources'));
    expect(res1).toBeInstanceOf(PdfDict);
    expect((res1 as PdfDict).has('Font')).toBe(true);
    expect(back.reader.resolve(p2.get('MediaBox'))).toEqual([0, 0, 595.28, 841.89]);
    expect(p2.has('CropBox')).toBe(false);
    expect(p2.get('Rotate')).toBe(0);
    expect((await inspect(bytes)).pageSizes).toEqual([
      { w: 612, h: 792, rotate: 90 },
      { w: 595.28, h: 841.89, rotate: 0 },
    ]);
    checkWithTools(bytes, 2);
    if (hasTool('pdfinfo')) {
      const info = runOn('pdfinfo', (f) => ['-f', '1', '-l', '2', '-box', f], bytes);
      expect(info).toMatch(/Page +1 rot: +90/);
      expect(info).toMatch(/Page +1 CropBox: +10\.00 +10\.00 +500\.00 +700\.00/);
      expect(info).toMatch(/Page +2 rot: +0/);
    }
  });

  it('writes a /Resources dictionary a node of the page tree holds once, referred to from each page below it', async () => {
    // A registration form whose page tree holds the resources itself, with a long note in them, and its pages none.
    const note = `How to fill in this form: ${'Fill in every field in capital letters. '.repeat(250)}`;
    const form = (pages: number): Uint8Array =>
      buildPdf({
        objects: [
          { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${10 + i} 0 R`).join(' ')}] /Count ${pages} /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> /Properties << /MC0 << /Note (${note}) >> >> >> >>` },
          { num: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
          { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 700 Td (Registration form) Tj ET\n' },
          ...Array.from({ length: pages }, (_, i) => ({ num: 10 + i, body: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' })),
        ],
      });
    const ten = await merge([form(10)]);
    const forty = await merge([form(40)]);
    const back = await readBack(forty);
    expect(back.pages).toHaveLength(40);
    const shared = new Set(back.pages.map((p) => refOf(p.node.get('Resources')).num));
    expect(shared.size).toBe(1);
    expect((back.reader.resolve(back.pages[39].node.get('Resources')) as PdfDict).has('Font')).toBe(true);
    // The note is written once, and each page more adds its page object, its kid and its table entry, not the
    // resources again (which take about 20,000 bytes as written).
    expect(text(forty).split(Buffer.from('How to fill in', 'latin1').toString('hex').toUpperCase()).length - 1).toBe(1);
    expect((forty.length - ten.length) / 30).toBeLessThan(130);
    checkWithTools(forty, 40);
  });

  it('stops copying an input once what it keeps is over the room for bytes, before the rest is copied', async () => {
    // An order form whose page reaches 40 stamps of about 8 KB each, all different.
    const stamps = Array.from({ length: 40 }, (_, i) => i);
    const order = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << ${stamps.map((i) => `/S${i} ${10 + i} 0 R`).join(' ')} >> >> /Contents 4 0 R >>` },
        { num: 4, dict: '', stream: 'q /S0 Do Q\n' },
        ...stamps.map((i) => ({ num: 10 + i, dict: '/Type /XObject /Subtype /Form /BBox [0 0 10 10]', stream: `% stamp ${i}\n${'0 0 1 rg 0 0 10 10 re f\n'.repeat(340)}` })),
      ],
    });
    const all = await copyCounting(order, 1_000_000);
    expect(all.error).toBeUndefined();
    expect(all.data).toBe(41);
    // Room for about five stamps: the copy stops at the stamp that passes it.
    const room = 5 * 8_300;
    const few = await copyCounting(order, room);
    expect(few.error).toBeInstanceOf(PdfToolsError);
    expect((few.error as PdfToolsError).details).toEqual({ limit: 'maxMergedBytes', value: room });
    expect(few.data).toBeLessThan(10);
  });

  it('pads each input with an odd page count with a blank A4 portrait page, with padToEven', async () => {
    const inputs = [invoice('Order 1', 1), invoice('Order 2', 2), invoice('Order 3', 3)];
    const m = new Merger({ padToEven: true });
    const added = [];
    for (const input of inputs) added.push(await m.add(input));
    expect(added).toMatchObject([
      { id: 0, pages: 1, padded: true },
      { id: 1, pages: 2, padded: false },
      { id: 2, pages: 3, padded: true },
    ]);
    expect(m.pages).toBe(8);
    const bytes = await m.finish();
    const back = await readBack(bytes);
    const blank = (i: number): boolean => !back.pages[i].node.has('Contents');
    expect(back.pages.map((_, i) => blank(i))).toEqual([false, true, false, false, false, false, false, true]);
    const pad = back.pages[1].node;
    expect(pad.entries.map(([k]) => k)).toEqual(['Type', 'Parent', 'MediaBox', 'Resources']);
    expect(pad.get('MediaBox')).toEqual([0, 0, 595.28, 841.89]);
    expect((pad.get('Resources') as PdfDict).entries).toEqual([]);
    checkWithTools(bytes, 8);
    // Without padToEven, no page is added.
    const plain = await merge(inputs);
    expect((await readBack(plain)).pages).toHaveLength(6);
    checkWithTools(plain, 6);
  });

  it('keeps a picture shared by letters once, and fonts that differ apart', async () => {
    const shop = logo(7);
    const sans = new Uint8Array(Buffer.from('a font program of Example Shop Sans'));
    const serif = new Uint8Array(Buffer.from('a font program of Example Shop Serif, another font'));
    const letters = [
      invoice('Invoice 2001', 2, { picture: shop, fontProgram: sans }),
      invoice('Invoice 2002', 1, { picture: shop, fontProgram: sans }),
      invoice('Invoice 2003', 3, { picture: shop, fontProgram: serif }),
      invoice('Invoice 2004', 1, { picture: logo(8), fontProgram: serif }),
    ];
    const bytes = await merge(letters);
    const back = await readBack(bytes);
    expect(back.pages).toHaveLength(7);
    // Two pictures (the shop's logo once, the other logo once); their decode parameters, equal in all, once.
    const images = streamsWith(back, 'Subtype', 'Image');
    expect(images).toHaveLength(2);
    expect(new Set(images.map((i) => refOf(i.get('DecodeParms')).num)).size).toBe(1);
    // Two font programs and two fonts: the letters that share one share it; the others have their own.
    expect(streamsWith(back, 'Subtype', 'Type1C')).toHaveLength(2);
    const fonts = [...back.objects.values()].filter((v) => v instanceof PdfDict && isName(v.get('Type'), 'Font'));
    expect(fonts).toHaveLength(2);
    // Every page leads to its own letter's picture and font.
    const xobject = (i: number): number => refOf(((back.reader.resolve(back.pages[i].node.get('Resources')) as PdfDict).get('XObject') as PdfDict).get('Logo')).num;
    expect([0, 2, 3, 6].map(xobject)).toEqual([xobject(0), xobject(0), xobject(0), xobject(6)]);
    expect(xobject(6)).not.toBe(xobject(0));
    checkWithTools(bytes, 7);
  });

  it('keeps every object in a cycle by identity, with the cycle as it was', async () => {
    // A made-up shop's invoice whose page shows a stamp, a form that uses the page's own resources (resources 3,
    // form 41, resources again); and a property list in the resources that names itself (42).
    const objects = [
      { num: 41, dict: '/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources 3 0 R', stream: 'BT /F1 9 Tf 0 0 Td (Paid) Tj ET\n' },
      { num: 42, body: '<< /Note (kept as it is) /Self 42 0 R >>' },
    ];
    const stamped = (title: string): Uint8Array =>
      buildPdf({
        objects: [
          { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, body: '<< /Type /Pages /Kids [10 0 R] /Count 1 >>' },
          { num: 3, body: '<< /Font << /F1 4 0 R >> /XObject << /Stamp 41 0 R >> /Properties << /Shop 42 0 R >> >>' },
          { num: 4, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
          { num: 10, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources 3 0 R /Contents 11 0 R >>' },
          { num: 11, dict: '', stream: `q /Stamp Do Q BT /F1 12 Tf 72 700 Td (${title}) Tj ET\n` },
          ...objects,
        ],
      });
    const bytes = await merge([stamped('Invoice 3001'), stamped('Invoice 3001')]);
    const back = await readBack(bytes);
    // Equal inputs, yet the cycle and the object that names itself are written once per input.
    const forms = streamsWith(back, 'Subtype', 'Form');
    expect(forms).toHaveLength(2);
    const selves = [...back.objects.entries()].filter(([, v]) => v instanceof PdfDict && v.has('Self'));
    expect(selves).toHaveLength(2);
    for (const [num, v] of selves) expect(refOf((v as PdfDict).get('Self')).num).toBe(num);
    // In each input the form's resources are that page's resources: the cycle as it was.
    for (const page of back.pages) {
      const resources = refOf(page.node.get('Resources'));
      const form = back.reader.resolve(((back.reader.resolve(resources) as PdfDict).get('XObject') as PdfDict).get('Stamp')) as PdfDict;
      expect(refOf(form.get('Resources')).num).toBe(resources.num);
    }
    // The font, in no cycle, is kept once.
    expect([...back.objects.values()].filter((v) => v instanceof PdfDict && isName(v.get('Type'), 'Font'))).toHaveLength(1);
    checkWithTools(bytes, 2);
  });

  it('keeps annotations by identity, each leading to its own page', async () => {
    const withLink = (): Uint8Array =>
      letter({
        title: 'A business letter',
        pages: 2,
        firstPage: '/Annots [40 0 R]',
        objects: [{ num: 40, body: '<< /Type /Annot /Subtype /Link /Rect [72 600 300 620] /Border [0 0 0] /P 10 0 R /Dest [12 0 R /Fit] >>' }],
      });
    const bytes = await merge([withLink(), withLink()]);
    const back = await readBack(bytes);
    const pageNums = back.pages.map((p) => refOf(p.via).num);
    const links = back.pages.filter((_, i) => i % 2 === 0).map((p) => back.reader.resolve(((p.node.get('Annots') as PdfValue[])[0])) as PdfDict);
    expect(new Set(links).size).toBe(2);
    links.forEach((link, k) => {
      expect(refOf(link.get('P')).num).toBe(pageNums[k * 2]);
      expect(refOf((link.get('Dest') as PdfValue[])[0]).num).toBe(pageNums[k * 2 + 1]);
    });
    checkWithTools(bytes, 4);
  });

  it('gives the same bytes for the same inputs, twice in one process and in another process', async () => {
    const inputs = [invoice('Invoice 4001', 3, { picture: logo(1) }), invoice('Invoice 4002', 2, { picture: logo(1) }), invoice('Invoice 4003', 1)];
    const one = await merge(inputs, true);
    const two = await merge(inputs, true);
    expect(Buffer.from(two).equals(Buffer.from(one))).toBe(true);

    // Another process, with the merger bundled as the package is built.
    const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
    await mkdir(cache, { recursive: true });
    const dir = await mkdtemp(join(cache, 'merge-'));
    try {
      const run = (file: string, args: string[], cwd: string): Promise<string> =>
        new Promise((resolve, reject) => {
          execFile(file, args, { cwd }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)));
        });
      await run(join(root, 'node_modules/.bin/tsdown'), ['src/merger.ts', '--no-config', '--format', 'esm', '--platform', 'node', '--out-dir', dir, '--log-level', 'error'], root);
      const files = await Promise.all(
        inputs.map(async (input, i) => {
          const f = join(dir, `in-${i}.pdf`);
          await writeFile(f, input);
          return f;
        }),
      );
      const script = `import { Merger } from ${JSON.stringify(join(dir, 'merger.mjs'))};
import { readFileSync, writeFileSync } from 'node:fs';
const m = new Merger({ padToEven: true });
for (const f of ${JSON.stringify(files)}) await m.add(readFileSync(f));
writeFileSync(${JSON.stringify(join(dir, 'out.pdf'))}, await m.finish());`;
      await run(process.execPath, ['--input-type=module', '-e', script], dir);
      const other = new Uint8Array(await readFile(join(dir, 'out.pdf')));
      expect(Buffer.from(other).equals(Buffer.from(one))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('keeps nothing that holds the input: every kept buffer is its own', async () => {
    const m = new Merger();
    await m.add(invoice('Invoice 5001', 2, { picture: logo(3), fontProgram: new Uint8Array(4096).fill(7) }));
    const chunks = (m as unknown as { store: { chunks: Chunk[] } }).store.chunks;
    expect(chunks).toHaveLength(1);
    const own = (b: ArrayBufferView): boolean => b.byteOffset === 0 && b.byteLength === b.buffer.byteLength;
    let streams = 0;
    for (const chunk of chunks) {
      for (const b of [chunk.bodies, chunk.bodyAt, chunk.slots, chunk.slotAt]) expect(own(b)).toBe(true);
      for (const d of chunk.data) {
        if (d === undefined) continue;
        streams += 1;
        expect(own(d)).toBe(true);
      }
    }
    expect(streams).toBeGreaterThanOrEqual(4);
  });
});

describe('the merger and the clock', () => {
  const first = invoice('Invoice 6001', 2, { picture: logo(5) });
  const middle = invoice('Invoice 6002', 3, { picture: logo(5), fontProgram: new Uint8Array(70_000).fill(3) });
  const last = invoice('Invoice 6003', 1, { picture: logo(5) });

  it('leaves the merger as it was when an add is stopped at any of its checks', async () => {
    const expected = await merge([first, last], true);
    // How many times an add of `middle` looks at its signal, all the way through (and how many an open of it does), with the
    // clock held: the signal is then read only at the library's fixed checks, the same on every machine.
    const total = await countReads(async (signal) => {
      const probe = new Merger({ padToEven: true });
      await probe.add(first);
      await probe.add(middle, { signal });
    });
    const opened = await countReads((signal) => inspect(middle, { signal }));
    // The floor: 54 reads of an add of `middle` (an open of it makes 4), counted on releases 0.7.1 and 0.8.0 with the clock held, by a signal that counts its reads (the
    // same 54 on both counts of the run). It is the whole count: a run of fewer reads cannot show a check that is missing, so a
    // library that makes fewer checks fails here. A change that adds or removes a check updates this number on purpose.
    expect(total).toBeGreaterThanOrEqual(54);
    // The checks of the copy come on top of those of the reading: the stops below reach into the copy.
    expect(total).toBeGreaterThan(opened + 10);
    await withStillClock(async () => {
      for (let n = 0; n < total; n += 1) {
        const m = new Merger({ padToEven: true });
        await m.add(first);
        const pages = m.pages;
        await expectCode(m.add(middle, { signal: abortAfter(n).signal }), 'ABORTED');
        expect(m.pages).toBe(pages);
        await m.add(last);
        const bytes = await m.finish();
        expect(Buffer.from(bytes).equals(Buffer.from(expected)), `stopped at check ${n + 1} of ${total}`).toBe(true);
      }
    });
  });

  it('leaves the merger as it was when an add runs out of time, and takes the next add', async () => {
    const big = letter({ title: 'Statement', pages: 1500 });
    const expected = await merge([first, last], true);
    for (const timeoutMs of [1, 3, 10]) {
      const m = new Merger({ padToEven: true });
      await m.add(first);
      let failed = false;
      try {
        await m.add(big, { timeoutMs });
      } catch (error) {
        expect((error as { code?: string }).code).toBe('TIMEOUT');
        failed = true;
      }
      if (!failed) continue;
      await m.add(last);
      expect(Buffer.from(await m.finish()).equals(Buffer.from(expected))).toBe(true);
    }
    // The same input in time is taken.
    const m = new Merger();
    await expect(m.add(big)).resolves.toMatchObject({ id: 0, pages: 1500, padded: false });
  });

  it('leaves the merger as it was when an input is refused', async () => {
    const expected = await merge([first, last]);
    const m = new Merger();
    await m.add(first);
    await expectCode(m.add(doc({ encrypt: { user: '', owner: 'shop owner' } })), 'ENCRYPTED');
    await expectCode(m.add(new Uint8Array(Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Font >>\nendobj\n'))), 'DAMAGED');
    await expectCode(m.add(new Uint8Array(Buffer.from('not a document'))), 'NOT_PDF');
    await m.add(last);
    expect(Buffer.from(await m.finish()).equals(Buffer.from(expected))).toBe(true);
  });

  it('refuses a second call while one runs, and any call after finish', async () => {
    const m = new Merger();
    const running = m.add(first);
    await expectCode(m.add(last), 'INVALID_ARGUMENT');
    await expectCode(m.finish(), 'INVALID_ARGUMENT');
    await running;
    await expectCode(new Merger().finish(), 'INVALID_ARGUMENT');
    await m.finish();
    await expectCode(m.add(last), 'INVALID_ARGUMENT');
    await expectCode(m.finish(), 'INVALID_ARGUMENT');
  });

  it('stops a finish on its signal and time limit, and leaves the merger as it was', async () => {
    const expected = await merge([first, middle, last]);
    const m = new Merger();
    for (const input of [first, middle, last]) await m.add(input);
    const counted = abortAfter(Number.MAX_SAFE_INTEGER);
    const probe = new Merger();
    for (const input of [first, middle, last]) await probe.add(input);
    await probe.finish({ signal: counted.signal });
    for (let n = 0; n < counted.reads(); n += 1) await expectCode(m.finish({ signal: abortAfter(n).signal }), 'ABORTED');
    expect(Buffer.from(await m.finish()).equals(Buffer.from(expected))).toBe(true);
  });
});
