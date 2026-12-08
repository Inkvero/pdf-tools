// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The scan for object headers looks at every `obj` that stands as a keyword, wherever it is in the file. Those
// keywords are counted on their own against maxObjects (like the cross-reference entries), so that the scan's
// work and memory are bounded by that limit and not only by the size of the file. Counted is exactly what
// the scan calls a keyword: `obj` followed by the end of data, a delimiter, whitespace or a digit, and preceded
// by the start of data, whitespace, a number character or a delimiter.

import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect, open, type OpenOptions } from '../src/index.ts';
import { buildPdf, doc, latin1, text, type PdfObject } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { expectCode } from './support/tools.ts';

/** The lowered limit most tests use, so that the files stay small. */
const LIMIT = 1_000;
const lowered = (maxObjects = LIMIT): OpenOptions => ({ limits: { maxObjects } });
/** A limit no test file reaches: what the file gives when nothing counts. */
const unbounded: OpenOptions = { limits: { maxObjects: 100_000_000 } };

/**
 * The one-page document (objects 1 to 3) and a stream, object 4, holding `data`: four real headers, each a
 * counted keyword, plus whatever `data` holds.
 */
const withData = (data: string, extra: Partial<PdfObject> = {}): Uint8Array =>
  doc({ objects: [{ num: 4, dict: '', stream: data, ...extra }] });

/** The real headers of `withData`. */
const HEADERS = 4;

/** Opens `bytes` under `options` and expects what the same file gives with a limit it does not reach. */
async function opensAsBefore(bytes: Uint8Array, options: OpenOptions): Promise<void> {
  const report = await inspect(bytes, options);
  expect(report).toEqual(await inspect(bytes, unbounded));
}

/** Expects `bytes` to be refused under `options` with LIMIT_EXCEEDED maxObjects, the limit as its value. */
async function refused(bytes: Uint8Array, options: OpenOptions): Promise<void> {
  const error = await expectCode(inspect(bytes, options), 'LIMIT_EXCEEDED');
  expect(error.details.limit).toBe('maxObjects');
  expect(error.details.value).toBe(options.limits!.maxObjects);
}

