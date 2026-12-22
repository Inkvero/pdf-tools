// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Reading files protected by the PDF standard security handler (ISO 32000-2, 7.6.4): revisions 2 to 6, RC4
// 40 to 128 bit, AES-128 and AES-256, with crypt filters (/V2, /AESV2, /AESV3, /Identity). Certificate
// (public-key) security is not read. Adapted from the Inkvero PDF editor's reader (Apache-2.0), with
// Node's crypto module in place of WebCrypto, so every step is synchronous.

import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { PdfToolsError } from './errors.ts';
import { PdfDict, PdfName, PdfString, type PdfValue } from './values.ts';

type Method = 'none' | 'rc4' | 'aes128' | 'aes256';

export interface SecurityHandler {
  revision: number;
  key: Uint8Array;
  strings: Method;
  streams: Method;
  embeddedFiles: Method;
  filters: Map<string, Method>;
  encryptMetadata: boolean;
}

/** Encryption of the strings and streams of new objects with a file's key and method, by object number and generation. */
export interface ObjectCrypt {
  string(num: number, gen: number, plain: Uint8Array): Uint8Array;
  stream(num: number, gen: number, plain: Uint8Array): Uint8Array;
}

const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const md5 = (data: Uint8Array): Uint8Array => new Uint8Array(createHash('md5').update(data).digest());

/** Bytes hashed between two steps of `md5Steps`. */
const HASH_STEP = 1 << 20;

/**
 * The MD5 of `parts` one after another, as `md5` of them joined gives it, in steps: HASH_STEP bytes at a time, with a
 * checkpoint and a step between two. (For the trailer's /ID, whose length the file decides.)
 */
export function* md5Steps(parts: Uint8Array[], checkpoint: () => void): Generator<void, Uint8Array, void> {
  const h = createHash('md5');
  let fed = 0;
  for (const part of parts) {
    for (let at = 0; at < part.length; ) {
      if (fed === HASH_STEP) {
        checkpoint();
        yield;
        fed = 0;
      }
      const n = Math.min(part.length - at, HASH_STEP - fed);
      h.update(part.subarray(at, at + n));
      at += n;
      fed += n;
    }
  }
  return new Uint8Array(h.digest());
}

const sha =(alg: 'sha256' | 'sha384' | 'sha512', ...parts: Uint8Array[]): Uint8Array => {
  const h = createHash(alg);
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};

/** The state of an RC4 cipher: its permutation and its two indices. */
interface Rc4 {
  s: Uint8Array;
  i: number;
  j: number;
}

/** The RC4 state after the key schedule of `key`. */
function rc4Start(key: Uint8Array): Rc4 {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  for (let i = 0, j = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 255;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
  }
  return { s, i: 0, j: 0 };
}

/**
 * RC4 of `data` from `from` to `to`, written to `out` at the same places, from the state `st`, which it leaves as the
 * next byte needs it. (A plain function, so that its loop runs as fast as in one call over all the data.)
 */
function rc4Part(st: Rc4, data: Uint8Array, out: Uint8Array, from: number, to: number): void {
  const { s } = st;
  let { i, j } = st;
  for (let k = from; k < to; k += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const t = s[i];
    s[i] = s[j];
    s[j] = t;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  st.i = i;
  st.j = j;
}

/** RC4 (encryption and decryption are the same). OpenSSL 3 no longer offers it by default. */
function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  rc4Part(rc4Start(key), data, out, 0, data.length);
  return out;
}

/** Bytes RC4 decrypts between two steps. */
const RC4_STEP = 1 << 20;

/**
 * `rc4(key, data)` in steps: RC4_STEP bytes at a time, the cipher's state carried from one to the next, with a
 * checkpoint and a step between two.
 */
function* rc4Steps(key: Uint8Array, data: Uint8Array, checkpoint: () => void): Generator<void, Uint8Array, void> {
  const st = rc4Start(key);
  const out = new Uint8Array(data.length);
  for (let at = 0; at < data.length; at += RC4_STEP) {
    if (at > 0) {
      checkpoint();
      yield;
    }
    rc4Part(st, data, out, at, Math.min(data.length, at + RC4_STEP));
  }
  return out;
}

function aesNoPad(encrypt: boolean, key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const alg = key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc';
  const c = encrypt ? createCipheriv(alg, key, iv) : createDecipheriv(alg, key, iv);
  c.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([c.update(data), c.final()]));
}

