// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files encrypted with revision 5 of the standard security handler: the AES-256 handler of Adobe's extension level 3
// to PDF 1.7, deprecated by ISO 32000-2 in favour of revision 6 but still written by some tools. The files are made
// by the test encryptor (support/encrypt.ts) and, where qpdf is installed, by qpdf; what the library reads is
// compared with what qpdf and pdf.js read from the same bytes.

import { inspect, open } from '../src/index.ts';
import { doc } from './support/build.ts';
import { expectActive } from './support/kinds.ts';
import { expectCode, hasTool, qpdfTransform, runOn } from './support/tools.ts';

const CONTENT = 'SECRET-ATTACHMENT';

/** A one-page file with a title, a script in an object stream and one attachment, encrypted as `encrypt` says. */
const secretDoc = (encrypt?: { user: string; owner: string; revision?: 5 | 6 }): Uint8Array =>
  doc({
    trailer: '/Info 9 0 R',
    catalog: '/OpenAction 10 0 R /Names << /EmbeddedFiles << /Names [{{note.txt}} 11 0 R] >> >>',
    objects: [
      { num: 9, body: '<< /Title {{SECRET-TITLE}} >>' },
      { num: 11, body: '<< /Type /Filespec /F {{note.txt}} /UF {{note.txt}} /EF << /F 12 0 R >> >>' },
      { num: 12, dict: '/Type /EmbeddedFile /Subtype /text#2Fplain', stream: CONTENT },
    ],
    objectStreams: [{ num: 20, members: [{ num: 10, body: '<< /S /JavaScript /JS {{app.alert("SECRET-SCRIPT")}} >>' }] }],
    encrypt,
  });

const r5 = (user: string, owner: string): Uint8Array => secretDoc({ user, owner, revision: 5 });

describe('encrypted files (AES-256, revision 5)', () => {
  it('opens with the user password and with the owner password, and decrypts strings, object streams and files', async () => {
    const bytes = r5('user', 'owner');
    for (const password of ['user', 'owner']) {
      const pdf = await open(bytes, { password });
      expect(pdf.inspect().encrypted).toEqual({ revision: 5, userPassword: true });
      expectActive(pdf.inspect(), { javascript: 1, openAction: 1, embeddedFile: 1 });
      expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
      const files = pdf.readEmbeddedFiles().files;
      expect(files.map((f) => [f.name, f.size])).toEqual([['note.txt', CONTENT.length]]);
    }
  });

  it('opens a file protected by an owner password only, without a password', async () => {
    const pdf = await open(r5('', 'owner'));
    expect(pdf.inspect().encrypted).toEqual({ revision: 5, userPassword: false });
    expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
  });

  it('refuses a file that needs a password when none is given, and a wrong password', async () => {
    const bytes = r5('user', 'owner');
    const error = await expectCode(inspect(bytes), 'ENCRYPTED');
    expect(error.details.revision).toBe(5);
    await expectCode(inspect(bytes, { password: 'nope' }), 'WRONG_PASSWORD');
  });

  it('does not take a password of revision 6 for one of revision 5: the hashes differ', async () => {
    // The same passwords; each file opens only by its own hash, so a reader that used the other one fails here.
    for (const revision of [5, 6] as const) {
      const pdf = await open(secretDoc({ user: 'user', owner: 'owner', revision }), { password: 'user' });
      expect(pdf.inspect().encrypted?.revision).toBe(revision);
    }
  });

  it('accepts a password with non-ASCII characters', async () => {
    expect((await inspect(r5('pässwörd', 'ö'), { password: 'pässwörd' })).pages).toBe(1);
    expect((await inspect(r5('pässwörd', 'ö'), { password: 'ö' })).pages).toBe(1);
  });
});

describe.skipIf(!hasTool('qpdf'))('revision 5 against qpdf', () => {
  it('the test encryptor writes files that qpdf reads as revision 5 with both passwords', () => {
    const bytes = r5('user', 'owner');
    for (const password of ['user', 'owner']) {
      expect(runOn('qpdf', (f) => [`--password=${password}`, '--show-encryption', f], bytes)).toContain('R = 5');
    }
    expect(runOn('qpdf', (f) => ['--password=user', '--check', f], bytes)).toContain('No syntax or stream encoding errors found');
  });

  it('reads what qpdf decrypts from the test encryptor', async () => {
    const plain = qpdfTransform(r5('user', 'owner'), ['--password=user', '--decrypt']);
    const pdf = await open(plain);
    expect(pdf.inspect().encrypted).toBeNull();
    expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
    expect(pdf.readEmbeddedFiles().files.map((f) => [f.name, f.size])).toEqual([['note.txt', CONTENT.length]]);
  });

  it('opens files qpdf encrypts with revision 5', async () => {
    const plain = secretDoc();
    const args = (user: string): string[] => ['--encrypt', `--user-password=${user}`, '--owner-password=owner', '--bits=256', '--force-R5', '--', '--object-streams=generate'];
    const bytes = qpdfTransform(plain, args('user'));
    await expectCode(inspect(bytes), 'ENCRYPTED');
    await expectCode(inspect(bytes, { password: 'wrong' }), 'WRONG_PASSWORD');
    for (const password of ['user', 'owner']) {
      const pdf = await open(bytes, { password });
      expect(pdf.inspect().encrypted).toEqual({ revision: 5, userPassword: true });
      expectActive(pdf.inspect(), { javascript: 1, openAction: 1, embeddedFile: 1 });
      expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
      expect(pdf.readEmbeddedFiles().files.map((f) => [f.name, f.size])).toEqual([['note.txt', CONTENT.length]]);
    }
    const ownerOnly = qpdfTransform(plain, args(''));
    expect((await inspect(ownerOnly)).encrypted).toEqual({ revision: 5, userPassword: false });
  });
});

describe('revision 5 against pdf.js (legacy build, in Node)', () => {
  it('pdf.js reads the same title and attachment from the test encryptor with either password', async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const bytes = r5('user', 'owner');
    for (const password of ['user', 'owner']) {
      const task = pdfjs.getDocument({ data: bytes.slice(), password, verbosity: 0 });
      try {
        const d = await task.promise;
        const { info } = (await d.getMetadata()) as { info: { Title?: string } };
        expect(info.Title).toBe('SECRET-TITLE');
        const entries: [string, string][] = [];
        for (const [id, a] of (await d.getAttachments()) ?? []) {
          const content = a.content ?? (await d.getAttachmentContent(id));
          entries.push([a.filename, Buffer.from(content ?? []).toString('latin1')]);
        }
        expect(entries).toEqual([['note.txt', CONTENT]]);
      } finally {
        await task.destroy();
      }
    }
  });
});