describe('obj keywords count against maxObjects', () => {
  it('a file with exactly maxObjects keywords opens as before; one more is refused', async () => {
    const at = withData(' obj'.repeat(LIMIT - HEADERS));
    expect(text(at).match(/obj/g)!.length - text(at).match(/endobj/g)!.length).toBe(LIMIT);
    await opensAsBefore(at, lowered());
    await refused(withData(' obj'.repeat(LIMIT - HEADERS + 1)), lowered());
  });

  it('at the default limit: exactly 250 000 keywords open as before, 250 001 are refused', async () => {
    const max = 250_000;
    await opensAsBefore(withData(' obj'.repeat(max - HEADERS)), {});
    await refused(withData(' obj'.repeat(max - HEADERS + 1)), { limits: { maxObjects: max } });
    const error = await expectCode(inspect(withData(' obj'.repeat(max - HEADERS + 1))), 'LIMIT_EXCEEDED');
    expect(error.details).toMatchObject({ limit: 'maxObjects', value: max });
  });

  // Each way a keyword may be written, with the number of loose keywords that makes exactly LIMIT in all.
  const loose = LIMIT - HEADERS;
  const WAYS: [string, (k: number) => Uint8Array][] = [
    ['after a space', (k) => withData(' obj'.repeat(k))],
    ['after a newline', (k) => withData('\nobj'.repeat(k))],
    ['after a CR', (k) => withData('\robj'.repeat(k))],
    ['after a tab', (k) => withData('\tobj'.repeat(k))],
    ['after (', (k) => withData('(obj'.repeat(k))],
    ['after <', (k) => withData('<obj'.repeat(k))],
    ['after [', (k) => withData('[obj'.repeat(k))],
    ['after /', (k) => withData('/obj'.repeat(k))],
    ['after %', (k) => withData('%obj'.repeat(k))],
    ['right after a digit (1obj)', (k) => withData('1obj'.repeat(k))],
    ['followed by a digit (obj1)', (k) => withData(' obj1'.repeat(k))],
    ['followed by a delimiter', (k) => withData(' obj/'.repeat(k))],
    ['at the very end of the stream data', (k) => withData(`${'\nobj'.repeat(k - 1)} obj`)],
    ['at the very end of the file', (k) => latin1(`${text(withData(' obj'.repeat(k - 1)))} obj`)],
    ['in comment lines (%obj)', (k) => buildPdf({ ...docSection(), junk: '%obj\n'.repeat(k) })],
    ['in a literal string in a dictionary', (k) => doc({ objects: [{ num: 4, body: `<< /S (${' obj'.repeat(k)}) >>` }] })],
    ['as real headers written in stream data', (k) => withData('7 0 obj null endobj\n'.repeat(k))],
  ];

  for (const [name, make] of WAYS) {
    it(`${name}: counted (exactly the limit opens as before, one more is refused)`, async () => {
      await opensAsBefore(make(loose), lowered());
      await refused(make(loose + 1), lowered());
    });
  }

  it('endobj, xobj, objx, Xobj and the like are not counted', async () => {
    for (const word of [' endobj', ' xobj', ' objx', ' Xobj', 'aobj ', 'obja ', '_obj ', 'obj_ ', 'objects ']) {
      await opensAsBefore(withData(word.repeat(5 * LIMIT)), lowered());
    }
  });

  /** A file of `n` objects written directly, with a cross-reference table: 1 to 3 the document, then `null`s. */
  const direct = (n: number): Uint8Array =>
    doc({ objects: Array.from({ length: n - 3 }, (_, i) => ({ num: 4 + i, body: 'null' })) });

  it('headers written in stream data are refused as keywords, with the message about keywords', async () => {
    const error = await expectCode(inspect(withData('7 0 obj null endobj\n'.repeat(loose + 1)), lowered()), 'LIMIT_EXCEEDED');
    expect(error.details.limit).toBe('maxObjects');
    expect(error.message).toContain('obj keywords');
  });

  it('a well-formed file at the limit opens as before; one object more is refused', async () => {
    // 299 objects: 299 headers and definitions, and 300 cross-reference entries (object 0 is one), the count
    // that reaches the limit first. With 300 objects the entries pass it: refused before too, so only the
    // code and the limit are asserted.
    await opensAsBefore(direct(299), lowered(300));
    await refused(direct(300), lowered(300));
  });

  it('the keywords are counted on their own, not added to the definitions or to the entries', async () => {
    // 510 real definitions (510 headers, 511 cross-reference entries with object 0), each under 1 000. Their
    // headers are keywords too, so the keyword count is 510 + the loose keywords in object 4's stream:
    // 490 loose keywords make 1 000 (opens), 491 make 1 001 (refused). Neither count of definitions nor of
    // entries is near the limit, so the refusal can only come from the keywords.
    const real = LIMIT / 2 + 10;
    const make = (k: number): Uint8Array =>
      doc({ objects: [{ num: 4, dict: '', stream: ' obj'.repeat(k) }, ...Array.from({ length: real - 4 }, (_, i) => ({ num: 5 + i, body: 'null' }))] });
    await opensAsBefore(make(LIMIT - real), lowered());
    await refused(make(LIMIT - real + 1), lowered());
  });

  it('objects in an object stream have no headers of their own: a limit equal to the definitions opens as before', async () => {
    const members = Array.from({ length: 200 }, (_, i) => ({ num: 10 + i, body: '<< /A 1 >>' }));
    const bytes = doc({ compressCore: true, objectStreams: [{ num: 60, members }] });
    // Three headers (the two object streams and the cross-reference stream), 3 + 200 + 3 definitions, and 211
    // cross-reference entries (objects 0 to 210): the limit is the larger count, which the keywords are far below.
    expect(text(bytes).match(/\d obj/g)!.length).toBe(3);
    await opensAsBefore(bytes, lowered(211));
  });
});