/** PDF AES: a 16-byte IV, then CBC with PKCS#5 padding. Tolerates truncated or badly padded data. */
function aesDecrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (data.length < 32) return new Uint8Array(0);
  const iv = data.subarray(0, 16);
  const body = data.subarray(16, 16 + Math.floor((data.length - 16) / 16) * 16);
  const raw = aesNoPad(false, key, iv, body);
  const p = raw[raw.length - 1];
  return p >= 1 && p <= 16 && raw.subarray(raw.length - p).every((x) => x === p) ? raw.subarray(0, raw.length - p) : raw;
}

/** Padding string of Algorithm 2 (7.6.4.3.2). */
const PASSWORD_PAD = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);
const padPassword = (pw: Uint8Array): Uint8Array => concat(pw.subarray(0, 32), PASSWORD_PAD.subarray(0, 32 - Math.min(32, pw.length)));
const xorKey = (key: Uint8Array, x: number): Uint8Array => key.map((b) => b ^ x);

/** PDFDocEncoding differs from Latin-1 only in a few places; the rest becomes "?" (revisions 2 to 4). */
const PDFDOC: Record<string, number> = {
  '•': 0x80, '†': 0x81, '‡': 0x82, '…': 0x83, '—': 0x84, '–': 0x85, 'ƒ': 0x86, '⁄': 0x87, '‹': 0x88, '›': 0x89,
  '−': 0x8a, '‰': 0x8b, '„': 0x8c, '“': 0x8d, '”': 0x8e, '‘': 0x8f, '’': 0x90, '‚': 0x91, '™': 0x92, 'ﬁ': 0x93,
  'ﬂ': 0x94, 'Ł': 0x95, 'Œ': 0x96, 'Š': 0x97, 'Ÿ': 0x98, 'Ž': 0x99, 'ı': 0x9a, 'ł': 0x9b, 'œ': 0x9c, 'š': 0x9d,
  'ž': 0x9e, '€': 0xa0,
};

/** Password bytes: PDFDocEncoding, at most 32 bytes (R2 to R4); UTF-8 after NFKC (standing in for SASLprep), at most 127 bytes (R5, R6). */
function passwordBytes(pw: string, revision: number): Uint8Array {
  if (revision >= 5) return new Uint8Array(Buffer.from(pw.normalize('NFKC'), 'utf8')).subarray(0, 127);
  // (The first 32 characters lie within the first 64 code units: the rest of a long password is never split.)
  return Uint8Array.from([...pw.slice(0, 64)].slice(0, 32), (c) => PDFDOC[c] ?? (c.charCodeAt(0) < 256 ? c.charCodeAt(0) : 0x3f));
}

/**
 * Algorithm 2: the file key from a user password (R2 to R4). `n` is the key length in bytes. A step of the reading:
 * the hash over the trailer's /ID is made in steps (see `md5Steps`), with `checkpoint` called between two.
 */
function* legacyFileKey(pw: Uint8Array, o: Uint8Array, p: number, id0: Uint8Array, r: number, n: number, encryptMetadata: boolean, checkpoint: () => void): Generator<void, Uint8Array, void> {
  const pb = new Uint8Array(4);
  new DataView(pb.buffer).setInt32(0, p, true);
  let h = yield* md5Steps([padPassword(pw), o.subarray(0, 32), pb, id0, r >= 4 && !encryptMetadata ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0)], checkpoint);
  if (r >= 3) for (let i = 0; i < 50; i += 1) h = md5(h.subarray(0, n));
  return h.slice(0, r === 2 ? 5 : n);
}

/** Algorithms 4 and 5: the /U value for a file key (R2: 32 bytes; R3 and later: the 16 bytes compared). In steps, as `legacyFileKey`. */
function* legacyU(key: Uint8Array, r: number, id0: Uint8Array, checkpoint: () => void): Generator<void, Uint8Array, void> {
  if (r === 2) return rc4(key, PASSWORD_PAD);
  let x = rc4(key, yield* md5Steps([PASSWORD_PAD, id0], checkpoint));
  for (let i = 1; i <= 19; i += 1) x = rc4(xorKey(key, i), x);
  return x;
}

/** Algorithm 3 steps a to d: the RC4 key made from the owner password. */
function ownerRc4Key(ownerPw: Uint8Array, r: number, n: number): Uint8Array {
  let h = md5(padPassword(ownerPw));
  if (r >= 3) for (let i = 0; i < 50; i += 1) h = md5(h.subarray(0, n));
  return h.slice(0, r === 2 ? 5 : n);
}

