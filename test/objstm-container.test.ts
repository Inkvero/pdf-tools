// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A compressed-object entry names its object stream by number only. When an incremental update redefines that
// number as something other than an object stream holding the object (a number, null, a dictionary, a stream
// with fewer members), frees it, or lists it where no definition of it starts, the object is still read from
// the earlier object stream, and the file is reported as repaired; so is a file whose cross-reference sections
// have no entry for that number at all. Every file is made in code.

import { open, type EmbeddedFiles, type Inspection, type Metadata } from '../src/index.ts';
import { appendUpdate, buildPdf, flate, latin1, text, type ObjectStream } from './support/build.ts';

const NAME = 'invoice.xml';
const XML = '<?xml version="1.0" encoding="UTF-8"?><invoice><id>1</id></invoice>';

/** The object stream (50) of the base file: catalog, page tree, page, names, name-tree leaf, file specification. */
const CORE: ObjectStream['members'] = [
  { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Names 9 0 R /AF [20 0 R] >>' },
  { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
  { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' },
  { num: 9, body: '<< /EmbeddedFiles 10 0 R >>' },
  { num: 10, body: `<< /Names [{{${NAME}}} 20 0 R] >>` },
  { num: 20, body: `<< /Type /Filespec /F {{${NAME}}} /UF {{${NAME}}} /AFRelationship /Data /EF << /F 21 0 R >> >>` },
];

/** The embedded file stream (21), written as a direct object. */
const FILE = { num: 21, dict: `/Type /EmbeddedFile /Subtype /text#2Fxml /Params << /Size ${XML.length} >> /Filter /FlateDecode`, stream: flate(XML) };

/** The base file: the embedded file stream (21) as a direct object, object stream 50, a cross-reference stream. */
function base(filler = 0): Uint8Array {
  const members = [...CORE];
  for (let i = 0; i < filler; i += 1) members.push({ num: 100 + i, body: `${i}` });
  return buildPdf({
    objects: [FILE],
    objectStreams: [{ num: 50, members }],
    xref: 'stream',
  });
}

/** The offset of the header `num 0 obj` (its first occurrence) in a file. */
const headerOffset = (bytes: Uint8Array, num: number): number => {
  const at = text(bytes).indexOf(`\n${num} 0 obj`);
  if (at < 0) throw new Error(`no header for ${num}`);
  return at + 1;
};

/** The offset after the last `startxref`. */
const startxref = (bytes: Uint8Array): number => Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(text(bytes))![1]);

/** `bytes` with an update appended: `body`, then a table with one entry for object `num`, written as given. */
function appendTable(bytes: Uint8Array, body: string, num: number, entry: string, size = 60): Uint8Array {
  const prev = startxref(bytes);
  const head = text(bytes) + body;
  return latin1(`${head}xref\n${num} 1\n${entry}\ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${prev} >>\nstartxref\n${head.length}\n%%EOF\n`);
}

const inUse = (offset: number): string => `${String(offset).padStart(10, '0')} 00000 n `;

/**
 * `head` (a file without a cross-reference section) followed by a cross-reference stream numbered `num`
 * (`/W [1 4 2]`, not compressed) with entries for object 0 (free), for itself and for the numbers of `entries`
 * only: `'n'` for an object in use at its first header `n 0 obj` in `head`, `[stream, index]` for a compressed
 * object. Its `/Index` leaves out every other number.
 */
function withXrefStream(head: string, entries: Record<number, 'n' | [number, number]>, num: number): Uint8Array {
  const at = head.length;
  const listed = [0, ...Object.keys(entries).map(Number), num].sort((a, b) => a - b);
  const row = (type: number, second: number, third: number): string =>
    String.fromCharCode(type, (second >>> 24) & 255, (second >>> 16) & 255, (second >>> 8) & 255, second & 255, (third >>> 8) & 255, third & 255);
  let data = '';
  for (const n of listed) {
    const e = entries[n];
    if (n === 0) data += row(0, 0, 65535);
    else if (n === num) data += row(1, at, 0);
    else data += e === 'n' ? row(1, headerOffset(latin1(head), n), 0) : row(2, e[0], e[1]);
  }
  const runs: string[] = [];
  for (let i = 0; i < listed.length; ) {
    let j = i;
    while (j + 1 < listed.length && listed[j + 1] === listed[j] + 1) j += 1;
    runs.push(`${listed[i]} ${j - i + 1}`);
    i = j + 1;
  }
  return latin1(`${head}${num} 0 obj\n<< /Type /XRef /Size ${num + 1} /W [1 4 2] /Index [${runs.join(' ')}] /Root 1 0 R /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
}

/** An object stream written by hand, not compressed, with `/N` written as given; `{{text}}` is written `(text)`. */
function plainObjectStream(num: number, members: { num: number; body: string }[], n: string): string {
  let header = '';
  let body = '';
  for (const m of members) {
    header += `${m.num} ${body.length} `;
    body += `${m.body.replace(/\{\{(.*?)\}\}/g, '($1)')}\n`;
  }
  header += '\n';
  const data = header + body;
  return `${num} 0 obj\n<< /Type /ObjStm /N ${n} /First ${header.length} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
}

interface Report {
  inspection: Inspection;
  files: EmbeddedFiles;
  metadata: Metadata;
}

async function report(bytes: Uint8Array): Promise<Report> {
  const pdf = await open(bytes);
  return { inspection: pdf.inspect(), files: pdf.readEmbeddedFiles(), metadata: pdf.readMetadata() };
}

/** Everything `inspect()` reports but the structure. */
const content = (i: Inspection): Omit<Inspection, 'structure'> => {
  const { structure: _, ...rest } = i;
  return rest;
};

/** Repaired; everything read is what the base file gives; the embedded-file report is not complete. */
async function expectRepaired(bytes: Uint8Array, from: Uint8Array = base()): Promise<void> {
  const r = await report(bytes);
  const b = await report(from);
  expect(r.inspection.structure.repaired).toBe(true);
  expect(content(r.inspection)).toEqual(content(b.inspection));
  expect(r.inspection.active.embeddedFile).toBe(b.inspection.active.embeddedFile);
  expect(r.inspection.pages).toBe(b.inspection.pages);
  expect(r.metadata).toEqual(b.metadata);
  expect(r.files.files).toEqual(b.files.files);
  expect(r.files.complete).toBe(false);
}

/** Not repaired; everything read is what the base file gives. */
async function expectClean(bytes: Uint8Array): Promise<void> {
  const r = await report(bytes);
  const b = await report(base());
  expect(r.inspection.structure.repaired).toBe(false);
  expect(content(r.inspection)).toEqual(content(b.inspection));
  expect(r.metadata).toEqual(b.metadata);
  expect(r.files.files).toEqual(b.files.files);
}

describe('the base file', () => {
  it('is read cleanly, with one page and one embedded file', async () => {
    const r = await report(base());
    expect(r.inspection.structure).toMatchObject({ repaired: false, objectStreams: true, xrefStreams: true });
    expect(r.inspection.pages).toBe(1);
    expect(r.inspection.active.embeddedFile).toBe(1);
    expect(r.inspection.active.unresolved).toBe(0);
    expect(r.files.files.map((f) => f.name)).toEqual([NAME]);
  });
});

describe('an update that redefines or frees the object stream the entries in force point into: repaired', () => {
  const bodies: [string, string][] = [
    ['a number', '42'],
    ['null', 'null'],
    ['a dictionary', '<< /Type /ObjStm /N 6 /First 0 >>'],
  ];
  for (const xref of ['table', 'stream'] as const) {
    for (const [name, body] of bodies) {
      it(`redefined as ${name}, the update written as a ${xref === 'table' ? 'table' : 'cross-reference stream'}`, () =>
        expectRepaired(appendUpdate(base(), { objects: [{ num: 50, body }], xref })));
    }
  }

  it('freed by an update written as a table', () => expectRepaired(appendTable(base(), '', 50, '0000000000 00001 f ')));
});

describe('each point of the accepted form decides on its own', () => {
  it('1: the object stream is listed as a compressed object (of another object stream)', () =>
    expectRepaired(appendUpdate(base(), { objectStreams: [{ num: 60, members: [{ num: 50, body: '<< /Type /ObjStm /N 6 /First 0 >>' }] }], xref: 'stream' })));

  it('1: the object stream has no cross-reference entry at all', async () => {
    // One revision, a cross-reference stream whose /Index leaves out 50: the members are read from the only
    // object stream numbered 50, and the file is repaired.
    const head = text(buildPdf({ objects: [FILE], objectStreams: [{ num: 50, members: CORE }], xref: 'none' }));
    const bytes = withXrefStream(head, { 21: 'n', ...Object.fromEntries(CORE.map((m, i) => [m.num, [50, i]])) }, 51);
    expect(text(bytes)).toContain('/Index [0 4 9 2 20 2 51 1]');
    await expectRepaired(bytes);
  });

  it('2: the object stream is listed one byte before its header', () => {
    const b = base();
    return expectRepaired(appendTable(b, '', 50, inUse(headerOffset(b, 50) - 1)));
  });

  // 3: a definition that is not a stream, listed at its exact offset, is pinned by the redefinitions above
  // (a number, null, a dictionary), each listed by the update at the offset of its header.

  it('4: the object stream is redefined as one that holds only the first half of its members', () =>
    expectRepaired(appendUpdate(base(), { objectStreams: [{ num: 50, members: CORE.slice(0, 3) }], xref: 'table' })));
});

describe('a file in the accepted form: not repaired', () => {
  it('no update', () => expectClean(base()));

  it('an update that adds an unrelated object', () => expectClean(appendUpdate(base(), { objects: [{ num: 70, body: '<< /Unrelated true >>' }] })));

  it('an update that rewrites the object stream with the same members', () =>
    expectClean(appendUpdate(base(), { objectStreams: [{ num: 50, members: CORE }], xref: 'table' })));

  it('an update that redefines one member as a direct object listed in use', () =>
    expectClean(appendUpdate(base(), { objects: [{ num: 3, body: CORE[2].body }] })));

  it('an update that lists the object stream again at its exact offset', () => {
    const b = base();
    return expectClean(appendTable(b, '', 50, inUse(headerOffset(b, 50))));
  });
});

describe('an object stream whose /N is a reference', () => {
  // Object 80, in force, gives the six members of CORE; a later, unlisted definition of 80 gives seven. The
  // header has a pair for a seventh member (30), and a compressed entry points at index 6. The object stream is
  // read with each value of /N, and a member from any of these readings is the object the entry leads to.
  const EXTRA = { num: 30, body: '<< /Extra true >>' };
  const indirectN = (stray: boolean): Uint8Array => {
    const head = text(buildPdf({ objects: [FILE], xref: 'none' })) + plainObjectStream(50, [...CORE, EXTRA], '80 0 R') + '80 0 obj\n6\nendobj\n' + (stray ? '80 0 obj\n7\nendobj\n' : '');
    return withXrefStream(head, { 21: 'n', 50: 'n', 80: 'n', ...Object.fromEntries([...CORE, EXTRA].map((m, i) => [m.num, [50, i]])) }, 81);
  };

  it('a member only the later value of /N reads is held by the object stream: not repaired, and not complete', async () => {
    const r = await report(indirectN(true));
    const b = await report(base());
    expect(r.inspection.structure.repaired).toBe(false);
    expect(content(r.inspection)).toEqual(content(b.inspection));
    expect(r.metadata).toEqual(b.metadata);
    expect(r.files.files).toEqual(b.files.files);
    // A /N given by reference is outside the one form `complete` vouches for.
    expect(r.files.complete).toBe(false);
  });

  it('without the later definition of 80, the entry leads to no object: DAMAGED', async () => {
    await expect(open(indirectN(false))).rejects.toMatchObject({ code: 'DAMAGED' });
  });
});

describe('a stray later definition does not change what is read', () => {
  it('the object stream redefined as a number, and an unlisted catalog with an open action after it', async () => {
    const stray = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>\nendobj\n';
    const bytes = appendUpdate(base(), { objects: [{ num: 50, body: '42' }], junk: stray });
    const r = await report(bytes);
    const b = await report(base());
    expect(r.inspection.structure.repaired).toBe(true);
    expect(r.inspection.pages).toBe(b.inspection.pages);
    expect(r.files.files).toEqual(b.files.files);
    expect(r.files.complete).toBe(false);
    // The open action of the unlisted catalog is counted too (every definition in the file is looked at): the
    // counts are those of the base file and one JavaScript open action more.
    expect(r.inspection.active).toEqual({ ...b.inspection.active, javascript: b.inspection.active.javascript + 1, openAction: b.inspection.active.openAction + 1 });
    expect(r.inspection.active).toMatchObject({ javascript: 1, openAction: 1, embeddedFile: 1, unresolved: 0 });
  });
});

describe('a large object stream', () => {
  it('with 5,000 further members, redefined as a number', async () => {
    const r = await report(appendUpdate(base(5000), { objects: [{ num: 50, body: '42' }] }));
    expect(r.inspection.structure.repaired).toBe(true);
    expect(r.inspection.pages).toBe(1);
  });
});
