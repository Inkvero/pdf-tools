// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The checks a merge makes of what a page reaches, made in steps: the same value and the same findings as the checks
// made at once, with a step after every 4,096 values looked at; the same first fault in a file with two; and the merge
// of a page whose resources refer to large arrays gives the bytes and the report it gave before the checks were made in
// steps. The checks of the whole input give steps too, counted by the entries they look at: the name trees of the
// catalog, each looked into once however many entries of /Names lead to it; the search for signatures; the inherited
// attributes of large nodes of the page tree; the filters of a PDF/A output intent's profile, read in steps as they are
// read at once; the merge's own walk of the page tree, by kids. The definitions of an object stream are looked through
// once, however many of its objects the pages reach, and the merged file's catalog is written in steps however long its
// /Lang. The inputs are made in code.

import { createHash } from 'node:crypto';
import { copyInput } from '../src/copy.ts';
import { analyse, readPages, type Analysis, type PageNode, type Reading } from '../src/document.ts';
import { createMerger, defaultLimits, merge, PdfToolsError, type MergeDrop, type MergeResult } from '../src/index.ts';
import { filtersOf, filtersOfSteps } from '../src/filters.ts';
import { readPdfaFacts, type PdfaFacts } from '../src/merge-pdfa.ts';
import { checkDocument, Findings, inheritance, InputRules, PAGE_DROPS, type Inheritance } from '../src/mergeable.ts';
import { Merger } from '../src/merger.ts';
import { readArguments, type OptionsSnapshot } from '../src/options.ts';
import { Reader, type Definition } from '../src/reader.ts';
import type { Limits } from '../src/types.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, flate, type PdfObject } from './support/build.ts';
import { pdfaInvoice, rgbProfile } from './support/pdfa.ts';
import { writtenBy } from './support/producer.ts';
import { expectCode } from './support/tools.ts';
import { LETTER, shop } from './support/shop.ts';

/** `bytes` read as a merge reads an input: the reader and the pages. */
async function read(bytes: Uint8Array): Promise<{ reader: Reader; leaves: PageNode[] }> {
  const snapshot = readArguments(bytes, {});
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  const { regular } = await drive(readPages(reader, catalog, 0, leaves), work);
  await drive(checkDocument(reader, analysis, catalog, leaves, regular, work), work);
  return { reader, leaves };
}

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

/** The values in `v`: each element of an array and each value of a dictionary, at every depth. */
function valuesIn(v: PdfValue): number {
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + 1 + valuesIn(x), 0);
  if (v instanceof PdfDict) return v.entries.reduce((n: number, [, x]) => n + 1 + valuesIn(x), 0);
  return 0;
}

