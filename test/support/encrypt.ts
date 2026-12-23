// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The standard security handler, revision 6 (AES-256), for encrypting test files: ISO 32000-2, 7.6.4.3.3
// (Algorithm 2.B), 7.6.4.4.7 to 7.6.4.4.9 (Algorithms 8 to 10). Written from the standard for the tests,
// independently of the library's reader; a test checks it against qpdf where qpdf is installed.
//
// Also revision 5, the deprecated AES-256 handler of Adobe's extension level 3 to PDF 1.7, which ISO 32000-2 replaced
// with revision 6: the same entries and the same file key, but every hash is one SHA-256 of the password, the salt
// and (for the owner) the 48 bytes of /U, where revision 6 iterates Algorithm 2.B.

import { createCipheriv, createHash, randomBytes } from 'node:crypto';

export interface Encryption {
  /** The encryption dictionary, as the body of an indirect object. */
  dictionary: string;
  /** `n 0 R` of that object. */
  ref: string;
  idHex: string;
  /** `{{text}}` in a body replaced by encrypted hex strings of object `num gen`. */
  strings(num: number, gen: number, body: string): string;
  /** Stream data encrypted for object `num gen`. */
  stream(num: number, gen: number, data: Uint8Array): Uint8Array;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function aes128NoPad(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const c = createCipheriv('aes-128-cbc', key, iv);
  c.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([c.update(data), c.final()]));
}

function aes256NoPad(key: Uint8Array, data: Uint8Array): Uint8Array {
  const c = createCipheriv('aes-256-cbc', key, Buffer.alloc(16));
  c.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([c.update(data), c.final()]));
}

/** Algorithm 2.B. */
export function hash2B(password: Uint8Array, salt: Uint8Array, userKey: Uint8Array): Uint8Array {
  let k = new Uint8Array(createHash('sha256').update(password).update(salt).update(userKey).digest());
  let round = 0;
  for (;;) {
    const one = Buffer.concat([password, k, userKey]);
    const k1 = Buffer.alloc(one.length * 64);
    for (let i = 0; i < 64; i += 1) one.copy(k1, i * one.length);
    const e = aes128NoPad(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let i = 0; i < 16; i += 1) sum += e[i];
    const alg = ['sha256', 'sha384', 'sha512'][sum % 3];
    k = new Uint8Array(createHash(alg).update(e).digest());
    round += 1;
    if (round >= 64 && e[e.length - 1] <= round - 32) break;
  }
  return k.subarray(0, 32);
}

/** The hash of revision 5: one SHA-256 of the password, the salt and the user key data (empty for the user). */
export function hashR5(password: Uint8Array, salt: Uint8Array, userKey: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(password).update(salt).update(userKey).digest());
}

export function encryptionFor(user: string, owner: string, objectNumber: number, revision: 5 | 6 = 6): Encryption {
  const hash = revision === 6 ? hash2B : hashR5;
  const fileKey = new Uint8Array(randomBytes(32));
  const id = new Uint8Array(randomBytes(16));
  const up = new Uint8Array(Buffer.from(user.normalize('NFKC'), 'utf8')).subarray(0, 127);
  const op = new Uint8Array(Buffer.from(owner.normalize('NFKC'), 'utf8')).subarray(0, 127);
  const uValidation = new Uint8Array(randomBytes(8));
  const uKey = new Uint8Array(randomBytes(8));
  const u = Buffer.concat([hash(up, uValidation, new Uint8Array(0)), uValidation, uKey]);
  const ue = aes256NoPad(hash(up, uKey, new Uint8Array(0)), fileKey);
  const oValidation = new Uint8Array(randomBytes(8));
  const oKey = new Uint8Array(randomBytes(8));
  const o = Buffer.concat([hash(op, oValidation, u), oValidation, oKey]);
  const oe = aes256NoPad(hash(op, oKey, u), fileKey);
  const p = -4;
  const perms = Buffer.alloc(16);
  perms.writeInt32LE(p, 0);
  perms.writeInt32LE(-1, 4);
  perms.write('Tadb', 8, 'latin1');
  randomBytes(4).copy(perms, 12);
  const ecb = createCipheriv('aes-256-ecb', fileKey, null);
  ecb.setAutoPadding(false);
  const permsEnc = Buffer.concat([ecb.update(perms), ecb.final()]);

  const encrypt = (data: Uint8Array): Uint8Array => {
    const iv = randomBytes(16);
    const c = createCipheriv('aes-256-cbc', fileKey, iv);
    return new Uint8Array(Buffer.concat([iv, c.update(data), c.final()]));
  };
  return {
    dictionary:
      `<< /Filter /Standard /V 5 /R ${revision} /Length 256 /CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV3 /Length 32 >> >>` +
      ` /StmF /StdCF /StrF /StdCF /O <${hex(o)}> /U <${hex(u)}> /OE <${hex(oe)}> /UE <${hex(ue)}> /P ${p} /Perms <${hex(permsEnc)}> >>`,
    ref: `${objectNumber} 0 R`,
    idHex: hex(id),
    strings: (_num, _gen, body) => body.replace(/\{\{([\s\S]*?)\}\}/g, (_, s: string) => `<${hex(encrypt(Buffer.from(s, 'latin1')))}>`),
    stream: (_num, _gen, data) => encrypt(data),
  };
}
