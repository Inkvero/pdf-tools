// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The crypt filters of an encryption dictionary (its /CF, ISO 32000-2, 7.6.6) are read in time linear in their
// number, before any password is checked. A key written more than once takes its last value, as before; every key's
// method is read, so an unknown method under any key but /Identity is refused, as before; and the method of a filter
// dictionary that many keys refer to is read once. The reading checks the time limit and an abort as it goes, and a
// file with 99,000 filters, within the default limits, is read with turns of the event loop and stops on time. It is
// read in steps, every 4,096 entries or keys or sooner on the clock, so that a file whose filters are reached through
// chains of references, each resolved in turn, gives the event loop turns too. The time bounds are those of the
// reference machine; a slower machine (see support/pace.ts) gets proportionally more, up to a ceiling.
//
// Each timed test writes one line past the test runner's capture, pass or fail: the largest ratio of a measured time
// to its bound, so that a run close to its bound shows in CI logs. A gap test takes the least of five whole passes,
// each the longest wait for a turn over three calls: a reading that holds the event loop too long does so on every
// pass, a pause of a busy machine seldom on all five. The bound is not changed.

import { writeSync } from 'node:fs';
import { openSecurity } from '../src/crypt.ts';
import { inspect, open, PdfToolsError, type OpenOptions } from '../src/index.ts';
import { PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { buildPdf, latin1, type PdfObject } from './support/build.ts';
import { encryptionFor } from './support/encrypt.ts';
import { allowance, sample, slowdown } from './support/pace.ts';
import { expectCode } from './support/tools.ts';

/** The crypt filter of the test encryptor (AES-256), as its encryption dictionary writes it. */
const AES256 = '<< /AuthEvent /DocOpen /CFM /AESV3 /Length 32 >>';
const TITLE = 'Order confirmation';
const XMP =
  '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta><?xpacket end="w"?>';

interface Encrypted {
  /** The entries of /CF, as written. */
  cf: string;
  /** The filter names of /StrF and /StmF; /StdCF when not given. */
  strings?: string;
  streams?: string;
  /** The crypt filter the XMP stream names with a /Crypt filter of its own; none when not given. */
  xmpFilter?: string;
  /** Further objects, from number 10 on. */
  objects?: PdfObject[];
}

/**
 * A one-page document encrypted with AES-256 (revision 6) under the user password `user`, its encryption dictionary
 * (object 40) holding the crypt filters `o.cf`. Its title and its XMP stream are encrypted.
 */
function encrypted(o: Encrypted): Uint8Array {
  const crypt = encryptionFor('user', 'owner', 40);
  const written = `/CF << /StdCF ${AES256} >> /StmF /StdCF /StrF /StdCF`;
  if (!crypt.dictionary.includes(written)) throw new Error('the test encryptor writes another encryption dictionary');
  const dictionary = crypt.dictionary.replace(written, `/CF << ${o.cf} >> /StmF /${o.streams ?? 'StdCF'} /StrF /${o.strings ?? 'StdCF'}`);
  const xmpDict = `/Type /Metadata /Subtype /XML${o.xmpFilter ? ` /Filter /Crypt /DecodeParms << /Name /${o.xmpFilter} >>` : ''}`;
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Metadata 5 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' },
      { num: 4, body: crypt.strings(4, 0, `<< /Title {{${TITLE}}} >>`) },
      { num: 5, dict: xmpDict, stream: crypt.stream(5, 0, latin1(XMP)) },
      ...(o.objects ?? []),
      { num: 40, body: dictionary },
    ],
    trailer: `/Info 4 0 R /Encrypt 40 0 R /ID [<${crypt.idHex}> <${crypt.idHex}>]`,
  });
}

/** `n` keys /K0, /K1, …, each with `value(i)`. */
const keys = (n: number, value: (i: number) => string): string => Array.from({ length: n }, (_, i) => `/K${i} ${value(i)}`).join(' ');

/** The title and the XMP packet of `bytes`, opened with the user password. */
async function read(bytes: Uint8Array): Promise<{ title: string | undefined; xmp: string | null }> {
  const metadata = (await open(bytes, { password: 'user' })).readMetadata();
  return { title: metadata.info.Title, xmp: metadata.xmp };
}

