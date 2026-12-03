// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { open, inspect } from '../src/index.ts';
import { buildPdf, doc } from './support/build.ts';
import { expectActive } from './support/kinds.ts';
import { expectCode, hasTool, qpdfTransform, runOn } from './support/tools.ts';

const secretDoc = (encrypt?: { user: string; owner: string }) =>
  doc({
    trailer: '/Info 9 0 R',
    catalog: '/OpenAction 10 0 R',
    objects: [{ num: 9, body: '<< /Title {{SECRET-TITLE}} >>' }],
    objectStreams: [{ num: 20, members: [{ num: 10, body: '<< /S /JavaScript /JS {{app.alert("SECRET-SCRIPT")}} >>' }] }],
    encrypt,
  });

describe('encrypted files (AES-256, revision 6)', () => {
  it('opens a file protected by an owner password only, without a password', async () => {
    const pdf = await open(secretDoc({ user: '', owner: 'owner' }));
    const result = pdf.inspect();
    expect(result.encrypted).toEqual({ revision: 6, userPassword: false });
    expectActive(result, { javascript: 1, openAction: 1 });
    expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
  });

  it('refuses a file that needs a password when none is given', async () => {
    const error = await expectCode(inspect(secretDoc({ user: 'user', owner: 'owner' })), 'ENCRYPTED');
    expect(error.details.revision).toBe(6);
  });

  it('refuses a wrong password', async () => {
    await expectCode(inspect(secretDoc({ user: 'user', owner: 'owner' }), { password: 'nope' }), 'WRONG_PASSWORD');
  });

  it('opens with the user password and with the owner password', async () => {
    const bytes = secretDoc({ user: 'user', owner: 'owner' });
    for (const password of ['user', 'owner']) {
      const pdf = await open(bytes, { password });
      expect(pdf.inspect().encrypted).toEqual({ revision: 6, userPassword: true });
      expectActive(pdf.inspect(), { javascript: 1, openAction: 1 });
      expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
    }
  });

  it('accepts a password with non-ASCII characters', async () => {
    const bytes = secretDoc({ user: 'pässwörd', owner: 'ö' });
    expect((await inspect(bytes, { password: 'pässwörd' })).pages).toBe(1);
  });

  it('refuses certificate security', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
        { num: 4, body: '<< /Filter /Adobe.PubSec /SubFilter /adbe.pkcs7.s5 /V 4 /R 4 /Recipients [<00>] >>' },
      ],
      trailer: '/Encrypt 4 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]',
    });
    const error = await expectCode(inspect(bytes), 'UNSUPPORTED_SECURITY');
    expect(error.details.reason).toBe('certificate');
  });

  it('refuses an unknown security handler revision', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
        { num: 4, body: '<< /Filter /Standard /V 9 /R 9 /O <00> /U <00> /P -4 >>' },
      ],
      trailer: '/Encrypt 4 0 R /ID [<00> <00>]',
    });
    await expectCode(inspect(bytes), 'UNSUPPORTED_SECURITY');
  });

  it('reads a file whose /Encrypt points at nothing as not encrypted, as pdf.js does, and counts it as unresolved', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
      ],
      trailer: '/Encrypt 44 0 R',
    });
    const r = await inspect(bytes);
    expect(r.encrypted).toBeNull();
    expect(r.active.unresolved).toBe(1);
  });
});

describe.skipIf(!hasTool('qpdf'))('encrypted files written by qpdf', () => {
  const variants: { name: string; args: string[]; revision: number }[] = [
    { name: 'RC4 40-bit (R2)', args: ['40'], revision: 2 },
    { name: 'RC4 128-bit (R3)', args: ['128', '--use-aes=n'], revision: 3 },
    { name: 'AES-128 (R4)', args: ['128', '--use-aes=y'], revision: 4 },
    { name: 'AES-256 (R6)', args: ['256'], revision: 6 },
  ];
  for (const v of variants) {
    it(v.name, async () => {
      const plain = secretDoc();
      const args = ['--allow-weak-crypto', '--encrypt', '--user-password=user', '--owner-password=owner', `--bits=${v.args[0]}`, ...v.args.slice(1), '--', '--object-streams=generate'];
      const bytes = qpdfTransform(plain, args);
      await expectCode(inspect(bytes), 'ENCRYPTED');
      await expectCode(inspect(bytes, { password: 'wrong' }), 'WRONG_PASSWORD');
      for (const password of ['user', 'owner']) {
        const pdf = await open(bytes, { password });
        expect(pdf.inspect().encrypted).toEqual({ revision: v.revision, userPassword: true });
        expectActive(pdf.inspect(), { javascript: 1, openAction: 1 });
        expect(pdf.readMetadata().info.Title).toBe('SECRET-TITLE');
      }
      const ownerOnly = qpdfTransform(plain, ['--allow-weak-crypto', '--encrypt', '--user-password=', '--owner-password=owner', `--bits=${v.args[0]}`, ...v.args.slice(1), '--']);
      const result = await inspect(ownerOnly);
      expect(result.encrypted).toEqual({ revision: v.revision, userPassword: false });
      expectActive(result, { javascript: 1, openAction: 1 });
    });
  }

  it('the test encryptor writes files that qpdf opens with both passwords', () => {
    const bytes = secretDoc({ user: 'user', owner: 'owner' });
    for (const password of ['user', 'owner']) {
      const out = runOn('qpdf', (f) => [`--password=${password}`, '--show-encryption', f], bytes);
      expect(out).toContain('R = 6');
    }
    const check = runOn('qpdf', (f) => ['--password=user', '--check', f], bytes);
    expect(check).toContain('No syntax or stream encoding errors found');
  });
});
