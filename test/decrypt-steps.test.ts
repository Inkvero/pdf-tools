// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// RC4 decryption of a stream or a string in steps: 1 MiB at a time, the cipher's state carried from one part to the
// next, with a checkpoint and a step between two parts. The data decrypts to the same bytes as in one pass, at every
// length around a part's edge; the reader decrypts a long RC4 stream in steps, the document information's strings are
// decoded and decrypted in steps, and an abort or the time limit is seen between two parts. The files are made in code.

import { decryptStream, decryptStringSteps, type SecurityHandler } from '../src/crypt.ts';
import { analyse, readStructure } from '../src/document.ts';
import { open } from '../src/index.ts';
import { DEFAULT_LIMITS, readArguments } from '../src/options.ts';
import type { Reader } from '../src/reader.ts';
import { stringBytesSteps } from '../src/text.ts';
import { PdfDict, PdfString } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { doc } from './support/build.ts';
import { rc4, rc4ObjectKey } from './support/encrypt.ts';
import { expectCode } from './support/tools.ts';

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

/** Text of `n` letters and spaces, from a fixed sequence. */
const letters = (n: number): string => Buffer.from(noise(n, 11).map((b) => (b % 27 === 26 ? 0x20 : 0x61 + (b % 27)))).toString('latin1');

/** A handler that decrypts streams and strings with RC4 under the file key `key`. */
const rc4Handler = (key: Uint8Array): SecurityHandler => ({ revision: 3, key, strings: 'rc4', streams: 'rc4', embeddedFiles: 'rc4', filters: new Map(), encryptMetadata: true });

const KEY = noise(16, 3);
const DICT = new PdfDict([]);

/** `decryptStream` of `data` as object 12 0, under `work`'s budget. */
const decrypting = (data: Uint8Array, work = new Work(DEFAULT_LIMITS, undefined)) =>
  decryptStream(rc4Handler(KEY), 12, 0, DICT, data, [], [], (v) => v ?? null, () => work.checkpoint());

/** A one-page file, encrypted with RC4 128-bit, whose catalog's XMP packet (object 5) is `text`. */
const rc4Xmp = (text: string): Uint8Array =>
  doc({
    catalog: '/Metadata 5 0 R',
    objects: [{ num: 5, dict: '/Type /Metadata /Subtype /XML', stream: text }],
    encrypt: { user: '', owner: 'owner', method: 'rc4-128' },
  });

/** The reader of `bytes` (under `signal`), its encryption opened, and definition `num` in force. */
async function opened(bytes: Uint8Array, num: number, signal?: AbortSignal): Promise<{ reader: Reader; dict: PdfDict; d: NonNullable<ReturnType<Reader['inForce']>> }> {
  const work = new Work(DEFAULT_LIMITS, signal);
  const { reader } = await drive(readStructure(bytes, work), work);
  run(reader.openEncryption(undefined));
  const d = reader.inForce(num);
  if (!d || !(d.value instanceof PdfDict)) throw new Error('no such stream');
  return { reader, dict: d.value, d };
}