describe('a key of /CF written more than once takes its last value, as before', () => {
  it('RC4 first, AES-256 last: the strings and streams are read with AES-256', async () => {
    expect(await read(encrypted({ cf: `/StdCF << /CFM /V2 /Length 16 >> /StdCF ${AES256}` }))).toEqual({ title: TITLE, xmp: XMP });
  });

  it('an unknown method first, AES-256 last: the file opens', async () => {
    expect(await read(encrypted({ cf: `/StdCF << /CFM /Unknown >> /StdCF ${AES256}` }))).toEqual({ title: TITLE, xmp: XMP });
  });

  it('AES-256 first, an unknown method last: UNSUPPORTED_SECURITY', async () => {
    const error = await expectCode(inspect(encrypted({ cf: `/StdCF ${AES256} /StdCF << /CFM /Unknown >>` }), { password: 'user' }), 'UNSUPPORTED_SECURITY');
    expect(error.details.reason).toBe('method');
  });

  it('a key a /Crypt filter names, written first with RC4 and again last with AES-256', async () => {
    const cf = `/Data << /CFM /V2 /Length 16 >> ${keys(5, () => '<< /CFM /V2 /Length 16 >>')} /StdCF ${AES256} /Data ${AES256}`;
    expect(await read(encrypted({ cf, xmpFilter: 'Data' }))).toEqual({ title: TITLE, xmp: XMP });
  });
});

describe('many keys in /CF', () => {
  const many = (value: (i: number) => string): string => keys(5_000, value);

  it('5,000 RC4 filters and the AES-256 one: the strings and streams are read with AES-256', async () => {
    expect(await read(encrypted({ cf: `${many(() => '<< /CFM /V2 /Length 16 >>')} /StdCF ${AES256}` }))).toEqual({ title: TITLE, xmp: XMP });
  });

  it('/StrF and a /Crypt filter name keys among them, each written again last with AES-256', async () => {
    const cf = `${many(() => '<< /CFM /V2 /Length 16 >>')} /K1234 ${AES256} /K4321 ${AES256}`;
    expect(await read(encrypted({ cf, strings: 'K1234', streams: 'K0', xmpFilter: 'K4321' }))).toEqual({ title: TITLE, xmp: XMP });
  });

  it('an unknown method under one of them, which nothing names: UNSUPPORTED_SECURITY, as every method is read', async () => {
    const error = await expectCode(inspect(encrypted({ cf: `${many((i) => (i === 2_500 ? '<< /CFM /Unknown >>' : `<< /CFM /AESV3 >>`))} /StdCF ${AES256}` }), { password: 'user' }), 'UNSUPPORTED_SECURITY');
    expect(error.details.reason).toBe('method');
  });

  it('an unknown method under /Identity: the file opens, as /Identity names no filter dictionary', async () => {
    expect(await read(encrypted({ cf: `${many(() => '<< /CFM /AESV3 >>')} /Identity << /CFM /Unknown >> /StdCF ${AES256}` }))).toEqual({ title: TITLE, xmp: XMP });
  });
});

describe('keys of /CF that refer to one dictionary', () => {
  it('5,000 keys refer to one RC4 dictionary and /StdCF to an AES-256 one: each key takes its own', async () => {
    const objects = [
      { num: 10, body: '<< /CFM /V2 /Length 16 >>' },
      { num: 11, body: AES256 },
    ];
    expect(await read(encrypted({ cf: `${keys(5_000, () => '10 0 R')} /StdCF 11 0 R /Data 10 0 R /Data 11 0 R`, xmpFilter: 'Data', objects }))).toEqual({ title: TITLE, xmp: XMP });
  });

  it('5,000 keys refer to one large AES-256 dictionary, whose /CFM is a reference written first', async () => {
    const objects = [
      { num: 10, body: `<< /CFM 12 0 R ${keys(20_000, () => '0')} /Length 32 >>` },
      { num: 12, body: '/AESV3' },
    ];
    expect(await read(encrypted({ cf: `${keys(5_000, () => '10 0 R')} /StdCF 10 0 R`, objects }))).toEqual({ title: TITLE, xmp: XMP });
  });

  it('5,000 keys refer to one dictionary of an unknown method: UNSUPPORTED_SECURITY', async () => {
    const objects = [{ num: 10, body: '<< /CFM /Unknown >>' }];
    const error = await expectCode(inspect(encrypted({ cf: `${keys(5_000, () => '10 0 R')} /StdCF ${AES256}`, objects }), { password: 'user' }), 'UNSUPPORTED_SECURITY');
    expect(error.details.reason).toBe('method');
  });
});

// ---- the work, read through openSecurity itself ---------------------------------------------------------------

/** An encryption dictionary (revision 4) with crypt filters `cf`, which no password opens. */
function encryptionDictionary(cf: PdfDict): PdfDict {
  const zeros = new PdfString(() => new Uint8Array(32), undefined, 32);
  return new PdfDict([
    ['Filter', new PdfName('Standard')],
    ['V', 4],
    ['R', 4],
    ['Length', 128],
    ['O', zeros],
    ['U', zeros],
    ['P', -4],
    ['CF', cf],
    ['StmF', new PdfName('StdCF')],
    ['StrF', new PdfName('StdCF')],
  ]);
}