describe('a file over the limit is refused for that, whatever else is wrong with it', () => {
  /** Loose keywords as a comment line after the end of the file: the rest of the file is not touched. */
  const withKeywords = (bytes: Uint8Array, count: number): Uint8Array => latin1(`${text(bytes)}%${' obj'.repeat(count)}\n`);
  const few = 10;
  const many = LIMIT + 1;
  const secret = (): Uint8Array => doc({ encrypt: { user: 'user', owner: 'owner' } });
  // A header and a trailer that names no catalog.
  const damaged = (): Uint8Array => latin1('%PDF-1.7\n1 0 obj\nnull\nendobj\ntrailer\n<< /Size 2 /Root 9 0 R >>\nstartxref\n0\n%%EOF\n');

  const pairs: [string, () => Uint8Array, OpenOptions, 'ENCRYPTED' | 'WRONG_PASSWORD' | 'DAMAGED'][] = [
    ['an encrypted file without a password', secret, lowered(), 'ENCRYPTED'],
    ['an encrypted file with a wrong password', secret, { limits: { maxObjects: LIMIT }, password: 'wrong' }, 'WRONG_PASSWORD'],
    ['a damaged file', damaged, lowered(), 'DAMAGED'],
  ];
  for (const [name, make, options, code] of pairs) {
    it(`${name}: ${code} with few keywords, LIMIT_EXCEEDED with more than the limit`, async () => {
      await expectCode(inspect(withKeywords(make(), few), options), code);
      const error = await expectCode(inspect(withKeywords(make(), many), options), 'LIMIT_EXCEEDED');
      expect(error.details.limit).toBe('maxObjects');
    });
  }
});

/** The document's section for buildPdf (for files that need a section option `doc` does not pass on). */
function docSection(): { objects: PdfObject[] } {
  return {
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' },
      { num: 4, body: 'null' },
    ],
  };
}

/** 19.9 MB of ` obj` in one stream: far more keywords than the default limit, within every other limit. */
const fullOfKeywords = (): Uint8Array => withData(' obj'.repeat(Math.floor((19_900_000 - 400) / 4)));

describe('a file full of obj keywords, default limits', () => {
  it('is refused under maxObjects, quickly', async () => {
    const bytes = fullOfKeywords();
    expect(bytes.length).toBeLessThanOrEqual(20_000_000);
    const before = sample();
    const start = performance.now();
    const error = await expectCode(open(bytes), 'LIMIT_EXCEEDED');
    const ms = performance.now() - start;
    const factor = slowdown([...before, ...sample()]);
    expect(error.details.limit).toBe('maxObjects');
    // The scan stops after the first 250 001 keywords (1 MB of the file); before, the whole file was scanned
    // and the file opened after about 1 s.
    expect(ms).toBeLessThan(allowance(400, factor, 1_200));
  });

  const strips = Boolean((process.features as { typescript?: unknown }).typescript);
  it.skipIf(!strips)('open() adds less than 100 MB to the resident memory of a fresh process', async () => {
    const root = join(import.meta.dirname, '..');
    const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, 'child-'));
    try {
      const file = join(dir, 'open-child.mjs');
      const input = join(dir, 'full.pdf');
      writeFileSync(input, fullOfKeywords());
      // The child reads the file and reports how far its peak resident memory rose during open() (maxRSS is in
      // kB): what the process holds before the call, the runtime and the input, differs between platforms.
      writeFileSync(
        file,
        `import { readFileSync } from 'node:fs';
import { open } from ${JSON.stringify(join(root, 'src', 'index.ts'))};
const read = readFileSync(${JSON.stringify(input)});
const bytes = new Uint8Array(read.buffer, read.byteOffset, read.length);
const before = process.resourceUsage().maxRSS;
let code = 'none';
try { await open(bytes); } catch (error) { code = error.code; }
process.send({ code, grew: (process.resourceUsage().maxRSS - before) * 1024 });
process.disconnect();
`,
      );
      const r = await new Promise<{ code: string; grew: number } | { crashed: string }>((resolve) => {
        const child = fork(file, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        let answered = false;
        const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
        child.once('message', (m) => {
          answered = true;
          clearTimeout(timer);
          resolve(m as { code: string; grew: number });
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          if (!answered) resolve({ crashed: signal ?? `exit ${code}` });
        });
      });
      expect(r).toMatchObject({ code: 'LIMIT_EXCEEDED' });
      // Before this limit the same call added more than 400 MB.
      expect((r as { grew: number }).grew).toBeLessThan(100e6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
