// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A seeded mutation fuzz of files with embedded files, aimed at the ways readers can disagree about them:
// repeated keys, further revisions, references swapped for others, cut stream data, and random damage. On
// every file: `open` ends in a result or a PdfToolsError that is not INTERNAL; whenever the report says it is
// complete, it lists exactly the files `inspect` counts, each with its size; and where pdf.js lists the
// attachments of the same file, it lists the same names and sizes.

import { open, PdfToolsError, type EmbeddedFiles, type Inspection } from '../src/index.ts';
import { appendUpdate, doc, latin1, text } from './support/build.ts';
import { attachmentDoc, INVOICE_KINDS, invoiceDoc, invoiceXmp, specNum, streamNum } from './support/attachments.ts';
import { CASES, caseParts, escaped } from './support/kinds.ts';

/** mulberry32, as in fuzz.test.ts. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = Number(process.env.FUZZ_SEED ?? 20261203);
const CASES_TO_RUN = Number(process.env.FUZZ_CASES ?? 1500);

const bases = (): Uint8Array[] => [
  ...INVOICE_KINDS.map((k) => invoiceDoc(k)),
  invoiceDoc(INVOICE_KINDS[0], { objectStream: true }),
  invoiceDoc(INVOICE_KINDS[0], { encrypt: { user: '', owner: 'o' } }),
  attachmentDoc({ attachments: [{ name: 'factur-x.xml' }, { name: 'logo.png', mediaType: 'image/png', relationship: 'Supplement', content: 'png' }], xmp: invoiceXmp() }),
  attachmentDoc({ attachments: [{ name: 'a.xml', inNameTree: false, inAF: false, onAnnotation: true }] }),
  attachmentDoc({
    attachments: [{ name: 'factur-x.xml', inNameTree: false }],
    xmp: invoiceXmp(),
    noNames: true,
    catalog: '/Names << /EmbeddedFiles 30 0 R >>',
    objects: [
      { num: 30, body: '<< /Kids [31 0 R] >>' },
      { num: 31, body: `<< /Names [{{factur-x.xml}} ${specNum(0)} 0 R] >>` },
    ],
  }),
];

const KEYS = ['/UF (evil.exe)', '/F (evil.exe)', `/EF << /F ${streamNum(0)} 0 R >>`, '/AFRelationship /Source', '/Subtype /application#2Fx-msdownload', '/Type /Filespec', '/Unix (a)', '/Length 3'];

type Mutation = (bytes: Uint8Array, r: () => number) => Uint8Array;

const pick = <T>(list: readonly T[], r: () => number): T => list[Math.floor(r() * list.length)];

/** Inserts text after a random `<<`. */
const insertInDict = (bytes: Uint8Array, r: () => number, insert: string): Uint8Array => {
  const t = text(bytes);
  const at: number[] = [];
  for (let i = t.indexOf('<<'); i >= 0; i = t.indexOf('<<', i + 2)) at.push(i);
  if (at.length === 0) return bytes;
  const i = pick(at, r) + 2;
  return latin1(`${t.slice(0, i)} ${insert} ${t.slice(i)}`);
};

const MUTATIONS: Mutation[] = [
  // a repeated key
  (b, r) => insertInDict(b, r, pick(KEYS, r)),
  // a further revision that redefines one of the objects involved
  (b, r) => {
    const choices = [
      { num: specNum(0), body: `<< /Type /Filespec /F (evil.exe) /UF (evil.exe) /EF << /F ${streamNum(0)} 0 R >> >>` },
      { num: streamNum(0), dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: 'MZ' },
      { num: 10, body: `<< /Names [(evil.exe) ${specNum(0)} 0 R] >>` },
      { num: 11, body: '[]' },
      { num: 40, body: `<< /Type /Filespec /F (copy.exe) /EF << /F ${streamNum(0)} 0 R >> >>` },
      { num: 41, dict: '/Type /EmbeddedFile', stream: 'MZ' },
    ];
    try {
      return appendUpdate(b, { objects: [pick(choices, r)] });
    } catch {
      return b;
    }
  },
  // a reference swapped for another
  (b, r) => {
    const t = text(b);
    const refs = [...t.matchAll(/\b(\d+) 0 R\b/g)];
    if (refs.length === 0) return b;
    const m = pick(refs, r);
    const to = pick([streamNum(0), streamNum(1), specNum(0), specNum(1), 10, 11, 12, 99, 3, 1], r);
    return latin1(`${t.slice(0, m.index)}${to} 0 R${t.slice(m.index! + m[0].length)}`);
  },
  // stream data cut short
  (b, r) => {
    const t = text(b);
    const starts: number[] = [];
    for (let i = t.indexOf('stream\n'); i >= 0; i = t.indexOf('stream\n', i + 7)) if (t.slice(i - 3, i) !== 'end') starts.push(i + 7);
    if (starts.length === 0) return b;
    const s = pick(starts, r);
    const end = t.indexOf('\nendstream', s);
    if (end < 0) return b;
    const cut = s + Math.floor(r() * (end - s));
    return latin1(t.slice(0, cut) + t.slice(end));
  },
  // random damage: a few bytes changed
  (b, r) => {
    const out = b.slice();
    const n = 1 + Math.floor(r() * 6);
    for (let i = 0; i < n; i += 1) out[Math.floor(r() * out.length)] = Math.floor(r() * 256);
    return out;
  },
  // a range removed
  (b, r) => {
    const at = Math.floor(r() * b.length);
    return new Uint8Array([...b.subarray(0, at), ...b.subarray(at + Math.floor(r() * 64))]);
  },
];