/** A dictionary of `entries` that counts how often any of its entries is read. */
function counted(entries: [string, PdfValue][]): { dict: PdfDict; reads: () => number } {
  let reads = 0;
  const watched = new Proxy(entries, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return { dict: new PdfDict(watched), reads: () => reads };
}

const filter = (method: string): PdfDict => new PdfDict([['CFM', new PdfName(method)], ['Length', 16]]);
const none = (v: PdfValue | undefined): PdfValue => v ?? null;

/** The steps of `steps` run to the end, at once; its result. */
function run<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** As `run`, with `each` called at each step; the result and the number of steps. */
function stepped<T>(steps: Generator<void, T, void>, each: () => void = () => {}): { value: T; steps: number } {
  for (let n = 0; ; n += 1) {
    const step = steps.next();
    if (step.done) return { value: step.value, steps: n };
    each();
  }
}

describe('the reading of /CF, step by step', () => {
  it('each entry of /CF is read a bounded number of times, however many there are', () => {
    const n = 4_000;
    const entries: [string, PdfValue][] = Array.from({ length: n }, (_, i): [string, PdfValue] => [`K${i}`, filter('V2')]);
    entries.push(['StdCF', filter('AESV2')]);
    const cf = counted(entries);
    expect(run(openSecurity(encryptionDictionary(cf.dict), new Uint8Array(16), '', none, () => {}))).toBeNull();
    expect(cf.reads()).toBeLessThanOrEqual(2 * (n + 1));
  });

  it('a dictionary that every key refers to is read once', () => {
    const m = 4_000;
    const big: [string, PdfValue][] = [['CFM', new PdfName('V2')]];
    for (let i = 0; i < m; i += 1) big.push([`X${i}`, i]);
    const target = counted(big);
    const resolve = (v: PdfValue | undefined): PdfValue => (v instanceof PdfRef ? (v.num === 10 ? target.dict : null) : (v ?? null));
    const entries: [string, PdfValue][] = Array.from({ length: 4_000 }, (_, i): [string, PdfValue] => [`K${i}`, new PdfRef(10, 0)]);
    entries.push(['StdCF', new PdfRef(10, 0)]);
    expect(run(openSecurity(encryptionDictionary(new PdfDict(entries)), new Uint8Array(16), '', resolve, () => {}))).toBeNull();
    expect(target.reads()).toBeLessThanOrEqual(2 * (m + 1));
  });

  it('the time limit and an abort are checked at least once every 4,096 entries', () => {
    const n = 99_000;
    const entries: [string, PdfValue][] = Array.from({ length: n }, (_, i): [string, PdfValue] => [`K${i}`, i]);
    entries.push(['StdCF', filter('V2')]);
    const enc = encryptionDictionary(new PdfDict(entries));
    let checks = 0;
    expect(run(openSecurity(enc, new Uint8Array(16), '', none, () => (checks += 1)))).toBeNull();
    expect(checks).toBeGreaterThanOrEqual(Math.floor(n / 4096));
    const stop = new PdfToolsError('TIMEOUT', 'the call took longer than 1 ms (limit timeoutMs)', { limit: 'timeoutMs', value: 1 });
    expect(() =>
      run(
        openSecurity(enc, new Uint8Array(16), '', none, () => {
          throw stop;
        }),
      ),
    ).toThrow(stop);
  });

  it('a step, after a checkpoint, at least every 4,096 entries or keys, as each key is resolved', () => {
    const n = 99_000;
    const entries: [string, PdfValue][] = Array.from({ length: n }, (_, i): [string, PdfValue] => [`K${i}`, new PdfRef(10 + i, 0)]);
    entries.push(['StdCF', filter('V2')]);
    const cf = counted(entries);
    let resolved = 0;
    const resolve = (v: PdfValue | undefined): PdfValue => {
      resolved += 1;
      return v instanceof PdfRef ? null : (v ?? null);
    };
    // The work done: the entries of /CF read and the values resolved.
    const work = (): number => cf.reads() + resolved;
    let checked = false;
    let since = work();
    let most = 0;
    const { value, steps } = stepped(
      openSecurity(encryptionDictionary(cf.dict), new Uint8Array(16), '', resolve, () => (checked = true)),
      () => {
        expect(checked, 'a checkpoint before the step').toBe(true);
        checked = false;
        most = Math.max(most, work() - since);
        since = work();
      },
    );
    expect(value).toBeNull();
    most = Math.max(most, work() - since);
    // Each entry is read once, then each key's value is resolved once: two passes of n + 1.
    expect(steps).toBeGreaterThanOrEqual(Math.floor((2 * (n + 1)) / 4096));
    // (The few values of the encryption dictionary resolved before and after count too.)
    expect(most).toBeLessThanOrEqual(4096 + 16);
  });

  it('a step sooner when the keys take long to resolve', () => {
    const n = 4_000;
    const entries: [string, PdfValue][] = Array.from({ length: n }, (_, i): [string, PdfValue] => [`K${i}`, new PdfRef(10 + i, 0)]);
    entries.push(['StdCF', filter('V2')]);
    // Each reference takes at least 40 µs to resolve, so 64 keys take more than 2 ms.
    const resolve = (v: PdfValue | undefined): PdfValue => {
      if (!(v instanceof PdfRef)) return v ?? null;
      const until = performance.now() + 0.04;
      while (performance.now() < until);
      return null;
    };
    const { value, steps } = stepped(openSecurity(encryptionDictionary(new PdfDict(entries)), new Uint8Array(16), '', resolve, () => {}));
    expect(value).toBeNull();
    // 2 (n + 1) entries and keys in all: by their count alone, there would be one step.
    expect(steps).toBeGreaterThanOrEqual(Math.floor(n / 64 / 2));
  });
});

// ---- timed ----------------------------------------------------------------------------------------------------

/** Settles `inspect(bytes, options)` and returns when it started and ended, and how. */
async function settle(bytes: Uint8Array, options?: OpenOptions): Promise<{ start: number; end: number; error?: PdfToolsError }> {
  const start = performance.now();
  try {
    await inspect(bytes, options);
    return { start, end: performance.now() };
  } catch (error) {
    if (!(error instanceof PdfToolsError)) throw error;
    return { start, end: performance.now(), error };
  }
}

/** How long `inspect(bytes)` takes here without a password (the median of three); it ends with ENCRYPTED. */
async function whole(bytes: Uint8Array): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const { start, end, error } = await settle(bytes);
    expect(error?.code).toBe('ENCRYPTED');
    runs.push(end - start);
  }
  return runs.sort((a, b) => a - b)[1];
}

