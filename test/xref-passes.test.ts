// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What the passes over the cross-reference entries decide, pinned through the public API on pairs of small files
// that differ in that one thing: reading a table (also one reached only through an offset), settling the entries
// in force, counting the definitions a later one replaces, and the description's checks of the entries (below
// /Size, at the offset of their object, object streams in force). Every file is made in code.

import { open } from '../src/index.ts';
import { appendUpdate, doc, lastStartxref, latin1, text } from './support/build.ts';
import { filingPdf } from './support/filing.ts';

/** `bytes` as text with the first match of `from` replaced by `to(match)`, of the same length so that no offset moves. */
function edit(bytes: Uint8Array, from: RegExp, to: (match: string) => string): Uint8Array {
  const t = text(bytes);
  const m = from.exec(t);
  if (!m) throw new Error(`not found: ${String(from)}`);
  const replacement = to(m[0]);
  if (replacement.length !== m[0].length) throw new Error('the edit must keep the length');
  return latin1(t.slice(0, m.index) + replacement + t.slice(m.index + m[0].length));
}

const complete = async (bytes: Uint8Array): Promise<boolean> => (await open(bytes)).readEmbeddedFiles().complete;
const structure = async (bytes: Uint8Array) => (await (await open(bytes)).inspect()).structure;

describe('reading a cross-reference table', () => {
  it('a table of 20-byte entries is read as written; an entry of 19 bytes makes the description incomplete', async () => {
    expect(await complete(doc())).toBe(true);
    // The space before the end of line of the first in-use entry moves after it, to the start of the next one.
    expect(await complete(edit(doc(), /\d{10} 00000 n \n/, (m) => `${m.slice(0, 18)}\n `))).toBe(false);
  });

  it('a table that only an offset leads to, inside stream data, is read with its trailer', async () => {
    const pad = (n: number): string => String(n).padStart(10, '0');
    const head = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
    const third = head.length;
    const table = `xref\n0 4\n0000000000 65535 f \n${pad(head.indexOf('1 0 obj'))} 00000 n \n${pad(head.indexOf('2 0 obj'))} 00000 n \n${pad(third)} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\n`;
    const streamHead = `3 0 obj\n<< /Length ${table.length} >>\nstream\n`;
    const bytes = latin1(`${head}${streamHead}${table}endstream\nendobj\nstartxref\n${third + streamHead.length}\n%%EOF\n`);
    const s = await structure(bytes);
    expect(s.revisions).toBe(1);
    expect(s.repaired).toBe(false);
  });
});

describe('settling the entries in force', () => {
  it('the chain is followed; a /Prev that leads back to its own section marks the file repaired', async () => {
    expect((await structure(doc())).repaired).toBe(false);
    // The trailer comes after the table, so adding to it moves no offset before it.
    expect((await structure(doc({ trailer: `/Prev ${lastStartxref(doc())}` }))).repaired).toBe(true);
  });
});

describe('counting the definitions that later ones replace', () => {
  it('none in a file of one revision; one when an update replaces an object', async () => {
    expect((await structure(doc())).shadowedObjects).toBe(0);
    const updated = appendUpdate(doc(), { objects: [{ num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Rotate 90 >>' }], xref: 'table' });
    expect((await structure(updated)).shadowedObjects).toBe(1);
  });
});

describe('the checks of the container', () => {
  it('a byte before %PDF- makes the description incomplete', async () => {
    expect(await complete(doc())).toBe(true);
    expect(await complete(doc({ prefix: ' ' }))).toBe(false);
  });

  it('a newest /Size above the highest number plus one makes the description incomplete', async () => {
    expect(await complete(edit(doc(), /\/Size 4 /, () => '/Size 5 '))).toBe(false);
  });

  it('an entry of an older section that gives another generation than its object makes the description incomplete', async () => {
    // An update lists object 1 again, so that the entry in force is exact; only the older section's entry differs.
    const update = (bytes: Uint8Array): Uint8Array => appendUpdate(bytes, { objects: [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }], xref: 'table' });
    expect(await complete(update(doc()))).toBe(true);
    expect(await complete(update(edit(doc(), /\d{10} 00000 n \n/, (m) => `${m.slice(0, 11)}00001 n \n`)))).toBe(false);
  });

  it('an object held by an object stream other than the one in force of that number makes the description incomplete', async () => {
    // Object 4 is member 0 of object stream 60; a second stream numbered 60, after the one the entries list, holds it too.
    expect(await complete(filingPdf([{ num: 60, members: [4] }], [{ 4: [60, 0] }]))).toBe(true);
    expect(await complete(filingPdf([{ num: 60, members: [4] }, { num: 60, members: [4] }], [{ 4: [60, 0] }]))).toBe(false);
  });
});