describe('RC4 decryption of a stream, in steps', () => {
  it('gives the bytes one pass gives, at every length around the edge of a part', () => {
    const key = rc4ObjectKey(KEY, 12, 0);
    for (const n of [0, 1, MiB - 1, MiB, MiB + 1, 2 * MiB, 3 * MiB + 517]) {
      const data = noise(n);
      const { value } = run(decrypting(data));
      expect(Buffer.from(value.data).equals(Buffer.from(rc4(key, data))), `${n} bytes`).toBe(true);
    }
  });

  it('gives a step after every 1 MiB, none for a stream of 1 MiB or less', () => {
    expect(run(decrypting(noise(MiB))).steps).toBe(0);
    expect(run(decrypting(noise(MiB + 1))).steps).toBe(1);
    expect(run(decrypting(noise(3 * MiB + 517))).steps).toBe(3);
  });

  it('sees the time limit and an abort between two parts', () => {
    const data = noise(2 * MiB);
    expect(() => run(decrypting(data, new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined)))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
    expect(() => run(decrypting(data, new Work(DEFAULT_LIMITS, AbortSignal.abort())))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    // Within one part there is nothing to check.
    expect(run(decrypting(noise(MiB), new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined))).value.data.length).toBe(MiB);
  });

  it('the reader decrypts a long RC4 stream in those steps, and reads the text it held', async () => {
    const text = letters(3 * MiB + 517);
    const bytes = rc4Xmp(text);
    const { reader, dict, d } = await opened(bytes, 5);
    const { value, steps } = run(reader.streamData(d, dict));
    expect(Buffer.from(value).toString('latin1')).toBe(text);
    expect(steps).toBeGreaterThanOrEqual(3);
    const pdf = await open(bytes);
    expect(pdf.inspect().encrypted).toEqual({ revision: 3, userPassword: false });
    expect(pdf.readMetadata().xmp).toBe(text);
  });

  it('a short RC4 stream decrypts in one step, as before', async () => {
    const { reader, dict, d } = await opened(rc4Xmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>'), 5);
    const { value, steps } = run(reader.streamData(d, dict));
    expect(Buffer.from(value).toString('latin1')).toBe('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>');
    expect(steps).toBe(0);
  });

  it('an RC4-encrypted string decrypts in the same steps', () => {
    const key = rc4ObjectKey(KEY, 12, 0);
    for (const [n, steps] of [[MiB, 0], [3 * MiB + 517, 3]]) {
      const data = noise(n, 5);
      const r = run(decryptStringSteps(rc4Handler(KEY), 12, 0, data, () => {}));
      expect(Buffer.from(r.value).equals(Buffer.from(rc4(key, data))), `${n} bytes`).toBe(true);
      expect(r.steps).toBe(steps);
    }
    const work = new Work({ ...DEFAULT_LIMITS, timeoutMs: 0 }, undefined);
    expect(() => run(decryptStringSteps(rc4Handler(KEY), 12, 0, noise(2 * MiB), () => work.checkpoint()))).toThrow(expect.objectContaining({ code: 'TIMEOUT' }));
  });

  it('the document information is read in steps: each string decoded, then decrypted', async () => {
    // The same objects, with and without /Info naming the one that holds a title of 4 MiB: only reading it makes the
    // difference in steps (a step per 64 KB decoded, and one per 1 MiB decrypted).
    const title = letters(4 * MiB);
    const make = (info: boolean): Uint8Array =>
      doc({ objects: [{ num: 5, body: `<< /Title {{${title}}} >>` }], trailer: info ? '/Info 5 0 R' : '', encrypt: { user: '', owner: 'owner', method: 'rc4-128' } });
    // (With the clock held still, so that the rest of the reading gives the same steps for both.)
    const steps = (bytes: Uint8Array): number => {
      const spy = vi.spyOn(performance, 'now').mockImplementation(() => 1_000);
      try {
        const snapshot = readArguments(bytes, {});
        return run(analyse(snapshot, new Work(snapshot.limits, undefined))).steps;
      } finally {
        spy.mockRestore();
      }
    };
    // The encrypted title is written as a hex string of 8 MiB: decoded 64 KB at a time, 127 steps; then decrypted,
    // 3 steps.
    const decoded = (2 * title.length) / (64 * 1024) - 1;
    expect(steps(make(true))).toBeGreaterThanOrEqual(steps(make(false)) + decoded + 3);
    expect((await open(make(true))).readMetadata().info.Title).toBe(title);
  });

  it("the reader's abort signal is what the decryption of a stream and of a string checks between two parts", async () => {
    // Driven here rather than by the reading's drive loop, whose own checkpoint would see the abort as well.
    const stream = new AbortController();
    const xmp = await opened(rc4Xmp(letters(3 * MiB)), 5, stream.signal);
    stream.abort();
    expect(() => run(xmp.reader.streamData(xmp.d, xmp.dict))).toThrow(expect.objectContaining({ code: 'ABORTED' }));
    // A title of 4 MiB, written as a hex string of 8 MiB: the abort comes once it is decoded (127 steps), so that only
    // a checkpoint of its decryption sees it.
    const title = letters(4 * MiB);
    const string = new AbortController();
    const info = await opened(doc({ objects: [{ num: 5, body: `<< /Title {{${title}}} >>` }], trailer: '/Info 5 0 R', encrypt: { user: '', owner: 'owner', method: 'rc4-128' } }), 5, string.signal);
    const steps = stringBytesSteps(info.reader, info.dict.get('Title') as PdfString, info.d);
    for (let i = 0; i < (2 * title.length) / (64 * 1024) - 1; i += 1) steps.next();
    string.abort();
    expect(() => run(steps)).toThrow(expect.objectContaining({ code: 'ABORTED' }));
  });

  it('an RC4 file that needs a password is refused without one, as before', async () => {
    const bytes = doc({ objects: [{ num: 5, body: '<< /Title {{A letter}} >>' }], trailer: '/Info 5 0 R', encrypt: { user: 'user', owner: 'owner', method: 'rc4-128' } });
    await expectCode(open(bytes), 'ENCRYPTED');
    const pdf = await open(bytes, { password: 'user' });
    expect(pdf.readMetadata().info.Title).toBe('A letter');
  });
});