/** A one-page catalogue of a made-up shop whose page refers, through its resources, to objects 10 on (`bodies`). */
function catalogue(bodies: string[], page = ''): Uint8Array {
  const refs = bodies.map((_, i) => `/P${i} ${10 + i} 0 R`).join(' ');
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Properties << ${refs} >> >> /Contents 4 0 R ${page}>>` },
    { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Spring catalogue) Tj ET\n' },
    ...bodies.map((body, i) => ({ num: 10 + i, body })),
  ];
  return buildPdf({ objects });
}

/** `n` item dictionaries, every third with associated files (which a merge leaves out), every fifth with a list in it. */
const items = (n: number): string =>
  Array.from({ length: n }, (_, i) => (i % 3 === 0 ? `<</Item ${i} /AF []>>` : i % 5 === 0 ? `<</Item ${i} /Sizes [1 2 3]>>` : `<</Item ${i}>>`)).join(' ');

describe('the checks of what a page reaches, in steps', () => {
  it('give the value and the findings the checks at once give, with a step after every 4,096 values', async () => {
    const bodies = [
      // Changed (entries left out), at three depths, with a flat array of more than 1,024 values inside.
      `[${items(12_000)} [${items(3_000)} [${'7 '.repeat(5_000)}]] << /Rows [${items(2_000)}] /Note (spring) >>]`,
      // Nothing to change: the same value back.
      `<< /Rows [${Array.from({ length: 9_000 }, (_, i) => `<</Item ${i} /Sizes [${i} 2]>>`).join(' ')}] /Count 9000 >>`,
      // Small and flat.
      '[1 2 3]',
    ];
    const { reader, leaves } = await read(catalogue(bodies, '/Tabs /S'));
    for (let i = 0; i < bodies.length; i += 1) {
      const value = reader.resolve(new PdfRef(10 + i, 0));
      const atOnce = new Findings();
      const inSteps = new Findings();
      const expected = new InputRules(reader, leaves, atOnce).object(value);
      const stepped = run(new InputRules(reader, leaves, inSteps).objectSteps(value));
      expect(stepped.value, `object ${10 + i}`).toEqual(expected);
      if (expected === value) expect(stepped.value).toBe(value);
      else expect(stepped.value).not.toBe(value);
      expect(inSteps.dropped()).toEqual(atOnce.dropped());
      expect(stepped.steps, `object ${10 + i}`).toBeGreaterThanOrEqual(Math.floor(valuesIn(value) / 4096));
    }
    const page = leaves[0].node;
    const atOnce = new Findings();
    const inSteps = new Findings();
    const stepped = run(new InputRules(reader, leaves, inSteps).pageSteps(page));
    expect(stepped.value).toEqual(new InputRules(reader, leaves, atOnce).page(page));
    expect(inSteps.dropped()).toEqual(atOnce.dropped());
  });

  it('give a step for each look into a large action that many link annotations share', async () => {
    // 2,000 links of a made-up shop's catalogue to its first page, all through one go-to action of 20,000 entries more.
    const links = 2_000;
    const extra = Array.from({ length: 20_000 }, (_, i) => `/K${i} 0`).join(' ');
    const bodies = [
      `[${Array.from({ length: links }, () => '<</Type /Annot /Subtype /Link /A 11 0 R>>').join(' ')}]`,
      `<< /S /GoTo /D [3 0 R /Fit] ${extra} >>`,
    ];
    const { reader, leaves } = await read(catalogue(bodies));
    const value = reader.resolve(new PdfRef(10, 0));
    const atOnce = new Findings();
    const inSteps = new Findings();
    const expected = new InputRules(reader, leaves, atOnce).object(value);
    const stepped = run(new InputRules(reader, leaves, inSteps).objectSteps(value));
    expect(stepped.value).toEqual(expected);
    expect(stepped.value).toBe(value);
    expect(inSteps.dropped()).toEqual(atOnce.dropped());
    // Each link looks through the action four times: far more than a step's 4,096 values, so a step follows each link.
    // Counted by the link's own entries alone, the array would give one step.
    expect(stepped.steps).toBeGreaterThanOrEqual(links - 1);
  });

  it('check a value nested 20,000 deep without running out of stack', async () => {
    const { reader, leaves } = await read(catalogue(['[1 2 3]']));
    // [[[…<< /Item 1 /AF [] >>…]]], built in memory: the checks leave /AF out, so every level is made anew.
    const depth = 20_000;
    let deep: PdfValue = new PdfDict([['Item', 1], ['AF', []]]);
    for (let i = 0; i < depth; i += 1) deep = [deep];
    const findings = new Findings();
    const stepped = run(new InputRules(reader, leaves, findings).objectSteps(deep));
    let v: PdfValue = stepped.value;
    let w: PdfValue = deep;
    for (let i = 0; i < depth; i += 1) {
      expect(Array.isArray(v) && v.length === 1 && v !== w).toBe(true);
      v = (v as PdfValue[])[0];
      w = (w as PdfValue[])[0];
    }
    expect(v).toEqual(new PdfDict([['Item', 1]]));
    expect(findings.dropped()).toEqual([{ kind: 'attachments', reason: 'page-data', count: 1 }]);
  });

  it('merge what a page refers to nested deep, with maxDepth raised, as the checks at once did', async () => {
    // Arrays nested 1,900 and 2,000 deep, dictionaries 1,150 and 1,300 deep: well inside what the writer takes, but
    // past what checks that recursed through generators took.
    const cases: [string, string, number][] = [
      ['[', ']', 1_900],
      ['[', ']', 2_000],
      ['<< /Rows ', ' >>', 1_150],
      ['<< /Rows ', ' >>', 1_300],
    ];
    for (const [open, close, depth] of cases) {
      const list = catalogue([`${open.repeat(depth)}<< /Item 1 /AF [] >>${close.repeat(depth)}`]);
      const merged = await merge([LETTER, list, LETTER], { limits: { maxDepth: depth + 10 } });
      expect(merged.report.inputs[1].dropped, `${open.trim()} ${depth}`).toEqual([{ kind: 'attachments', reason: 'page-data', count: 1 }]);
    }
  });

  it('find the same fault first in a file with two: the one the first reference leads to, inside a large array', async () => {
    // Object 10 holds, at the end of a large array, a dictionary with optional content (refused); object 11 is referred
    // to with the wrong generation (damaged). The first is met first, as it was when the checks were made at once.
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Properties << /List [10 0 R 11 1 R] >> >> /Contents 4 0 R >>' },
        { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Price list) Tj ET\n' },
        { num: 10, body: `[${items(20_000)} <</Item 1 /OC 12 0 R>>]` },
        { num: 11, body: '<< /Item 2 >>' },
        { num: 12, body: '<< /Type /OCG /Name (Prices) >>' },
      ],
    });
    const error = await expectCode(merge([LETTER, bytes, LETTER]), 'NOT_MERGEABLE');
    expect(error.details).toMatchObject({ reason: 'optional-content', input: 1 });
  });

  it('give a merge of a page that refers to large arrays the bytes and the report it had before', async () => {
    const bodies = Array.from({ length: 4 }, (_, k) => `[${items(15_000 + k)}]`);
    const list = catalogue(bodies);
    const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
    const merged = await merge([LETTER, list, LETTER]);
    expect(sha(merged.bytes)).toBe(PINNED.merge);
    expect(merged.report).toEqual(PINNED.report);
    const m = createMerger({ padToEven: true });
    await m.add(list);
    await m.add(LETTER);
    expect(sha((await m.finish()).bytes)).toBe(PINNED.merger);
  });
});

/** What the merges above gave when the checks were made at once (0.4.0). */
const PINNED = {
  merge: '353522c3db7f995d330b5dd74dbc8649f1d6387bc1c6c2d0e786daa8f369be57',
  report: {
    inputs: [
      { pages: 1, padded: false, unchanged: false, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] },
      { pages: 1, padded: false, unchanged: false, dropped: [{ kind: 'attachments', reason: 'page-data', count: 20_003 }], attachments: [], replacedDefinitions: 0, claims: [] },
      { pages: 1, padded: false, unchanged: false, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] },
    ],
    pdfaReason: 'no-claim',
    pdfaInput: 0,
  },
  merger: 'ebd268b62b7266e0e22d9329dabcaec3123b3d80f4a5cb1e0eb5803b462a5c43',
};

/** `bytes` read as a merge reads an input, up to its checks of the whole input: what `checkDocument` takes. */
async function opened(bytes: Uint8Array, limits: Partial<Limits> = {}): Promise<{ reader: Reader; analysis: Analysis; catalog: PdfDict; leaves: PageNode[]; regular: boolean; work: Work }> {
  const snapshot = readArguments(bytes, { limits });
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  const { regular } = await drive(readPages(reader, catalog, 0, leaves), work);
  return { reader, analysis, catalog, leaves, regular, work };
}

/** The checks of the whole input that a merge makes of `o`, run to the end: their value and how many steps they gave. */
const checked = (o: Awaited<ReturnType<typeof opened>>): { value: { findings: Findings; inherited: Inheritance }; steps: number } =>
  run(checkDocument(o.reader, o.analysis, o.catalog, o.leaves, o.regular, o.work));

/** `n` entries `/<prefix><i> <value>`. */
const entries = (n: number, prefix: string, value: string): string => Array.from({ length: n }, (_, i) => `/${prefix}${i} ${value}`).join(' ');

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/**
 * A made-up shop's invoice whose catalog's /Names is object `names`: object 5 holds 20,000 entries that all lead to
 * the tree of object 6 (20,000 entries more, then /Names with one entry), object 7 one entry that leads there.
 */
const namedInvoice = (names: 5 | 7): Uint8Array =>
  shop({
    catalog: `/Names ${names} 0 R`,
    objects: [
      { num: 5, body: `<< ${entries(20_000, 'Tree', '6 0 R')} >>` },
      { num: 6, body: `<< ${entries(20_000, 'K', '0')} /Names [(terms) 8 0 R] >>` },
      { num: 7, body: '<< /Tree0 6 0 R >>' },
      { num: 8, body: '<< /Item 1 >>' },
    ],
  });

/**
 * A made-up shop's invoice whose catalog's /Names, object 5, holds 20 entries: each leads to a tree of its own, or with
 * `shared` all lead to the first. The trees are objects 10 to 29, each of 5,000 entries, then /Names with one entry.
 */
const treesInvoice = (shared: boolean): Uint8Array =>
  shop({
    catalog: '/Names 5 0 R',
    objects: [
      { num: 5, body: `<< ${Array.from({ length: 20 }, (_, i) => `/Tree${i} ${shared ? 10 : 10 + i} 0 R`).join(' ')} >>` },
      ...Array.from({ length: 20 }, (_, i) => ({ num: 10 + i, body: `<< ${entries(5_000, 'K', '0')} /Names [(terms) 8 0 R] >>` })),
      { num: 8, body: '<< /Item 1 >>' },
    ],
  });

/** A registration form whose catalog's /Names is one dictionary of 99,990 entries, each a reference to that dictionary itself (1.4 MB). */
const selfNamedForm = (): Uint8Array =>
  shop({
    catalog: '/Names 5 0 R',
    content: 'BT /F1 12 Tf 72 760 Td (Registration form) Tj ET\n',
    objects: [{ num: 5, body: `<< ${entries(99_990, 'T', '5 0 R')} >>` }],
  });

/**
 * A made-up shop's invoice whose page reaches objects of one object stream, number 6: `annots` annotations through
 * its /Annots, `rows` dictionaries through its resources, and the `/Length` of each of `lengths` streams its resources
 * refer to. `before` definitions of number 6 come first in the file, replaced by the object stream.
 */
function streamedInvoice(before: number, o: { annots?: number; rows?: number; lengths?: number }): Uint8Array {
  const { annots = 0, rows = 0, lengths = 0 } = o;
  const annotNums = Array.from({ length: annots }, (_, i) => 200 + i);
  const rowNums = Array.from({ length: rows }, (_, i) => 200 + annots + i);
  const lengthNums = Array.from({ length: lengths }, (_, i) => 200 + annots + rows + i);
  const refs = (nums: number[]): string => nums.map((n) => `${n} 0 R`).join(' ');
  const data = (i: number): string => `Row ${i} of the price list\n`;
  return shop({
    page: annots > 0 ? `/Annots [${refs(annotNums)}]` : '',
    resources: `/Properties << /Rows [${refs(rowNums)}] /Data [${refs(lengthNums.map((_, i) => 1000 + i))}] >>`,
    objects: [
      ...Array.from({ length: before }, () => ({ num: 6, body: '0' })),
      ...lengthNums.map((n, i) => ({ num: 1000 + i, dict: '', stream: data(i), length: `${n} 0 R` })),
    ],
    objectStreams: [
      {
        num: 6,
        members: [
          ...annotNums.map((num) => ({ num, body: '<< /Type /Annot /Subtype /Square /Rect [0 0 10 10] >>' })),
          ...rowNums.map((num, i) => ({ num, body: `<< /Item ${i} >>` })),
          ...lengthNums.map((num, i) => ({ num, body: `${data(i).length}` })),
        ],
      },
    ],
  });
}

/** A registration form of one page under a chain of `depth` nodes of the page tree, each with `extra` entries more that no check refuses. */
function chainedForm(depth: number, extra: number): Uint8Array {
  const more = entries(extra, 'K', '0');
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 10 0 R >>' }];
  for (let i = 0; i < depth; i += 1) {
    const kid = i + 1 < depth ? 11 + i : 3;
    objects.push({ num: 10 + i, body: `<< /Type /Pages ${i > 0 ? `/Parent ${9 + i} 0 R` : ''} /Kids [${kid} 0 R] /Count 1 ${more} >>` });
  }
  objects.push({ num: 3, body: `<< /Type /Page /Parent ${9 + depth} 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>` });
  objects.push({ num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Registration form) Tj ET\n' });
  return buildPdf({ objects });
}

/**
 * A made-up shop's invoice that claims PDF/A-2b, whose output intent's ICC profile has the entries `filters` (/Filter
 * and /DecodeParms): object 60 is the name /FlateDecode and object 61 null, for them to refer to.
 */
const profiledInvoice = (filters: string): Uint8Array =>
  pdfaInvoice({
    profileObject: { dict: `/N 3 ${filters}`, stream: flate(rgbProfile()) },
    objects: [
      { num: 60, body: '/FlateDecode' },
      { num: 61, body: 'null' },
    ],
  });

/** What 0.4.0 gave for merges of the invoices above: the first with 20,000 filters, then 20,000 decode parameters; and the second then a plain one. */
const PROFILED = {
  merged: '89e16457d69fae53d9c07d4185a4b29bfb449e61d97b58f6dcd2fd03d93229d1',
  kept: 'a561a168f72f34f4e956b0d7f33641842bb2a7b59c0efecb4ee2a10a71261d1a',
};

/** A one-page ticket whose page tree's /Kids holds the page, then `kids` references to a chain of `hops` references that ends in null. */
const kidsTicket = (kids: number, hops: number): Uint8Array =>
  buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R ${'10 0 R '.repeat(kids)}] /Count 1 >>` },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>' },
      { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Ticket 7) Tj ET\n' },
      ...Array.from({ length: hops }, (_, i) => ({ num: 10 + i, body: i + 1 < hops ? `${11 + i} 0 R` : 'null' })),
    ],
  });