/** Algorithm 7, first half: the padded user password recovered from /O with an owner password. */
function userFromOwner(ownerPw: Uint8Array, o: Uint8Array, r: number, n: number): Uint8Array {
  const k = ownerRc4Key(ownerPw, r, n);
  let x: Uint8Array = o.slice(0, 32);
  if (r === 2) return rc4(k, x);
  for (let i = 19; i >= 0; i -= 1) x = rc4(xorKey(k, i), x);
  return x;
}

/** Algorithm 1: the key of one object (RC4 and AES-128). */
function objectKey(fileKey: Uint8Array, num: number, gen: number, aes: boolean): Uint8Array {
  const b = new Uint8Array([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]);
  const h = md5(concat(fileKey, b, aes ? new Uint8Array([0x73, 0x41, 0x6c, 0x54]) : new Uint8Array(0)));
  return h.subarray(0, Math.min(fileKey.length + 5, 16));
}

/** Algorithm 2.B (R6): the hardened hash. `udata` is the 48-byte /U for owner checks, empty for user checks. */
function hashR6(pw: Uint8Array, salt: Uint8Array, udata: Uint8Array): Uint8Array {
  let k = sha('sha256', pw, salt, udata);
  for (let i = 0; ; ) {
    const k1 = concat(pw, k, udata);
    const block = new Uint8Array(k1.length * 64);
    for (let j = 0; j < 64; j += 1) block.set(k1, j * k1.length);
    const e = aesNoPad(true, k.subarray(0, 16), k.subarray(16, 32), block);
    let sum = 0;
    for (let j = 0; j < 16; j += 1) sum += e[j];
    k = sha((['sha256', 'sha384', 'sha512'] as const)[sum % 3], e);
    i += 1;
    if (i >= 64 && e[e.length - 1] <= i - 32) break;
  }
  return k.slice(0, 32);
}
const hashR5 = (pw: Uint8Array, salt: Uint8Array, udata: Uint8Array): Uint8Array => sha('sha256', pw, salt, udata).slice(0, 32);

const unsupported = (reason: string, revision?: number): PdfToolsError =>
  new PdfToolsError('UNSUPPORTED_SECURITY', `the file is encrypted in a way this library does not read (${reason})`, revision === undefined ? { reason } : { reason, revision });

const nameOf = (v: PdfValue | undefined): string | undefined => (v instanceof PdfName ? v.name : undefined);
const numOf = (v: PdfValue | undefined): number | undefined => (typeof v === 'number' ? v : undefined);
const bytesOf = (v: PdfValue | undefined): Uint8Array | undefined => (v instanceof PdfString ? v.bytes() : undefined);

/** The method of crypt filter dictionary `d`. */
function methodOf(d: PdfDict, resolve: (v: PdfValue | undefined) => PdfValue): Method {
  const cfm = nameOf(resolve(d.get('CFM'))) ?? 'None';
  if (cfm === 'V2') return 'rc4';
  if (cfm === 'AESV2') return 'aes128';
  if (cfm === 'AESV3') return 'aes256';
  if (cfm === 'None') return 'none';
  throw unsupported('method');
}

/**
 * Entries and keys of /CF read by `openSecurity` between two steps, or fewer when CF_STEP_MS have passed since the
 * last step (the clock looked at every CF_LOOK of them): the value of each key is resolved, through up to maxDepth
 * references.
 */
const CF_STEP = 4096;
const CF_LOOK = 64;
const CF_STEP_MS = 2;

/** The revision a file's encryption dictionary declares, for reports. */
export const revisionOf = (enc: PdfDict, resolve: (v: PdfValue | undefined) => PdfValue): number => numOf(resolve(enc.get('R'))) ?? 0;

/**
 * Opens the standard security handler with `password`; null when the password does not fit. Throws
 * `UNSUPPORTED_SECURITY` for certificate security and for revisions or methods it does not read. A step of the
 * reading: the hashes over the trailer's /ID (`id0`) are made in steps, with `checkpoint` called between two.
 * The crypt filters are read in steps too (see CF_STEP), with `checkpoint` called before each.
 */