/** The longest time the event loop waited for a turn while `bytes` was inspected without a password, with the right one and with a wrong one. */
async function longestGap(bytes: Uint8Array): Promise<number> {
  const gaps: number[] = [];
  for (const options of [undefined, { password: 'user' }, { password: 'wrong' }]) {
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
    }, 1);
    try {
      await settle(bytes, options);
    } finally {
      clearInterval(timer);
    }
    gaps.push(performance.now() - last);
  }
  return Math.max(...gaps);
}

/** Whole passes of longestGap a gap test takes, keeping the least: one pause of the machine's own, not of the reading, is not counted against it. */
const GAP_PASSES = 5;

/** The least, over GAP_PASSES whole passes, of the longest time the event loop waited for a turn (see longestGap). */
async function leastGap(bytes: Uint8Array): Promise<number> {
  const passes: number[] = [];
  for (let i = 0; i < GAP_PASSES; i += 1) passes.push(await longestGap(bytes));
  return Math.min(...passes);
}

const report = (name: string, ratios: number[], factor: number): void => {
  writeSync(1, `crypt-filters-timed test="${name}" points=${ratios.length} max-ratio=${Math.max(...ratios).toFixed(3)} factor=${factor.toFixed(2)}\n`);
};

describe('a file with 99,000 crypt filters, within the default limits', () => {
  const bytes = encrypted({ cf: `${keys(99_000, (i) => String(i))} /StdCF ${AES256}` });

  /** Points at which the call is stopped, as fractions of the whole call. */
  const POINTS = Array.from({ length: 13 }, (_, i) => 0.1 + 0.05 * i);

  it('the file opens with its password', async () => {
    expect((await open(bytes, { password: 'user' })).readMetadata().info.Title).toBe(TITLE);
  });

  it('timeoutMs at 13 points across the call: it ends within 50 ms of the limit on the reference machine', async () => {
    const before = sample();
    const ms = await whole(bytes);
    const outcomes: { limit: number; took: number; code?: string }[] = [];
    for (const point of POINTS) {
      const limit = Math.max(1, Math.round(point * ms));
      const { start, end, error } = await settle(bytes, { limits: { timeoutMs: limit } });
      outcomes.push({ limit, took: end - start, code: error?.code });
    }
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(50, factor, 150);
    report('timeout', outcomes.map((o) => (o.took - o.limit) / bound), factor);
    for (const o of outcomes) {
      // A limit that passes in the last steps of the call may leave it to end as it would have.
      expect(['TIMEOUT', 'ENCRYPTED'], `timeoutMs ${o.limit}`).toContain(o.code);
      expect(o.took, `timeoutMs ${o.limit}`).toBeLessThan(o.limit + bound);
    }
    expect(outcomes.filter((o) => o.code === 'TIMEOUT').length).toBeGreaterThanOrEqual(POINTS.length / 2);
  });

  it('an abort at 13 points across the call: the call settles within 50 ms of it on the reference machine', async () => {
    const before = sample();
    const ms = await whole(bytes);
    const outcomes: { at: number; late: number; code?: string }[] = [];
    for (const point of POINTS) {
      const at = Math.max(1, Math.round(point * ms));
      const controller = new AbortController();
      let abortedAt = 0;
      const timer = setTimeout(() => {
        abortedAt = performance.now();
        controller.abort();
      }, at);
      const { start, end, error } = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      // From when the abort was due: this bounds both how late the timer ran and how long the call took to notice
      // the abort. A call that ended first is not counted.
      if (abortedAt > 0) outcomes.push({ at, late: end - (start + at), code: error?.code });
    }
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(50, factor, 150);
    report('abort', outcomes.map((o) => o.late / bound), factor);
    expect(outcomes.length).toBeGreaterThanOrEqual(POINTS.length / 2);
    for (const o of outcomes) {
      expect(o.code, `abort at ${o.at} ms`).toBe('ABORTED');
      expect(o.late, `abort at ${o.at} ms`).toBeLessThan(bound);
    }
  });

  it('the event loop gets a turn at least every 50 ms on the reference machine, with and without the password', async () => {
    const before = sample();
    const gap = await leastGap(bytes);
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(50, factor, 150);
    report('gap', [gap / bound], factor);
    expect(gap).toBeLessThan(bound);
  });
});