/** The definitions the copy of `bytes`'s pages looks through, in all: the lengths of the lists `definitionsOf` gives it. */
async function definitionsLooked(bytes: Uint8Array): Promise<{ looked: number; definitions: number }> {
  const o = await opened(bytes);
  const { findings, inherited } = checked(o).value;
  const { reader } = o;
  const definitionsOf = reader.definitionsOf.bind(reader);
  let looked = 0;
  reader.definitionsOf = (num: number): Definition[] => {
    const list = definitionsOf(num);
    looked += list.length;
    return list;
  };
  const copied = run(
    copyInput(reader, o.work, o.catalog, o.leaves, { count: 0, find: () => undefined }, {
      padToEven: false,
      pageDrops: PAGE_DROPS,
      rules: new InputRules(reader, o.leaves, findings),
      objects: { room: 2_000_000, limit: 2_000_000 },
      bytes: { room: 500_000_000, limit: 500_000_000 },
      inherited,
    }),
  );
  expect(copied.value.pages.length).toBe(1);
  return { looked, definitions: reader.defs.length };
}

describe('the checks of the whole input, in steps', () => {
  it('look through the definitions of an object stream once, however many of its objects the pages reach', async () => {
    // 2,000 definitions of number 6, then the object stream 6, whose 600 objects the page reaches: 250 annotations,
    // 250 dictionaries its resources refer to, and the lengths of 100 streams they refer to. Each object's check, and
    // each stream's length, used to look through all 2,001 again.
    const bytes = streamedInvoice(2_000, { annots: 250, rows: 250, lengths: 100 });
    const { looked, definitions } = await definitionsLooked(bytes);
    expect(looked).toBeLessThanOrEqual(2 * definitions);
    // The bytes and the report 0.4.0 gave.
    const merged = await merge([LETTER, bytes, LETTER]);
    expect(sha256(merged.bytes)).toBe('dee7da45b76592a9885e176661ed7235c1ccfea5f31a5e39c99da3228bdf28e9');
    expect(merged.report.inputs[1]).toEqual({ pages: 1, padded: false, unchanged: false, dropped: [], attachments: [], replacedDefinitions: 2_000, claims: [] });
  });

  it('look through the definitions of an object stream once for 4,096 annotations in it after 100,000 definitions of its number', async () => {
    // One step of the copy used to look through 100,001 definitions for each of the 4,096 annotations it met.
    const { looked, definitions } = await definitionsLooked(streamedInvoice(100_000, { annots: 4_096 }));
    expect(looked).toBeLessThanOrEqual(2 * definitions);
  });

  it('look into a name tree once however many entries of /Names lead to it, with a step after every 4,096 entries', async () => {
    const check = async (names: 5 | 7): Promise<{ dropped: MergeDrop[]; steps: number; looks: number }> => {
      const o = await opened(namedInvoice(names));
      // The looks into the tree's /Kids and /Names.
      const tree = o.reader.resolve(new PdfRef(6, 0)) as PdfDict;
      const get = tree.get.bind(tree);
      let looks = 0;
      tree.get = (key: string): PdfValue | undefined => {
        if (key === 'Kids' || key === 'Names') looks += 1;
        return get(key);
      };
      const { value, steps } = checked(o);
      return { dropped: value.findings.dropped(), steps, looks };
    };
    const many = await check(5);
    const one = await check(7);
    expect(many.dropped).toEqual([{ kind: 'name-trees', reason: 'document-level', count: 1 }]);
    expect(one.dropped).toEqual(many.dropped);
    expect(many.looks).toBe(2);
    expect(one.looks).toBe(2);
    // The two files hold the same objects: only the 20,000 entries of /Names make the steps.
    expect(many.steps).toBeGreaterThanOrEqual(one.steps + 4);
  });

  it('give a step for each large root of a name tree they look into, counted by its own entries', async () => {
    // 20 entries of /Names, each to a root of 5,000 entries of its own: the 100,000 entries of the roots used to be
    // looked into in one step.
    const own = checked(await opened(treesInvoice(false)));
    const shared = checked(await opened(treesInvoice(true)));
    expect(own.value.findings.dropped()).toEqual([{ kind: 'name-trees', reason: 'document-level', count: 1 }]);
    expect(shared.value.findings.dropped()).toEqual(own.value.findings.dropped());
    // The two files hold the same objects and /Names the same number of entries: only the 19 roots more make the steps.
    expect(own.steps).toBeGreaterThanOrEqual(shared.steps + 19);
  });

  it('give a step for each large dictionary the search for signatures looks into', async () => {
    // 19 dictionaries of 20,000 entries that nothing refers to: far fewer than the 4,096 definitions a step once took.
    const loose = shop({ objects: Array.from({ length: 19 }, (_, i) => ({ num: 10 + i, body: `<< ${entries(20_000, 'K', '0')} >>` })) });
    const without = checked(await opened(shop()));
    const withThem = checked(await opened(loose));
    expect(withThem.value.findings.dropped()).toEqual(without.value.findings.dropped());
    expect(withThem.steps).toBeGreaterThanOrEqual(without.steps + 19);
  });

  it('give a step for each large node of the page tree whose inherited attributes are worked out', async () => {
    // 10 nodes of 20,000 entries more above one page: far fewer than the 1,024 nodes a step once took.
    const o = await opened(chainedForm(10, 20_000));
    const { value, steps } = run(inheritance(o.reader, o.leaves, o.work));
    expect(steps).toBeGreaterThanOrEqual(10);
    expect(value.get(o.leaves[0])!.map((g) => g?.holder)).toEqual([undefined, o.leaves[0], undefined, undefined]);
  });

  it('look into one large node at most in each step, for 19 nodes of 99,990 entries above a page', async () => {
    // The search for signatures, then the inherited attributes, each looked into all 19 nodes in one step (18.8 MB).
    const o = await opened(chainedForm(19, 99_990), { timeoutMs: 120_000 });
    const nodes = new Set<PdfDict>();
    for (let n = o.leaves[0].up; n !== undefined; n = n.up) nodes.add(n.node);
    expect(nodes.size).toBe(19);
    const touched = new Set<PdfDict>();
    for (const node of nodes) {
      const get = node.get.bind(node);
      const has = node.has.bind(node);
      node.get = (key: string): PdfValue | undefined => {
        touched.add(node);
        return get(key);
      };
      node.has = (key: string): boolean => {
        touched.add(node);
        return has(key);
      };
    }
    const steps = checkDocument(o.reader, o.analysis, o.catalog, o.leaves, o.regular, o.work);
    let most = 0;
    let looked = 0;
    for (;;) {
      touched.clear();
      const step = steps.next();
      most = Math.max(most, touched.size);
      looked += touched.size;
      if (step.done) break;
    }
    expect(most).toBe(1);
    // Each node is looked into by both.
    expect(looked).toBeGreaterThanOrEqual(2 * 19);
  });

  it('read the filters of the profile of a PDF/A output intent in steps', async () => {
    const facts = async (bytes: Uint8Array): Promise<{ value: PdfaFacts; steps: number }> => {
      const o = await opened(bytes);
      return run(readPdfaFacts(o.reader, o.analysis, o.catalog, o.work));
    };
    // 20,000 references to /FlateDecode in /Filter: too many filters, found once they are all resolved.
    const filters = await facts(profiledInvoice(`/Filter [${'60 0 R '.repeat(20_000)}]`));
    expect(filters.value.breaks).toBe('no-profile');
    expect(filters.steps).toBeGreaterThanOrEqual(4);
    // 20,000 references to null in /DecodeParms, with one Flate filter: the profile as it is without them.
    const plain = await facts(profiledInvoice('/Filter /FlateDecode'));
    const parms = await facts(profiledInvoice(`/Filter /FlateDecode /DecodeParms [${'61 0 R '.repeat(20_000)}]`));
    expect(plain.value.breaks).toBeUndefined();
    expect(plain.value.profile).toBe(sha256(rgbProfile()));
    expect(parms.value).toEqual(plain.value);
    expect(parms.steps).toBeGreaterThanOrEqual(plain.steps + 4);
    // The merged files 0.4.0 gave. The second keeps the claim, so its XMP packet names the version that wrote it: it is
    // compared as 0.4.0 would have written it.
    const merged = await merge([profiledInvoice(`/Filter [${'60 0 R '.repeat(20_000)}]`), profiledInvoice(`/Filter /FlateDecode /DecodeParms [${'61 0 R '.repeat(20_000)}]`)]);
    expect(sha256(merged.bytes)).toBe(PROFILED.merged);
    expect([merged.report.pdfaReason, merged.report.pdfaInput]).toEqual(['no-profile', 0]);
    const kept = await merge([profiledInvoice(`/Filter /FlateDecode /DecodeParms [${'61 0 R '.repeat(20_000)}]`), profiledInvoice('/Filter /FlateDecode')]);
    expect(sha256(writtenBy('0.4.0', kept.bytes))).toBe(PROFILED.kept);
    expect(kept.report.pdfaReason).toBeNull();
  });

  it('read filters in steps as they are read at once: the same values resolved in the same order, the same result or fault', () => {
    const name = (n: string): PdfName => new PdfName(n);
    const targets = new Map<number, PdfValue>([
      [1, name('FlateDecode')],
      [2, new PdfDict([['Predictor', 12]])],
      [3, [name('ASCIIHexDecode'), new PdfRef(1, 0)]],
      [4, null],
      [5, 7],
    ]);
    const ref = (n: number): PdfRef => new PdfRef(n, 0);
    const many = (n: number, v: PdfValue): PdfValue[] => Array.from({ length: n }, () => v);
    const cases: [string, PdfValue][][] = [
      [],
      [['Filter', name('FlateDecode')]],
      [['Filter', ref(1)], ['DecodeParms', ref(2)]],
      [['Filter', ref(3)], ['DP', [ref(2), null]]],
      [['Filter', [ref(1), name('ASCII85Decode')]], ['DecodeParms', [ref(4), ref(2), ref(2)]]],
      [['Filter', null], ['DecodeParms', ref(2)]],
      [['Filter', ref(4)], ['DecodeParms', null], ['DP', ref(2)]],
      [['Filter', many(9, ref(1))], ['DecodeParms', many(9, ref(2))]],
      [['Filter', many(9_000, ref(1))]],
      [['Filter', [ref(1), ref(5), name('LZWDecode')]], ['DecodeParms', [ref(2)]]],
      [['Filter', ref(5)]],
      [['Filter', many(8, ref(1))], ['DecodeParms', many(9_000, ref(2))]],
      [['Filter', name('FlateDecode')], ['DecodeParms', many(9_000, ref(4))]],
    ];
    const work = new Work(readArguments(LETTER, {}).limits, undefined);
    for (const entries of cases) {
      const dict = new PdfDict(entries);
      const outcome = (read: (resolve: (v: PdfValue | undefined) => PdfValue) => { names: string[]; parms: (PdfDict | undefined)[] }): { looked: (PdfValue | undefined)[]; result: unknown } => {
        const looked: (PdfValue | undefined)[] = [];
        const resolve = (v: PdfValue | undefined): PdfValue => {
          looked.push(v);
          return v instanceof PdfRef ? (targets.get(v.num) ?? null) : (v ?? null);
        };
        try {
          return { looked, result: read(resolve) };
        } catch (error) {
          return { looked, result: { code: (error as PdfToolsError).code, message: (error as PdfToolsError).message } };
        }
      };
      const atOnce = outcome((resolve) => filtersOf(dict, resolve));
      const inSteps = outcome((resolve) => run(filtersOfSteps(dict, resolve, work)).value);
      expect(inSteps.result).toEqual(atOnce.result);
      expect(inSteps.looked).toEqual(atOnce.looked);
    }
  });

  it('write the catalog of a merged file with a long /Lang in steps', async () => {
    // Two invoices with the same /Lang, of 1,000,000 bytes or of one: the merged file carries it, written in hex.
    const written = async (lang: string): Promise<{ value: Uint8Array; steps: number }> => {
      const input = shop({ catalog: `/Lang (${lang})` });
      const m = new Merger();
      await m.add(input);
      await m.add(input);
      const write = (m as unknown as { write(work: Work): Generator<void, Uint8Array, void> }).write(new Work(readArguments(input, {}).limits, undefined));
      return run(write);
    };
    const short = await written('e');
    const long = await written('e'.repeat(1_000_000));
    // A step per 64 KB of the 2,000,000 hex digits, besides one per 64 KB of them hashed.
    expect(long.steps).toBeGreaterThanOrEqual(short.steps + 2 * Math.floor(2_000_000 / 65_536));
    // The bytes 0.4.0 wrote.
    expect(sha256(short.value)).toBe('5ea4b6a9e27f19e188533663cebc66594160cb8147e7c8e523038fdef5abc544');
    expect(sha256(long.value)).toBe('b7220748f0ccb4b55480a241f65462b37347786fc0eb5a392b32044d928b0aed');
    // A /Lang of every byte value, past the end of one part.
    const every = shop({ catalog: `/Lang <${Buffer.from(Array.from({ length: 300 * 256 }, (_, i) => i % 256)).toString('hex')}>` });
    expect(sha256((await merge([every, every])).bytes)).toBe('125e8621f163e8f970d45f81e125700412e60201c1712977921d022221c979a0');
  });

  it("give a step after every 4,096 kids in the merge's own walk of the page tree, and keep the reading's walk as it was", async () => {
    // One page, then 99,990 kids that each lead through a chain of 63 references to nothing.
    const o = await opened(kidsTicket(99_990, 63));
    const merges = run(readPages(o.reader, o.catalog, 0, [], true));
    const atOnce = run(readPages(o.reader, o.catalog, 0, []));
    expect(merges.value).toEqual(atOnce.value);
    expect(merges.steps).toBeGreaterThanOrEqual(atOnce.steps + Math.floor(99_990 / 4096));
    // The reading's walk: a step per node, the root and the page.
    const reads = run(readPages(o.reader, o.catalog));
    expect(reads.steps).toBe(2);
    expect(reads.value.sizes).toEqual(atOnce.value.sizes);
    // A merger's add: only the reading's walk resolves the 99,990 kids in one step.
    const resolve = Reader.prototype.resolve;
    let resolved = 0;
    Reader.prototype.resolve = function (this: Reader, v: PdfValue | undefined): PdfValue {
      resolved += 1;
      return resolve.call(this, v);
    };
    const large: number[] = [];
    try {
      const snapshot = readArguments(kidsTicket(99_990, 63), {});
      const read = (new Merger() as unknown as { read(s: OptionsSnapshot, w: Work): Generator<void, unknown, void> }).read(snapshot, new Work(snapshot.limits, undefined));
      // (It ends with DAMAGED, below.)
      expect(() => {
        for (;;) {
          resolved = 0;
          const step = read.next();
          if (resolved > 10_000) large.push(resolved);
          if (step.done) break;
        }
      }).toThrow(PdfToolsError);
    } finally {
      Reader.prototype.resolve = resolve;
    }
    expect(large).toHaveLength(1);
    // Refused as 0.4.0 refused it: the reading found the kids that lead to nothing.
    const error = await expectCode(merge([LETTER, kidsTicket(99_990, 63), LETTER]), 'DAMAGED');
    expect(error.details).toEqual({ reason: 'repaired file', input: 1 });
  });

  it('end a merge whose /Names is one dictionary of 99,990 entries that each lead back to it within the default time limit', async () => {
    // Each entry used to look through the whole dictionary twice in one step: about 30 s before the time limit was seen.
    const started = performance.now();
    let merged: MergeResult | undefined;
    try {
      merged = await merge([LETTER, selfNamedForm(), LETTER]);
    } catch (error) {
      expect(error).toBeInstanceOf(PdfToolsError);
      expect((error as PdfToolsError).code).toBe('TIMEOUT');
    }
    // Within the time limit and one step (with room for a loaded machine).
    expect(performance.now() - started).toBeLessThan(defaultLimits.timeoutMs + 1_000);
    if (merged !== undefined) {
      // As 0.4.0 merged it without a time limit.
      expect(sha256(merged.bytes)).toBe('a8912287013b5e2b467184c1ff5f30c9224867358e66aea82ce0c83b566471b3');
      expect(merged.report.inputs.map((i) => i.dropped)).toEqual([[], [], []]);
    }
  }, 20_000);
});