export function* openSecurity(enc: PdfDict, id0: Uint8Array, password: string, resolve: (v: PdfValue | undefined) => PdfValue, checkpoint: () => void): Generator<void, SecurityHandler | null, void> {
  const filter = nameOf(resolve(enc.get('Filter')));
  const r = numOf(resolve(enc.get('R'))) ?? 0;
  if (filter !== 'Standard') {
    const certificate = filter === 'Adobe.PubSec' || enc.has('Recipients') || /^adbe\.pkcs7/.test(nameOf(resolve(enc.get('SubFilter'))) ?? '');
    throw unsupported(certificate ? 'certificate' : 'handler', r || undefined);
  }
  const v = numOf(resolve(enc.get('V'))) ?? 0;
  const o = bytesOf(resolve(enc.get('O')));
  const u = bytesOf(resolve(enc.get('U')));
  const p = numOf(resolve(enc.get('P'))) ?? -4;
  const em = resolve(enc.get('EncryptMetadata'));
  const encryptMetadata = em !== false;
  if (![1, 2, 4, 5].includes(v) || r < 2 || r > 6 || !o || !u) throw unsupported('revision', r);
  const cfValue = resolve(enc.get('CF'));
  const cf = cfValue instanceof PdfDict ? cfValue : undefined;
  let strings: Method;
  let streams: Method;
  let embeddedFiles: Method;
  const filters = new Map<string, Method>();
  if (v >= 4) {
    // The crypt filters in time linear in /CF: one pass keeps the last value of each key, as `get` gives it, and the
    // method of a filter dictionary is read once, however many keys lead to it (a lookup of each key with `get`
    // would scan all the entries again). A step, after a checkpoint, every CF_STEP entries or keys, or sooner on the
    // clock.
    const last = new Map<string, PdfValue>();
    let looked = 0;
    let stepped = 0;
    let steppedAt = performance.now();
    /** After an entry or a key: whether a step is due (see CF_STEP). */
    const due = (): boolean => {
      if ((++looked & (CF_LOOK - 1)) !== 0) return false;
      const now = performance.now();
      if (looked - stepped < CF_STEP && now - steppedAt < CF_STEP_MS) return false;
      stepped = looked;
      steppedAt = now;
      return true;
    };
    for (const [k, value] of cf?.entries ?? []) {
      if (due()) {
        checkpoint();
        yield;
      }
      last.set(k, value);
    }
    const methods = new Map<PdfDict, Method>();
    const methodNamed = (name: string | undefined): Method => {
      if (!name || name === 'Identity') return 'none';
      const d = resolve(last.get(name));
      if (!(d instanceof PdfDict)) return 'none';
      let method = methods.get(d);
      if (method === undefined) {
        method = methodOf(d, resolve);
        methods.set(d, method);
      }
      return method;
    };
    for (const k of last.keys()) {
      if (due()) {
        checkpoint();
        yield;
      }
      filters.set(k, methodNamed(k));
    }
    strings = methodNamed(nameOf(resolve(enc.get('StrF'))));
    streams = methodNamed(nameOf(resolve(enc.get('StmF'))));
    const eff = nameOf(resolve(enc.get('EFF')));
    embeddedFiles = eff ? methodNamed(eff) : streams;
  } else {
    strings = streams = embeddedFiles = 'rc4';
  }
  const pw = passwordBytes(password, r);
  let key: Uint8Array | null = null;
  if (r >= 5) {
    if (o.length < 48 || u.length < 48) throw unsupported('revision', r);
    const hash = r === 6 ? hashR6 : hashR5;
    const ue = bytesOf(resolve(enc.get('UE')));
    const oe = bytesOf(resolve(enc.get('OE')));
    const u48 = u.subarray(0, 48);
    if (oe && oe.length >= 32 && equal(hash(pw, o.subarray(32, 40), u48), o.subarray(0, 32))) {
      key = aesNoPad(false, hash(pw, o.subarray(40, 48), u48), new Uint8Array(16), oe.subarray(0, 32));
    } else if (ue && ue.length >= 32 && equal(hash(pw, u.subarray(32, 40), new Uint8Array(0)), u.subarray(0, 32))) {
      key = aesNoPad(false, hash(pw, u.subarray(40, 48), new Uint8Array(0)), new Uint8Array(16), ue.subarray(0, 32));
    }
  } else {
    let bits = v === 1 ? 40 : numOf(resolve(enc.get('Length'))) ?? (v === 4 ? 0 : 40);
    if (v === 4 && bits < 40) {
      const std = resolve(cf?.get(nameOf(resolve(enc.get('StmF'))) ?? 'StdCF'));
      const l = std instanceof PdfDict ? numOf(resolve(std.get('Length'))) : undefined;
      bits = l ? (l <= 32 ? l * 8 : l) : 128;
    }
    if (strings === 'aes128' || streams === 'aes128') bits = 128;
    const n = Math.max(5, Math.min(16, Math.floor(bits / 8)));
    const tryUser = function* (upw: Uint8Array): Generator<void, Uint8Array | null, void> {
      const k = yield* legacyFileKey(upw, o, p, id0, r, n, encryptMetadata, checkpoint);
      const check = yield* legacyU(k, r, id0, checkpoint);
      return equal(check, u.subarray(0, check.length === 32 ? 32 : 16)) ? k : null;
    };
    key = (yield* tryUser(pw)) ?? (yield* tryUser(userFromOwner(pw, o, r, n)));
  }
  return key && { revision: r, key, strings, streams, embeddedFiles, filters, encryptMetadata };
}

