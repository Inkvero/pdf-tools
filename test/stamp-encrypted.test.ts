// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decryptString, objectCrypt, type SecurityHandler } from '../src/crypt.ts';
import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { stamp } from '../src/index.ts';
import { readArguments } from '../src/options.ts';
import { stringBytes } from '../src/text.ts';
import { REPAIRED_DIFFERENTLY } from '../src/update.ts';
import { PdfDict, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { availableReaders, extractText } from './support/readers.ts';
import { stampCase } from './support/stamp-cases.ts';
import { expectCode, hasTool, qpdfTransform, withTempDir } from './support/tools.ts';

const KINDS = [
  ['rc4-40', ['--allow-weak-crypto', '--encrypt', '', 'owner', '40', '--']],
  ['rc4-128', ['--allow-weak-crypto', '--encrypt', '', 'owner', '128', '--use-aes=n', '--']],
  ['aes-128', ['--encrypt', '', 'owner', '128', '--use-aes=y', '--']],
  ['aes-256', ['--encrypt', '', 'owner', '256', '--']],
] as const;

const latin1 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex').toUpperCase();
const KEY16 = Uint8Array.from({ length: 16 }, (_, i) => i);
const KEY32 = Uint8Array.from({ length: 32 }, (_, i) => i);

const handler = (method: 'rc4' | 'aes128' | 'aes256', key: Uint8Array): SecurityHandler => ({
  revision: method === 'aes256' ? 6 : 4,
  key,
  strings: method,
  streams: method,
  embeddedFiles: method,
  filters: new Map(),
  encryptMetadata: true,
});

// Computed once, outside this code: RC4 with the object key of the reference algorithm, and `openssl enc` with the
// object key (AES-128) or the file key (AES-256) and the IV derived as the writer derives it.
const PINNED_RC4 = '5D76BF8BB8';
const PINNED_AES128 = '38DEACD4BBEA75E01EDE2CED9D17D5BD33ED4656C552035C0FF872EE31C6FD66';
const PINNED_AES256 = 'F5D13616D3EBD3F41FCB6CE2FC498A3B6EBDFDA167C547A8703750EE8D37AAAB';

test('known answers: fixed key, num 12 gen 0, plaintext "Beleg"', () => {
  expect(hex(objectCrypt(handler('rc4', KEY16)).string(12, 0, latin1('Beleg')))).toBe(PINNED_RC4);
  expect(hex(objectCrypt(handler('aes128', KEY16)).string(12, 0, latin1('Beleg')))).toBe(PINNED_AES128);
  expect(hex(objectCrypt(handler('aes256', KEY32)).string(12, 0, latin1('Beleg')))).toBe(PINNED_AES256);
});

test('round trip: our decryption reads what we encrypt; the same bytes twice; Identity passes through', () => {
  for (const [method, key] of [['rc4', KEY16], ['aes128', KEY16], ['aes256', KEY32]] as const) {
    const h = handler(method, key);
    const c = objectCrypt(h);
    for (let n = 0; n <= 64; n += 1) {
      const plain = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
      const once = c.string(7, 1, plain);
      expect(hex(c.string(7, 1, plain))).toBe(hex(once));
      expect(hex(decryptString(h, 7, 1, once)), `${method} ${n}`).toBe(hex(plain));
      if (method !== 'rc4') expect(once.length).toBe(16 + (Math.floor(n / 16) + 1) * 16);
    }
  }
  const identity = objectCrypt({ ...handler('aes128', KEY16), strings: 'none', streams: 'none' });
  expect(hex(identity.stream(3, 0, latin1('q Q')))).toBe(hex(latin1('q Q')));
});

/** The stamped file as the reading sees it: reader and pages. */
async function readBack(bytes: Uint8Array): Promise<{ reading: Reading; pages: PageNode[] }> {
  const snapshot = readArguments(bytes, undefined);
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  await drive(analyse(snapshot, work, reading), work);
  const leaves: PageNode[] = [];
  await drive(readPages(reading.reader!, reading.catalog!, undefined, leaves), work);
  return { reading: reading as Reading, pages: leaves };
}

const idText = (v: PdfValue | undefined, reading: Reading): string =>
  Array.isArray(v) ? v.map((s) => (s instanceof PdfString ? hex(s.bytes()) : String(s))).join(' ') : String(reading.reader.resolve(v));
const encryptText = (v: PdfValue | undefined): string => (v instanceof PdfRef ? `${v.num} ${v.gen} R` : v instanceof PdfDict ? 'direct' : String(v));

/** Lines of `qpdf --check` that say something is wrong. */
function qpdfProblems(bytes: Uint8Array): string[] {
  return withTempDir((dir) => {
    const file = join(dir, 'in.pdf');
    writeFileSync(file, bytes);
    const r = spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
    return `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => /warning|error/i.test(l)).map((l) => l.replace(file, 'FILE'));
  });
}

test.skipIf(!hasTool('qpdf'))('each kind: stamped, decrypted by qpdf and read by every reader; /Encrypt and /ID kept', { timeout: 120_000 }, async () => {
  const text = 'Geheim · Šimić';
  for (const [kind, args] of KINDS) {
    const input = qpdfTransform(stampCase('xref-table'), [...args]);
    const { bytes, report } = await stamp(input, { text });
    expect(report.encrypted, kind).toBe(true);
    const before = await readBack(input);
    const after = await readBack(bytes);
    expect(encryptText(after.reading.reader.trailer.Encrypt), kind).toBe(encryptText(before.reading.reader.trailer.Encrypt));
    expect(idText(after.reading.reader.trailer.ID, after.reading), kind).toBe(idText(before.reading.reader.trailer.ID, before.reading));
    for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p.replace(/\s+/g, ' '), `${kind} ${tool}`).toContain(text);
    const plain = qpdfTransform(bytes, ['--decrypt']);
    for (const p of await extractText('pdfjs', plain)) expect(p.replace(/\s+/g, ' '), `${kind} decrypted`).toContain(text);
    expect(qpdfProblems(bytes).filter((l) => !qpdfProblems(input).includes(l)), kind).toEqual([]);
  }
});

test.skipIf(!hasTool('qpdf'))('direct strings from another object are encrypted for the page; the cross-reference stream stays plain', { timeout: 120_000 }, async () => {
  for (const [kind, args] of KINDS) {
    const input = qpdfTransform(stampCase('inherited-resources-with-string'), ['--object-streams=generate', ...args]);
    const { bytes } = await stamp(input, { text: 'x' });
    const { reading, pages } = await readBack(bytes);
    const page = pages[0];
    const holder = reading.reader.inForce((page.via as PdfRef).num);
    const res = page.node.get('Resources') as PdfDict;
    const oc = ((res.get('Properties') as PdfDict).get('OC1')) as PdfDict;
    const name = oc.get('Name') as PdfString;
    // Read back through the reading's own decryption, with the page's number and generation.
    expect(Buffer.from(stringBytes(reading.reader, name, holder)).toString('latin1'), kind).toBe('Layer one');
    // The new cross-reference stream (if the file ends in one) is plain: the reading found every new object.
    expect(qpdfProblems(bytes).filter((l) => !qpdfProblems(input).includes(l)), kind).toEqual([]);
    for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p, `${kind} ${tool}`).toContain('x');
  }
});

test.skipIf(!hasTool('qpdf'))('a file that needs a user password is refused ENCRYPTED', async () => {
  const input = qpdfTransform(stampCase('xref-table'), ['--encrypt', 'user', 'owner', '256', '--']);
  await expectCode(stamp(input, { text: 'x' }), 'ENCRYPTED');
});

test.skipIf(!hasTool('qpdf'))('an encrypted file with object streams takes an ordinary update; with a startxref that leads nowhere it is DAMAGED', { timeout: 120_000 }, async () => {
  for (const [kind, args] of KINDS) {
    const encrypted = qpdfTransform(stampCase('inherited-resources-with-string'), ['--object-streams=generate', ...args]);
    const { bytes, report } = await stamp(encrypted, { text: 'x' });
    expect(report.repaired, kind).toBe(false);
    expect(Buffer.from(bytes.subarray(encrypted.length)).toString('latin1'), kind).toMatch(/\/Prev \d+/);
    const { reading, pages } = await readBack(bytes);
    const node = pages[0].up!;
    const holder = reading.reader.inForce((node.via as PdfRef).num)!;
    const name = (((node.node.get('Resources') as PdfDict).get('Properties') as PdfDict).get('OC1') as PdfDict).get('Name') as PdfString;
    expect(Buffer.from(stringBytes(reading.reader, name, holder)).toString('latin1'), kind).toBe('Layer one');
    for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p, `${kind} ${tool}`).toContain('x');
    // A startxref that points nowhere: readers repair the file each in its own way.
    const t = Buffer.from(encrypted).toString('latin1');
    const at = t.lastIndexOf('startxref') + 'startxref'.length;
    const digits = /^\s*(\d+)/.exec(t.slice(at))!;
    const start = at + digits[0].length - digits[1].length;
    const input = new Uint8Array(encrypted);
    input.fill(0x30, start, start + digits[1].length);
    const error = await expectCode(stamp(input, { text: 'x' }), 'DAMAGED');
    expect(error.details, kind).toMatchObject({ reason: REPAIRED_DIFFERENTLY });
  }
});