describe('a file with 99,980 crypt filters reached through chains of references, within the default limits', () => {
  // Key i refers to object 100 + i, each of those objects to the next, and the last is a filter dictionary: each key
  // is resolved through up to 64 references (the default maxDepth), and most keys reach no dictionary.
  const n = 99_980;
  const objects: PdfObject[] = Array.from({ length: n }, (_, i) => ({ num: 100 + i, body: `${101 + i} 0 R` }));
  objects.push({ num: 100 + n, body: '<< /CFM /V2 /Length 16 >>' });
  const bytes = encrypted({ cf: `${keys(n, (i) => `${100 + i} 0 R`)} /StdCF ${AES256}`, objects });

  /**
   * Points at which the call is aborted, as fractions of the whole call: up to near its end, as the filters are read
   * late in it.
   */
  const POINTS = Array.from({ length: 13 }, (_, i) => 0.1 + 0.07 * i);

  it('the file opens with its password', async () => {
    expect(await read(bytes)).toEqual({ title: TITLE, xmp: XMP });
  });

  it('an abort at 13 points across the call: the call settles within 50 ms of it on the reference machine', async () => {
    const before = sample();
    const ms = await whole(bytes);
    const outcomes: { at: number; late: number; code?: string; seen: boolean }[] = [];
    for (const point of POINTS) {
      const at = Math.max(1, Math.round(point * ms));
      const controller = new AbortController();
      let abortedAt = 0;
      const timer = setTimeout(() => {
        abortedAt = performance.now();
        controller.abort();
      }, at);
      const { start, end, error } = await settle(bytes, { signal: controller.signal });
      clearTimeout(timer);
      // Counted when the call still ran when the abort was due, whether or not the timer could run before the call
      // ended: a call that holds the event loop until its end is late all the same.
      if (end > start + at) outcomes.push({ at, late: end - (start + at), code: error?.code, seen: abortedAt > 0 });
    }
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(50, factor, 150);
    report('chains-abort', outcomes.map((o) => o.late / bound), factor);
    expect(outcomes.length).toBeGreaterThanOrEqual(POINTS.length / 2);
    for (const o of outcomes) {
      if (o.seen) expect(o.code, `abort at ${o.at} ms`).toBe('ABORTED');
      expect(o.late, `abort at ${o.at} ms`).toBeLessThan(bound);
    }
  });

  it('the event loop gets a turn at least every 50 ms on the reference machine, with and without the password', async () => {
    const before = sample();
    const gap = await leastGap(bytes);
    const factor = slowdown([...before, ...sample()]);
    const bound = allowance(50, factor, 150);
    report('chains-gap', [gap / bound], factor);
    expect(gap).toBeLessThan(bound);
  });
});