function crypt(h: SecurityHandler, method: Method, num: number, gen: number, data: Uint8Array): Uint8Array {
  switch (method) {
    case 'none':
      return data;
    case 'rc4':
      return rc4(objectKey(h.key, num, gen, false), data);
    case 'aes128':
      return aesDecrypt(objectKey(h.key, num, gen, true), data);
    case 'aes256':
      return aesDecrypt(h.key, data);
  }
}

/** A string of object `num gen`, decrypted. */
export const decryptString = (h: SecurityHandler, num: number, gen: number, data: Uint8Array): Uint8Array => crypt(h, h.strings, num, gen, data);

/** As `decryptString`, in steps: RC4 decrypts as `rc4Steps` does, with `checkpoint` called between two steps. */
export function* decryptStringSteps(h: SecurityHandler, num: number, gen: number, data: Uint8Array, checkpoint: () => void): Generator<void, Uint8Array, void> {
  return h.strings === 'rc4' ? yield* rc4Steps(objectKey(h.key, num, gen, false), data, checkpoint) : crypt(h, h.strings, num, gen, data);
}

/**
 * The data of stream object `num gen`, decrypted, and the filters still to apply: a leading /Crypt filter
 * chooses the crypt filter and is removed. A step of the reading: RC4 decrypts in steps (see `rc4Steps`), with
 * `checkpoint` called between two.
 */
export function* decryptStream(
  h: SecurityHandler,
  num: number,
  gen: number,
  dict: PdfDict,
  data: Uint8Array,
  names: string[],
  parms: (PdfDict | undefined)[],
  resolve: (v: PdfValue | undefined) => PdfValue,
  checkpoint: () => void,
): Generator<void, { data: Uint8Array; names: string[]; parms: (PdfDict | undefined)[] }, void> {
  const type = nameOf(resolve(dict.get('Type')));
  let method = type === 'EmbeddedFile' ? h.embeddedFiles : h.streams;
  if (type === 'Metadata' && !h.encryptMetadata) method = 'none';
  if (names[0] === 'Crypt') {
    const name = nameOf(resolve(parms[0]?.get('Name')));
    method = name && name !== 'Identity' ? h.filters.get(name) ?? 'none' : 'none';
    names = names.slice(1);
    parms = parms.slice(1);
  }
  const out = method === 'rc4' ? yield* rc4Steps(objectKey(h.key, num, gen, false), data, checkpoint) : crypt(h, method, num, gen, data);
  return { data: out, names, parms };
}

/**
 * PDF AES encryption: a 16-byte IV, then CBC with PKCS #5 padding. The IV is derived from the key, the object and the
 * data (the first 16 bytes of SHA-256 of the key, "iv", the number as 4 bytes and the generation as 2 bytes, big
 * endian, and the data), so that the same input always gives the same file. It is never reused for different data
 * under the same key.
 */
function aesEncrypt(key: Uint8Array, num: number, gen: number, data: Uint8Array): Uint8Array {
  const where = new Uint8Array([(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255, (gen >>> 8) & 255, gen & 255]);
  const iv = sha('sha256', key, new Uint8Array([0x69, 0x76]), where, data).subarray(0, 16);
  const pad = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + pad);
  padded.set(data);
  padded.fill(pad, data.length);
  return concat(iv, aesNoPad(true, key, iv, padded));
}

function encrypt(h: SecurityHandler, method: Method, num: number, gen: number, data: Uint8Array): Uint8Array {
  switch (method) {
    case 'none':
      return data;
    case 'rc4':
      return rc4(objectKey(h.key, num, gen, false), data);
    case 'aes128':
      return aesEncrypt(objectKey(h.key, num, gen, true), num, gen, data);
    case 'aes256':
      return aesEncrypt(h.key, num, gen, data);
  }
}

/** Encryption of new objects with the file's own key and methods: strings with its string method, streams with its stream method. */
export function objectCrypt(h: SecurityHandler): ObjectCrypt {
  return {
    string: (num, gen, plain) => encrypt(h, h.strings, num, gen, plain),
    stream: (num, gen, plain) => encrypt(h, h.streams, num, gen, plain),
  };
}
