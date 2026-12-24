// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The hashes over the trailer's /ID made when an RC4 or AES-128 file is opened (the file key, and the /U it is checked
// against), in steps: MD5 is fed 1 MiB at a time, with a checkpoint and a step between two. The digest is the one MD5
// of the whole gives, at every length around a step's edge, so a file opens with the key it was made with; the reader
// decodes the /ID in steps and opens the encryption in those steps, and an abort or the time limit is seen between
// two. The files are made in code.

import { createHash } from 'node:crypto';
import { md5Steps, openSecurity } from '../src/crypt.ts';
import { readStructure } from '../src/document.ts';
import { open } from '../src/index.ts';
import { Lexer } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import { PdfDict, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { doc, latin1 } from './support/build.ts';
import { rc4EncryptionFor } from './support/encrypt.ts';

const MiB = 1 << 20;

/** Runs `steps` to the end: its value and how many steps it gave. */
function run<T>(steps: Generator<void, T, void>): { value: T; steps: number } {
  let n = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    n += 1;
  }
}

/** `n` bytes of a fixed pseudo-random sequence. */
function noise(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0, s = seed; i < n; i += 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    out[i] = s >>> 16;
  }
  return out;
}

const md5 = (parts: Uint8Array[]): Uint8Array => new Uint8Array(createHash('md5').update(Buffer.concat(parts)).digest());
const resolve = (v: PdfValue | undefined): PdfValue => v ?? null;

/** An RC4 (revision 3) encryption whose /ID begins with `id`, with an empty user password: its dictionary and key. */
function encryption(id: Uint8Array): { enc: PdfDict; key: Uint8Array } {
  const e = rc4EncryptionFor('', 'owner', 9, id);
  const enc = new Lexer(latin1(e.dictionary), new Work(DEFAULT_LIMITS, undefined)).valueAt(0).value;
  if (!(enc instanceof PdfDict)) throw new Error('not a dictionary');
  return { enc, key: e.key };
}

describe('MD5 in steps', () => {
  it('gives the digest of one pass, at every length around the edge of a step, however the bytes are split', () => {
    for (const n of [0, 1, MiB - 1, MiB, MiB + 1, 2 * MiB, 3 * MiB + 517]) {
      const data = noise(n);
      // Whole; after a password-sized part and before a short one; with empty parts between.
      for (const parts of [[data], [noise(68, 3), data, noise(4, 5)], [new Uint8Array(0), data.subarray(0, n >> 1), new Uint8Array(0), data.subarray(n >> 1)]]) {
        const r = run(md5Steps(parts, () => {}));
        expect(Buffer.from(r.value).equals(Buffer.from(md5(parts))), `${n} bytes in ${parts.length} parts`).toBe(true);
        const total = parts.reduce((s, p) => s + p.length, 0);
        expect(r.steps).toBe(Math.max(0, Math.ceil(total / MiB) - 1));
      }
    }
  });

  it('sees the time limit and an abort between two steps, and not within one', () => {
    const data = [noise(2 * MiB)];
    expect(() => run(md5Steps(data, () => new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined).checkpoint()))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => run(md5Steps(data, () => new Work(DEFAULT_LIMITS, AbortSignal.abort()).checkpoint()))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    expect(run(md5Steps([noise(MiB)], () => new Work(DEFAULT_LIMITS, AbortSignal.abort()).checkpoint())).steps).toBe(0);
  });
});

describe('the file key and its check, over a long /ID', () => {
  it('an RC4 file opens with the key it was made with, at every length of /ID around the edge of a step', () => {
    // The file key hashes 68 bytes before /ID (the padded password, /O and /P), the check of /U 32 (the padding).
    for (const n of [16, MiB - 69, MiB - 68, MiB - 67, MiB - 33, MiB - 32, MiB - 31, 2 * MiB + 517]) {
      const id = noise(n, 11);
      const { enc, key } = encryption(id);
      // The empty user password; the owner password (the user password is recovered from /O, then tried); neither.
      for (const password of ['', 'owner']) {
        const handler = run(openSecurity(enc, id, password, resolve, () => {})).value;
        expect(handler && Buffer.from(handler.key).equals(Buffer.from(key)), `${n} bytes, password '${password}'`).toBe(true);
      }
      expect(run(openSecurity(enc, id, 'other', resolve, () => {})).value).toBeNull();
    }
  });

  it('gives a step after every 1 MiB hashed', () => {
    const id = noise(2 * MiB + 517, 11);
    const { enc } = encryption(id);
    // The file key and the check: 3 MiB of each, two steps each. With the owner password, tried first as the user
    // password, twice as many.
    expect(run(openSecurity(enc, id, '', resolve, () => {})).steps).toBe(4);
    expect(run(openSecurity(enc, id, 'owner', resolve, () => {})).steps).toBe(8);
    expect(run(openSecurity(encryption(noise(16)).enc, noise(16), 'owner', resolve, () => {})).steps).toBe(0);
  });

  it('the reader opens the encryption in those steps, under its time limit and abort signal', async () => {
    const make = (n: number): Uint8Array => doc({ objects: [{ num: 5, body: '<< /Title {{A letter}} >>' }], trailer: '/Info 5 0 R', encrypt: { user: '', owner: 'owner', method: 'rc4-128', id: noise(n, 13) } });
    const reader = async (bytes: Uint8Array, signal?: AbortSignal) => {
      const work = new Work(DEFAULT_LIMITS, signal);
      return (await drive(readStructure(bytes, work), work)).reader;
    };
    const long = make(2 * MiB + 517);
    // The /ID, written in 4,195,338 hex digits, decoded 64 KB at a time (64 steps), then the hashes (4).
    expect(run((await reader(long)).openEncryption(undefined))).toEqual({ value: { revision: 3, userPassword: false }, steps: 68 });
    // An abort while the hashes are made (after their first two steps): the next step sees it. (With a short /ID there
    // is no step, and nothing to see it.)
    const controller = new AbortController();
    const stopped = (await reader(long, controller.signal)).openEncryption(undefined);
    for (let i = 0; i < 66; i += 1) stopped.next();
    controller.abort();
    expect(() => stopped.next()).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    const short = new AbortController();
    const quick = await reader(make(16), short.signal);
    short.abort();
    expect(run(quick.openEncryption(undefined)).steps).toBe(0);
    // And the file reads as before.
    const pdf = await open(long);
    expect(pdf.inspect().encrypted).toEqual({ revision: 3, userPassword: false });
    expect(pdf.readMetadata().info.Title).toBe('A letter');
  });
});
