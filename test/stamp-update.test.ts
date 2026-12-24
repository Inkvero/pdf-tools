// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { analyse, findCatalogRef, type Reading } from '../src/document.ts';
import { open, stamp } from '../src/index.ts';
import { readArguments } from '../src/options.ts';
import { planUpdate, writeUpdate, type NewObject, type UpdatePlan } from '../src/update.ts';
import { PdfDict, PdfKeyword, PdfName, PdfRef, PdfString } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { lastStartxref, text } from './support/build.ts';
import { STAMP_CASES, stampCase } from './support/stamp-cases.ts';
import { expectCode, hasTool, withTempDir } from './support/tools.ts';

type Maker = (num: number) => NewObject;
const one: Maker = (n) => ({ num: n, gen: 0, value: new PdfDict([['Marker', new PdfName('Added')]]) });

/** Reads `input` as open() does, plans an update for the objects `makers` give, and writes it. */
async function appendWith(input: Uint8Array, makers: Maker[]): Promise<{ out: Uint8Array; plan: UpdatePlan; reading: Reading; repaired: boolean }> {
  const snapshot = readArguments(input, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  const analysis = await drive(analyse(snapshot, work, reading), work);
  const { reader } = reading as Reading;
  const repaired = analysis.inspection.structure.repaired;
  const plan = planUpdate(reader, findCatalogRef(reader), makers.length, repaired);
  const objects = makers.map((m, i) => m(plan.numbers[i]));
  const out = await drive(writeUpdate(reader, plan, objects, undefined, work), work);
  return { out, plan, reading: reading as Reading, repaired };
}

/** The part of `out` after `input`. */
const appended = (out: Uint8Array, input: Uint8Array): string => text(out.subarray(input.length));
const sectionKindOf = (tail: string): 'table' | 'stream' => (/(^|\n)xref\r?\n/.test(tail) ? 'table' : 'stream');
const prevOf = (tail: string): number | undefined => {
  const m = /\/Prev (\d+)/.exec(tail);
  return m ? Number(m[1]) : undefined;
};

/** The in-use object numbers of the appended cross-reference table. */
function listedNumbers(tail: string): number[] {
  const at = tail.lastIndexOf('xref\r\n');
  const lines = tail.slice(at + 6, tail.indexOf('trailer', at)).split('\r\n').filter(Boolean);
  const out: number[] = [];
  let num = 0;
  for (const line of lines) {
    const sub = /^(\d+) (\d+)$/.exec(line);
    if (sub) {
      num = Number(sub[1]);
      continue;
    }
    if (line.endsWith(' n')) out.push(num);
    num += 1;
  }
  return out;
}

/** The entries of the appended cross-reference stream: number to [type, field 2, field 3]. */
function streamEntries(tail: string): Map<number, [number, number, number]> {
  const head = /\/W\[1 (\d) 2\]\/Index\[([\d ]+)\]/.exec(tail)!;
  const wide = Number(head[1]);
  const index = head[2].split(' ').map(Number);
  const start = tail.lastIndexOf('>>\nstream\n') + 10;
  const end = tail.lastIndexOf('\nendstream');
  const rows = inflateSync(Buffer.from(tail.slice(start, end), 'latin1'));
  const out = new Map<number, [number, number, number]>();
  let r = 0;
  for (let i = 0; i < index.length; i += 2) {
    for (let n = index[i]; n < index[i] + index[i + 1]; n += 1, r += 1) {
      const at = r * (wide + 3);
      out.set(n, [rows[at], rows.readUIntBE(at + 1, wide), rows.readUInt16BE(at + 1 + wide)]);
    }
  }
  return out;
}

test('the input bytes are kept and one section is appended', async () => {
  for (const name of STAMP_CASES) {
    const input = stampCase(name);
    const { out } = await appendWith(input, [one]);
    expect(Buffer.compare(out.subarray(0, input.length), input), name).toBe(0);
    expect(appended(out, input), name).toMatch(/startxref\n\d+\n%%EOF\n$/);
    expect(appended(out, input).match(/%%EOF/g), name).toHaveLength(1);
  }
});

test('section kind follows the last section; /Prev is chainStart', async () => {
  for (const [name, kind] of [['xref-table', 'table'], ['xref-stream', 'stream'], ['xref-stream-objstm', 'stream'], ['hybrid', 'table'], ['three-stream-updates', 'stream']] as const) {
    const input = stampCase(name);
    const { out, plan } = await appendWith(input, [one]);
    expect(plan.form, name).toBe('update');
    expect(sectionKindOf(appended(out, input)), name).toBe(kind);
    expect(prevOf(appended(out, input)), name).toBe(lastStartxref(input));
  }
  const input = stampCase('two-updates');
  expect(prevOf(appended((await appendWith(input, [one])).out, input))).toBe(lastStartxref(input));
});

test('a hybrid file gets a plain table: no /XRefStm', async () => {
  const input = stampCase('hybrid');
  expect(appended((await appendWith(input, [one])).out, input)).not.toContain('XRefStm');
});

test('the table entries are 20 bytes and list only the new objects', async () => {
  const input = stampCase('xref-table');
  const { out, plan } = await appendWith(input, [one, one]);
  const tail = appended(out, input);
  expect(listedNumbers(tail)).toEqual([plan.numbers[0], plan.numbers[0] + 1]);
  for (const line of tail.match(/\d{10} \d{5} [nf]\r\n/g)!) expect(line).toHaveLength(20);
  expect(plan.size).toBe(plan.numbers[0] + 2);
  expect(tail).toContain(`/Size ${plan.size}`);
});

test('a stream section lists its new objects and itself, with offsets that lead to them', async () => {
  const input = stampCase('xref-stream');
  const { out, plan } = await appendWith(input, [one]);
  const tail = appended(out, input);
  const entries = streamEntries(tail);
  expect([...entries.keys()]).toEqual([plan.numbers[0], plan.size - 1]);
  for (const [num, [type, offset, gen]] of entries) {
    expect(type).toBe(1);
    expect(gen).toBe(0);
    expect(text(out.subarray(offset, offset + 20))).toMatch(new RegExp(`^${num} 0 obj`));
  }
});

test('new objects are numbered after the highest number in the file', async () => {
  const input = stampCase('two-updates');
  const { plan, reading } = await appendWith(input, [one]);
  expect(plan.numbers[0]).toBe(reading.reader.highestObjectNumber() + 1);
  expect(plan.numbers[0]).toBeGreaterThan(7);
});

test('a file whose startxref leads to no section gets the full form (no /Prev, every object in force)', async () => {
  const input = stampCase('startxref-nowhere');
  const { out, plan, reading } = await appendWith(input, [one]);
  const tail = appended(out, input);
  expect(plan.form).toBe('full');
  expect(prevOf(tail)).toBeUndefined();
  const inForce: number[] = [];
  for (let n = 1; n <= reading.reader.highestObjectNumber(); n += 1) if (reading.reader.inForce(n)) inForce.push(n);
  expect(listedNumbers(tail)).toEqual(inForce.concat([plan.numbers[0]]));
  // The table runs from 0 to /Size - 1; entry 0 heads the free list.
  expect(tail).toMatch(/xref\r\n0 \d+\r\n\d{10} 65535 f\r\n/);
});

test('every file the reading repaired gets the full form; the others the update form', async () => {
  for (const name of STAMP_CASES) {
    const input = stampCase(name);
    const { plan, repaired } = await appendWith(input, [one]);
    expect(plan.form, name).toBe(repaired ? 'full' : 'update');
  }
});

test('the full form writes a stream with the data the reading took and its true /Length', async () => {
  const input = stampCase('stream-length');
  const { out, plan } = await appendWith(input, [one]);
  expect(plan.form).toBe('full');
  const tail = appended(out, input);
  const m = /(?:^|\n)4 0 obj\n<<\/Length (\d+)>>\nstream\n/.exec(tail)!;
  const data = tail.slice(m.index + m[0].length, tail.indexOf('\nendstream', m.index));
  expect(Number(m[1])).toBe(data.length);
  // With a wrong /Length the reading keeps the end of line before `endstream` as data.
  expect(data).toMatch(/re f\n\n$/);
});

test('the full form writes the members of object streams as objects of their own, and no object or cross-reference stream', async () => {
  const input = stampCase('xref-stream-objstm');
  const { reading } = await appendWith(input, [one]);
  const plan: UpdatePlan = { ...planUpdate(reading.reader, findCatalogRef(reading.reader), 1, true) };
  const out = await drive(writeUpdate(reading.reader, plan, [one(plan.numbers[0])], undefined, reading.reader.work), reading.reader.work);
  const tail = appended(out, input);
  expect(tail).toMatch(/(?:^|\n)1 0 obj\n<<\/Type\/Catalog/);
  expect(tail).not.toContain('/ObjStm');
  expect(tail.match(/\/Type\/XRef/g)).toHaveLength(1); // the section's own stream only
  expect((await open(out)).pageCount).toBe(2);
});

test('/Size, /Root (the catalog the reading used), /Info, /ID carried; no /Producer, no date', async () => {
  const input = stampCase('root-broken');
  const { out } = await appendWith(input, [one]);
  const tail = appended(out, input);
  expect(/\/Root (\d+) (\d+) R/.exec(tail)!.slice(1)).toEqual(['1', '0']);
  expect(text(out)).not.toMatch(/Producer|CreationDate|ModDate/);
  const info = await appendWith(stampCase('odd-object'), [one]);
  expect(appended(info.out, stampCase('odd-object'))).toContain('/Info 9 0 R');
});

test('new objects keep their generation; strings are written as hex; references as written', async () => {
  const input = stampCase('xref-table');
  const page: Maker = () => ({ num: 3, gen: 0, value: new PdfDict([['Type', new PdfName('Page')], ['Parent', new PdfRef(2, 0)], ['T', new PdfString(() => new Uint8Array([0x41, 0x28]), undefined, 2)]]) });
  const { out } = await appendWith(input, [page, one]);
  const tail = appended(out, input);
  expect(tail).toMatch(/(?:^|\n)3 0 obj\n<<\/Type\/Page\/Parent 2 0 R\/T<4128>>>/);
  expect(listedNumbers(tail)[0]).toBe(3);
});

test('a value that cannot be written is DAMAGED', async () => {
  const bad: Maker = (n) => ({ num: n, gen: 0, value: new PdfDict([['X', new PdfKeyword('foo')]]) });
  await expect(appendWith(stampCase('xref-table'), [bad])).rejects.toMatchObject({ code: 'DAMAGED' });
});

test('the same input gives the same bytes', async () => {
  for (const name of ['xref-table', 'xref-stream', 'startxref-nowhere', 'hybrid'] as const) {
    const a = (await appendWith(stampCase(name), [one])).out;
    const b = (await appendWith(stampCase(name), [one])).out;
    expect(Buffer.compare(a, b), name).toBe(0);
  }
});

test('the output reads back with the same pages, the new object in force', async () => {
  for (const name of STAMP_CASES) {
    const input = stampCase(name);
    const { out, plan } = await appendWith(input, [one]);
    const before = await open(input);
    const after = await open(out);
    expect(after.pageCount, name).toBe(before.pageCount);
    const reading: Partial<Reading> = {};
    const work = new Work(readArguments(out, undefined).limits, undefined);
    await drive(analyse(readArguments(out, undefined), work, reading), work);
    const marker = reading.reader!.resolve(new PdfRef(plan.numbers[0], 0));
    expect(marker instanceof PdfDict && (marker.get('Marker') as PdfName).name, name).toBe('Added');
  }
});

test('bytes after %%EOF and no final end of line: the reading takes the update as the last section', async () => {
  for (const name of ['tail-zeros', 'tail-html', 'tail-partial-file', 'no-final-eol'] as const) {
    const input = stampCase(name);
    const { out } = await appendWith(input, [one]);
    expect((await open(out)).inspect().pages, name).toBe((await open(input)).inspect().pages);
  }
});

// The other readers (pdf.js, poppler, MuPDF) are checked by the exit-test harness, not here; qpdf is one of the tools
// the suite already requires in CI.
test.skipIf(!hasTool('qpdf'))('bytes after %%EOF and no final end of line: qpdf takes the update as the last section and reports no new error', async () => {
  for (const name of ['tail-zeros', 'tail-html', 'tail-partial-file', 'no-final-eol'] as const) {
    const input = stampCase(name);
    const { out, plan } = await appendWith(input, [one]);
    withTempDir((dir) => {
      const a = join(dir, 'in.pdf');
      const b = join(dir, 'out.pdf');
      writeFileSync(a, input);
      writeFileSync(b, out);
      const before = spawnSync('qpdf', ['--check', a], { encoding: 'utf8' });
      const after = spawnSync('qpdf', ['--check', b], { encoding: 'utf8' });
      if (before.status === 0) expect(after.status, `${name}: ${after.stdout}${after.stderr}`).toBe(0);
      const shown = spawnSync('qpdf', [`--show-object=${plan.numbers[0]}`, b], { encoding: 'utf8' });
      expect(shown.stdout, name).toContain('/Marker /Added');
    });
  }
});

test('the full form leaves out the objects the reading could not parse, lists them free, and says which', async () => {
  const input = stampCase('odd-object');
  const { out, plan, repaired } = await appendWith(input, [one]);
  expect(repaired).toBe(true);
  expect(plan.form).toBe('full');
  expect(plan.omitted).toEqual([9]);
  expect(listedNumbers(appended(out, input))).not.toContain(9);
  // The update form leaves nothing out.
  expect((await appendWith(stampCase('xref-table'), [one])).plan.omitted).toEqual([]);
});

// The full form of an encrypted file: see stamp-encrypted.test.ts.

test('a repaired file whose trailer /Size is past 2^31 is LIMIT_EXCEEDED, without a walk over the numbers', async () => {
  const input = stampCase('entry-offsets');
  const t = text(input);
  const at = t.lastIndexOf('/Size ');
  const patched = new Uint8Array(Buffer.from(t.slice(0, at) + t.slice(at).replace(/\/Size \d+/, '/Size 2147483648'), 'latin1'));
  const { plan } = await appendWith(stampCase('entry-offsets'), [one]);
  expect(plan.form).toBe('full');
  const started = performance.now();
  await expectCode(stamp(patched, { text: 'x' }), 'LIMIT_EXCEEDED');
  expect(performance.now() - started).toBeLessThan(5_000);
});