interface Outcome {
  inspection?: Inspection;
  files?: EmbeddedFiles;
  code?: string;
}

async function run(bytes: Uint8Array): Promise<Outcome> {
  try {
    const pdf = await open(bytes);
    return { inspection: pdf.inspect(), files: pdf.readEmbeddedFiles() };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { code: error.code };
  }
}

/** pdf.js's attachments: name-tree key, file name and size; null when pdf.js does not open the file. */
async function pdfjsAttachments(bytes: Uint8Array): Promise<{ key: string; name: string; size: number }[] | null> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, stopAtErrors: false });
  try {
    const d = await task.promise;
    const found = (await d.getAttachments()) as Map<string, { rawFilename: string }> | null;
    const out: { key: string; name: string; size: number }[] = [];
    for (const [key, a] of found ?? new Map<string, { rawFilename: string }>()) {
      const content = (await d.getAttachmentContent(key)) as Uint8Array | null | undefined;
      out.push({ key, name: a.rawFilename, size: content?.length ?? -1 });
    }
    return out;
  } catch {
    return null;
  } finally {
    await task.destroy();
  }
}

const check = async (name: string, bytes: Uint8Array, stats: { complete: number; compared: number }): Promise<void> => {
  const o = await run(bytes);
  expect(o.code, name).not.toBe('INTERNAL');
  if (!o.files || !o.inspection) return;
  if (!o.files.complete) return;
  stats.complete += 1;
  expect(o.files.files.length, name).toBe(o.inspection.active.embeddedFile);
  expect(o.inspection.active.unresolved, name).toBe(0);
  for (const f of o.files.files) expect(f.size, name).not.toBeNull();
  const theirs = await pdfjsAttachments(bytes);
  if (theirs === null) return;
  stats.compared += 1;
  const ours = o.files.files.filter((f) => f.inNameTree).map((f) => ({ key: f.name, name: f.name, size: f.size }));
  const sort = <T extends { key: string | null }>(l: T[]): T[] => [...l].sort((a, b) => (a.key ?? '').localeCompare(b.key ?? ''));
  expect(sort(theirs), name).toEqual(sort(ours));
};

describe('embedded files, fuzzed', () => {
  it('the existing corpus: never INTERNAL; complete means every counted file, as pdf.js lists them', async () => {
    const stats = { complete: 0, compared: 0 };
    for (const c of CASES) {
      await check(`${c.kind} plain`, doc(caseParts(c)), stats);
      await check(`${c.kind} in an object stream`, doc(caseParts(c, undefined, 'objectStream')), stats);
      await check(`${c.kind} escaped`, doc(caseParts(c, escaped)), stats);
    }
    for (const [i, b] of bases().entries()) await check(`base ${i}`, b, stats);
    expect(stats.complete).toBeGreaterThan(CASES.length);
    expect(stats.compared).toBeGreaterThan(CASES.length);
  });

  it(`${CASES_TO_RUN} mutations (seed ${SEED})`, async () => {
    const r = rng(SEED);
    const list = bases();
    const stats = { complete: 0, compared: 0 };
    for (let i = 0; i < CASES_TO_RUN; i += 1) {
      let bytes = pick(list, r);
      const rounds = 1 + Math.floor(r() * 2);
      for (let k = 0; k < rounds; k += 1) bytes = pick(MUTATIONS, r)(bytes, r);
      await check(`case ${i}`, bytes, stats);
    }
    // The mutations leave many files whole enough to be described completely, and pdf.js reads most of those.
    // (Most mutations break the one form of the file, so only some leave it complete: enough to compare.)
    expect(stats.complete).toBeGreaterThan(CASES_TO_RUN / 40);
    expect(stats.compared).toBeGreaterThan(stats.complete / 2);
  }, 300_000);
});
