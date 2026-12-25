// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The scan looks for the keywords that start a cross-reference section or a trailer (`xref`, `trailer`,
// `startxref`) and for the ends of stream data wherever they are in the file, also in comments, strings and
// stream data. A section keyword is kept when it is preceded by the start of data, whitespace or a delimiter,
// and followed by the end of data, whitespace or a delimiter; an end of stream data is every `endstream`, and
// `endsteam` or `endstrea` followed by SP, HT, CR or LF (as pdf.js finds them).
//
// The searches handle each occurrence as they find it, one window of the file at a time: the first tests
// compare them with a plain reading of that rule, across the windows' borders; the others pin what the
// reader makes of files where the kept keywords and ends matter.

import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WINDOW } from '../src/bytes.ts';
import { inspect, open, type Metadata, type OpenOptions } from '../src/index.ts';
import { ENDS_PER_STEP, streamEnds } from '../src/lexer.ts';
import { keywordOffsets } from '../src/reader.ts';
import { doc, latin1, lastStartxref, rawPdf, text, type PdfObject } from './support/build.ts';
import { allowance, sample as sampleTime, slowdown } from './support/pace.ts';
import { expectCode } from './support/tools.ts';

/** mulberry32: a small seeded generator. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WHITE = [0x00, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20];
const DELIMITERS = [...'()<>[]{}/%'].map((c) => c.charCodeAt(0));
const startsWord = (b: Uint8Array, at: number): boolean => at === 0 || WHITE.includes(b[at - 1]) || DELIMITERS.includes(b[at - 1]);
const endsWord = (c: number | undefined): boolean => c === undefined || WHITE.includes(c) || DELIMITERS.includes(c);
const isAt = (b: Uint8Array, at: number, word: string): boolean => {
  if (at + word.length > b.length) return false;
  for (let k = 0; k < word.length; k += 1) if (b[at + k] !== word.charCodeAt(k)) return false;
  return true;
};

/** The section keywords `word` of `b` by the rule, byte by byte. */
function keywordsByRule(b: Uint8Array, word: string): number[] {
  const out: number[] = [];
  for (let at = 0; at < b.length; at += 1) if (isAt(b, at, word) && startsWord(b, at) && endsWord(b[at + word.length])) out.push(at);
  return out;
}

/** The ends of stream data of `b` by the rule, byte by byte. */
function endsByRule(b: Uint8Array): number[] {
  const out: number[] = [];
  const space = (c: number | undefined): boolean => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a;
  for (let at = 0; at < b.length; at += 1) {
    if (isAt(b, at, 'endstream') || ((isAt(b, at, 'endsteam') || isAt(b, at, 'endstrea')) && space(b[at + 8]))) out.push(at);
  }
  return out;
}

/**
 * How often the search for ends gives way on `b`: after each window, and after every ENDS_PER_STEP occurrences
 * of `endstream`, `endsteam` or `endstrea` it looks at (overlapping ones counted each).
 */
function endSteps(b: Uint8Array): number {
  let n = 0;
  for (let at = 0; at < b.length; at += 1) for (const word of ['endstream', 'endsteam', 'endstrea']) if (isAt(b, at, word)) n += 1;
  return Math.ceil(b.length / WINDOW) + Math.floor(n / ENDS_PER_STEP);
}

/** Runs a search to its end; returns how often it gave way. */
function drain(steps: Generator<void, void, void>): number {
  let yields = 0;
  while (!steps.next().done) yields += 1;
  return yields;
}

/**
 * Two windows and a bit of filler, with `pieces` written at random places and right across each window
 * border (a piece starting at every offset from a few bytes before a border to a few bytes after it).
 */
function sample(seed: number, pieces: string[]): Uint8Array {
  const random = rng(seed);
  const b = new Uint8Array(2 * WINDOW + 4096);
  const filler = [0x20, 0x0a, 0x61, 0x2f, 0x28, 0x00, 0x0c, 0x6d, 0x31];
  for (let i = 0; i < b.length; i += 1) b[i] = filler[Math.floor(random() * filler.length)];
  const put = (at: number, piece: string): void => {
    for (let k = 0; k < piece.length && at + k < b.length; k += 1) b[at + k] = piece.charCodeAt(k);
  };
  for (const border of [WINDOW, 2 * WINDOW]) {
    pieces.forEach((piece, n) => put(border - piece.length + 1 + (n % piece.length), piece));
  }
  for (let n = 0; n < 4000; n += 1) put(Math.floor(random() * b.length), pieces[Math.floor(random() * pieces.length)]);
  // The very start and the very end of the data.
  put(0, pieces[seed % pieces.length]);
  put(b.length - pieces[(seed + 1) % pieces.length].length, pieces[(seed + 1) % pieces.length]);
  return b;
}

describe('the searches find what the rule keeps, across window borders', () => {
  const SECTION_PIECES = [
    'xref', ' xref ', '/xref', '%xref\n', '(xref)', 'startxref', ' startxref\n', 'trailer', '<trailer>', '[trailer]',
    'xrefxref', 'axref', 'xref1', '\x0bxref\x0c', '{startxref}', 'trailerx', 'trailer\x00', 'startxrefstartxref',
  ];
  for (const word of ['xref', 'trailer', 'startxref']) {
    for (const seed of [1, 2, 3]) {
      it(`${word}, sample ${seed}`, () => {
        const b = sample(seed, SECTION_PIECES);
        const out: number[] = [];
        const yields = drain(keywordOffsets(b, word, out));
        expect(out).toEqual(keywordsByRule(b, word));
        // In file order, one yield per window.
        for (let i = 1; i < out.length; i += 1) expect(out[i]).toBeGreaterThan(out[i - 1]);
        expect(yields).toBe(Math.ceil(b.length / WINDOW));
      });
    }
    it(`${word} written across every position of a window border`, () => {
      for (let d = 1; d < word.length; d += 1) {
        const b = new Uint8Array(WINDOW + 64).fill(0x20);
        b.set(latin1(word), WINDOW - d);
        const out: number[] = [];
        drain(keywordOffsets(b, word, out));
        expect(out).toEqual([WINDOW - d]);
      }
    });
  }

  const END_PIECES = [
    'endstream', 'endstream\n', 'xendstreamy', 'endsteam ', 'endsteam\t', 'endsteam\r', 'endsteam\n', 'endstrea ', 'endstrea\t',
    'endstrea\r', 'endstrea\n', 'endsteam\x0c', 'endstrea\x00', 'endsteamx', 'endstreax', 'endstreaendstrea', 'endst', 'endstre ',
  ];
  for (const seed of [1, 2, 3, 4]) {
    it(`ends of stream data, sample ${seed}`, () => {
      const b = sample(seed, END_PIECES);
      const out: number[] = [];
      const yields = drain(streamEnds(b, out));
      expect(out).toEqual(endsByRule(b));
      for (let i = 1; i < out.length; i += 1) expect(out[i]).toBeGreaterThan(out[i - 1]);
      expect(yields).toBe(endSteps(b));
    });
  }
  it('an end of stream data written across every position of a window border, and the byte after it in the next window', () => {
    for (const piece of ['endstream', 'endsteam\n', 'endstrea ']) {
      for (let d = 1; d <= piece.length; d += 1) {
        const b = new Uint8Array(WINDOW + 64).fill(0x61);
        b.set(latin1(piece), WINDOW - d);
        const out: number[] = [];
        drain(streamEnds(b, out));
        expect(out).toEqual([WINDOW - d]);
      }
    }
    // `endsteam` and `endstrea` at the very end of the data, with no byte after them: not an end.
    for (const piece of ['endsteam', 'endstrea']) {
      const out: number[] = [];
      drain(streamEnds(latin1(`a ${piece}`), out));
      expect(out).toEqual([]);
    }
  });
  it('the three spellings of an end, mixed in one window, come out in file order', () => {
    const parts = ['endsteam\n', 'endstream', 'endstrea ', 'endstream', 'endsteam ', 'endstrea\r', 'xendstreamendstrea\t', 'endsteam\tendstream'];
    const b = latin1(`% ${parts.join('ab')} %`);
    const out: number[] = [];
    drain(streamEnds(b, out));
    expect(out).toEqual(endsByRule(b));
    expect(out.length).toBe(10);
  });
  it('an end of each spelling written across a window border is found once', () => {
    for (const piece of ['endstream', 'endsteam\n', 'endstrea\t']) {
      for (let d = 1; d < piece.length; d += 1) {
        const b = new Uint8Array(2 * WINDOW + 64).fill(0x61);
        b.set(latin1(piece), WINDOW - d);
        b.set(latin1(piece), 2 * WINDOW - d);
        b.set(latin1('endstream'), WINDOW - d - 40);
        const out: number[] = [];
        drain(streamEnds(b, out));
        expect(out).toEqual([WINDOW - d - 40, WINDOW - d, 2 * WINDOW - d]);
      }
    }
  });
  it('`endstream` is one end, not also an `endstrea`', () => {
    for (const tail of ['', ' ', '\n', 'm', 'mm']) {
      const b = latin1(`a endstream${tail}`);
      const out: number[] = [];
      drain(streamEnds(b, out));
      expect(out).toEqual([2]);
    }
  });
  it('a count that stops the search stops it at the same end as the rule', () => {
    const b = sample(5, END_PIECES);
    const all = endsByRule(b);
    expect(all.length).toBeGreaterThan(1000);
    for (const limit of [0, 1, 2, 7, 500, all.length - 1]) {
      const out: number[] = [];
      let n = 0;
      const count = (): void => {
        if (n === limit) throw new Error('stop');
        n += 1;
      };
      expect(() => drain(streamEnds(b, out, count))).toThrow('stop');
      expect(out).toEqual(all.slice(0, limit));
    }
    const out: number[] = [];
    let n = 0;
    drain(streamEnds(b, out, () => (n += 1)));
    expect(n).toBe(all.length);
    expect(out).toEqual(all);
  });
  it('a window full of ends gives way more than once, never after more than ENDS_PER_STEP of them', () => {
    const b = latin1(`%${'endstream\n'.repeat(15_000)}${'endsteam '.repeat(10_000)}${'endstrea\r'.repeat(10_000)}%`);
    expect(b.length).toBeLessThan(WINDOW);
    const out: number[] = [];
    const growth: number[] = [];
    let before = 0;
    for (const steps = streamEnds(b, out); !steps.next().done; ) {
      growth.push(out.length - before);
      before = out.length;
    }
    expect(out).toEqual(endsByRule(b));
    expect(out.length).toBe(35_000);
    expect(growth.length).toBe(endSteps(b));
    expect(growth.length).toBeGreaterThan(5);
    for (const g of growth) expect(g).toBeLessThanOrEqual(ENDS_PER_STEP);
  });
  it('empty data: no keyword, no end, no window', () => {
    const out: number[] = [];
    expect(drain(streamEnds(new Uint8Array(0), out))).toBe(0);
    expect(drain(keywordOffsets(new Uint8Array(0), 'xref', out))).toBe(0);
    expect(out).toEqual([]);
  });
});

// ---- what the reader makes of the kept ends and keywords ----

/**
 * A document with one embedded file, object 6, whose stream holds `data` and gives its /Length as a reference
 * to an object that does not exist: the data ends at the first end of stream data after its start.
 */
function attachment(data: string): Uint8Array {
  return doc({
    catalog: '/Names << /EmbeddedFiles << /Names [(a.txt) 5 0 R] >> >>',
    objects: [
      { num: 4, body: 'null' },
      { num: 5, body: '<< /Type /Filespec /F (a.txt) /UF (a.txt) /EF << /F 6 0 R >> >>' },
      { num: 6, dict: '/Type /EmbeddedFile', stream: data, length: '99 0 R' },
    ],
  });
}

/** The size the reader gives the embedded file of `attachment(data)`. */
async function sizeOf(data: string): Promise<number | null> {
  const files = (await open(attachment(data))).readEmbeddedFiles();
  expect(files.files).toHaveLength(1);
  return files.files[0].size;
}

/** Where the data of the embedded file's stream starts in `attachment(...)`, whatever the data. */
const DATA_AT = text(attachment('@@')).indexOf('@@');

describe('ends of stream data: the extent of a stream whose /Length is wrong', () => {
  const SPACES: [string, string][] = [['SP', ' '], ['HT', '\t'], ['CR', '\r'], ['LF', '\n']];
  const OTHERS: [string, string][] = [['FF', '\x0c'], ['NUL', '\x00'], ['a letter', 'x'], ['a delimiter', '/']];
  for (const word of ['endsteam', 'endstrea']) {
    for (const [name, after] of SPACES) {
      it(`${word} before ${name} ends the data`, async () => {
        expect(await sizeOf(`HELLO\n${word}${after}WORLD`)).toBe(PIN.endsAt);
      });
    }
    for (const [name, after] of OTHERS) {
      it(`${word} before ${name} does not end the data`, async () => {
        expect(await sizeOf(`HELLO\n${word}${after}WORLD`)).toBe(PIN.endsAfter);
      });
    }
  }
  it('endstream ends the data, whatever is around it', async () => {
    expect(await sizeOf('HELLO\nendstreamWORLD')).toBe(PIN.endsAt);
    expect(await sizeOf('HELLOxendstream/WORLD')).toBe(PIN.endsAtTight);
  });
  it('an end written across the border of the first search window', async () => {
    for (const piece of ['endstream', 'endsteam\n', 'endstrea ']) {
      for (const d of [1, 4, 8]) {
        const pad = WINDOW - d - DATA_AT;
        expect(await sizeOf(`${'A'.repeat(pad)}${piece}WORLD`)).toBe(pad);
      }
    }
  });
});

/** The Info entries `readMetadata` gives. */
const infoOf = async (bytes: Uint8Array): Promise<Metadata['info']> => (await open(bytes)).readMetadata().info;

/** A stream object `num` holding `data`, with the right /Length. */
const streamOf = (num: number, data: string): PdfObject => ({ num, dict: '', stream: data });

describe('section keywords: the trailers read, and where the reading of junk stops', () => {
  it('many trailers in stream data, in a file without a cross-reference section: the last one in the file decides', async () => {
    // 3 000 trailers, the last of them across the border of the first search window.
    const head = 'trailer << /Root 1 0 R /Info 5 0 R >>\n'.repeat(3_000);
    const make = (pad: number): Uint8Array =>
      doc({
        xref: 'none',
        objects: [
          streamOf(4, `${head}${' '.repeat(Math.max(0, pad))}trailer << /Info 6 0 R >>\n`),
          { num: 5, body: '<< /Title (five) >>' },
          { num: 6, body: '<< /Title (six) >>' },
        ],
      });
    // (The pad also lengthens the /Length of the stream: placed in two steps.)
    let pad = WINDOW - 3 - text(make(0)).lastIndexOf('trailer');
    pad += WINDOW - 3 - text(make(pad)).lastIndexOf('trailer');
    const bytes = make(pad);
    expect(text(bytes).lastIndexOf('trailer')).toBe(WINDOW - 3);
    expect((await infoOf(bytes))).toEqual(PIN.manyTrailersInfo);
    expect((await inspect(bytes)).structure).toEqual(PIN.manyTrailersStructure);
  });

  it('a trailer the reading of the file reached is not read again as one found by the scan', async () => {
    // The real trailer names /Info 5; a trailer in stream data before it names /Info 6. With a chain, the
    // real one decides.
    const bytes = doc({ trailer: '/Info 5 0 R', objects: [streamOf(4, 'trailer << /Info 6 0 R >>'), { num: 5, body: '<< /Title (five) >>' }, { num: 6, body: '<< /Title (six) >>' }] });
    expect((await infoOf(bytes))).toEqual({ Title: 'five' });
    expect((await inspect(bytes)).structure).toEqual(PIN.realTrailerStructure);
  });

  // Junk between objects: the reading goes on at the next object header or keyword, whichever comes first.
  const ORDERS: string[][] = [
    ['xref', 'trailer', 'startxref'],
    ['startxref', 'trailer', 'xref'],
    ['trailer', 'startxref', 'xref'],
    ['trailer', 'xref', 'startxref'],
  ];
  const piece = (word: string, n: number): string =>
    word === 'xref' ? `xref\n9 1\n0000000000 00000 n \n` : word === 'trailer' ? `trailer << /Info ${7 + n} 0 R >>\n` : `startxref\n${n}\n`;
  ORDERS.forEach((order, k) => {
    it(`junk, then the keywords in the order ${order.join(', ')}`, async () => {
      const body =
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\nJUNK junk\n' +
        order.map((w, n) => `${piece(w, n)}more junk ${n}\n`).join('') +
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n' +
        '7 0 obj\n<< /Title (seven) >>\nendobj\n8 0 obj\n<< /Title (eight) >>\nendobj\n9 0 obj\n<< /Title (nine) >>\nendobj\n';
      const bytes = rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj' });
      const r = await inspect(bytes);
      expect({ pages: r.pages, structure: r.structure, info: (await infoOf(bytes)) }).toEqual(PIN.orders[k]);
    });
  });
});

/** `base` with `n` incremental updates, each redefining object 4 with a table of its own. */
function updated(base: Uint8Array, n: number): Uint8Array {
  const parts: string[] = [text(base)];
  let size = base.length;
  let prev = lastStartxref(base);
  for (let i = 0; i < n; i += 1) {
    const obj = size;
    const object = '4 0 obj\nnull\nendobj\n';
    const xref = obj + object.length;
    const update = `${object}xref\n4 1\n${String(obj).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
    parts.push(update);
    size += update.length;
    prev = xref;
  }
  return latin1(parts.join(''));
}
const plainDoc = (): Uint8Array => doc({ objects: [{ num: 4, body: 'null' }] });

describe('cross-reference sections against maxSections, as before', () => {
  it('9 999 updates (10 000 sections) open; 10 000 updates are refused under maxSections', async () => {
    const r = await inspect(updated(plainDoc(), 9_999));
    expect(r.structure.revisions).toBe(10_000);
    const error = await expectCode(inspect(updated(plainDoc(), 10_000)), 'LIMIT_EXCEEDED');
    expect(error.details).toMatchObject({ limit: 'maxSections', value: 10_000 });
  });
  it('with maxSections 50: 49 updates open, 50 are refused', async () => {
    const options: OpenOptions = { limits: { maxSections: 50 } };
    expect((await inspect(updated(plainDoc(), 49), options)).structure.revisions).toBe(50);
    const error = await expectCode(inspect(updated(plainDoc(), 50), options), 'LIMIT_EXCEEDED');
    expect(error.details).toMatchObject({ limit: 'maxSections', value: 50 });
  });
});

describe('input without a PDF header', () => {
  for (const word of [' xref', ' trailer', ' startxref', ' endstream', ' endsteam\n', ' endstrea ']) {
    it(`full of${word.trimEnd()} is NOT_PDF`, async () => {
      await expectCode(open(latin1(word.repeat(50_000))), 'NOT_PDF');
      await expectCode(open(latin1(word.repeat(50_000)), { limits: { maxSections: 10, maxObjects: 10 } }), 'NOT_PDF');
    });
  }
});

/**
 * What the reader gives for the files above (from the release before the searches were changed; `truncated` was
 * added later: the files without a cross-reference section end without `%%EOF`).
 */
const ONE_REVISION = { revisions: 1, xrefStreams: false, objectStreams: false, linearized: false, shadowedObjects: 0 };
const PIN = {
  /** `HELLO` and the end of line before the end. */
  endsAt: 6,
  /** All 20 bytes of the data and the end of line before the real `endstream`. */
  endsAfter: 21,
  /** `HELLOx`. */
  endsAtTight: 6,
  manyTrailersInfo: { Title: 'six' },
  manyTrailersStructure: { ...ONE_REVISION, hiddenObjects: 0, repaired: true, truncated: true },
  realTrailerStructure: { ...ONE_REVISION, hiddenObjects: 0, repaired: false, truncated: false },
  orders: Array.from({ length: 4 }, () => ({ pages: 1, structure: { ...ONE_REVISION, hiddenObjects: 1, repaired: true, truncated: false }, info: {} })),
};

// ---- the kept keywords and ends count against maxSections and maxObjects ----
//
// Each section keyword counts on its own against maxSections (three counters, not added to the sections), and
// the ends of stream data, the three spellings together, count against maxObjects (not added to the objects
// or to the `obj` keywords). The scan counts them before anything else is read after the `obj` keywords.

/** The lowered limits most tests use, so that the files stay small. */
const SECTIONS = 50;
const OBJECTS = 1_000;
const lowered: OpenOptions = { limits: { maxSections: SECTIONS, maxObjects: OBJECTS } };
/** Limits no test file reaches: what the file gives when nothing counts. */
const unbounded: OpenOptions = { limits: { maxSections: 100_000_000, maxObjects: 100_000_000 } };

/** What `inspect` gives, or the error's code, limit and message. */
async function outcome(bytes: Uint8Array, options: OpenOptions): Promise<unknown> {
  try {
    return await inspect(bytes, options);
  } catch (error) {
    const e = error as { code?: string; details?: unknown; message?: string };
    return { code: e.code, details: e.details, message: e.message };
  }
}

/** Opens `bytes` under `options` and expects what the same file gives with limits it does not reach. */
async function opensAsBefore(bytes: Uint8Array, options: OpenOptions = lowered): Promise<void> {
  expect(await outcome(bytes, options)).toEqual(await outcome(bytes, unbounded));
}

/** Expects LIMIT_EXCEEDED under `limit`, its value as given in `options`, with a message about `word`. */
async function refused(bytes: Uint8Array, options: OpenOptions, limit: 'maxSections' | 'maxObjects', word: string): Promise<void> {
  const error = await expectCode(inspect(bytes, options), 'LIMIT_EXCEEDED');
  expect(error.details.limit).toBe(limit);
  expect(error.details.value).toBe(options.limits?.[limit] ?? (limit === 'maxSections' ? 10_000 : 250_000));
  expect(error.message).toContain(`too many ${word} keywords`);
}

/**
 * The one-page document (objects 1 to 3, one table: one `xref`, one `trailer`, one `startxref`) and a stream,
 * object 4, holding `data` (one end of stream data), plus whatever `data` holds.
 */
const withData = (data: string, extra: Partial<PdfObject> = {}): Uint8Array => doc({ objects: [{ num: 4, dict: '', stream: data, ...extra }] });

/** What `withData` holds of each, without its data. */
const OWN = 1;

const WORDS = ['xref', 'trailer', 'startxref'] as const;

describe('section keywords count against maxSections, each on its own', () => {
  for (const word of WORDS) {
    it(`${word}: exactly maxSections open as before, one more is refused (maxSections 50)`, async () => {
      await opensAsBefore(withData(` ${word}`.repeat(SECTIONS - OWN)));
      await refused(withData(` ${word}`.repeat(SECTIONS - OWN + 1)), lowered, 'maxSections', word);
    });

    it(`${word}: at the default limit, 10 000 open as before, 10 001 are refused`, async () => {
      await opensAsBefore(withData(` ${word}`.repeat(10_000 - OWN)), {});
      await refused(withData(` ${word}`.repeat(10_000 - OWN + 1)), {}, 'maxSections', word);
    });

    // Each way the word may be written, with the number of loose words that makes exactly SECTIONS in all.
    const loose = SECTIONS - OWN;
    const ways: [string, (k: number) => Uint8Array][] = [
      ...[['NUL', '\x00'], ['HT', '\t'], ['LF', '\n'], ['VT', '\x0b'], ['FF', '\x0c'], ['CR', '\r'], ['SP', ' ']].map(
        ([name, c]): [string, (k: number) => Uint8Array] => [`after ${name}`, (k) => withData(`${c}${word}`.repeat(k))],
      ),
      ...[...'()<>[]{}/%'].map((c): [string, (k: number) => Uint8Array] => [`after ${c}`, (k) => withData(`${c}${word}`.repeat(k))]),
      ['followed by a delimiter', (k) => withData(` ${word}/`.repeat(k))],
      ['followed by NUL', (k) => withData(` ${word}\x00`.repeat(k))],
      ['at the start of the data', (k) => doc({ prefix: `${word}\n`, objects: [{ num: 4, dict: '', stream: ` ${word}`.repeat(k - 1) }] })],
      ['at the end of the data', (k) => latin1(`${text(withData(` ${word}`.repeat(k - 1)))} ${word}`)],
      ['in a comment line', (k) => latin1(`${text(withData(''))}%${` ${word}`.repeat(k)}\n`)],
      ['in a literal string', (k) => doc({ objects: [{ num: 4, body: `<< /S (${` ${word}`.repeat(k)}) >>` }] })],
      ['as a name', (k) => doc({ objects: [{ num: 4, body: `<< ${`/${word} 1 `.repeat(k)}>>` }] })],
    ];
    for (const [name, make] of ways) {
      it(`${word} ${name}: counted (exactly the limit opens as before, one more is refused)`, async () => {
        await opensAsBefore(make(loose));
        await refused(make(loose + 1), lowered, 'maxSections', word);
      });
    }

    it(`${word} inside a longer word, or next to a letter or a digit, is not counted`, async () => {
      for (const w of [`a${word}`, `${word}a`, `1${word}`, `${word}1`, `_${word}`, `${word}${word}`, `${word.toUpperCase()}`, `${word}.`]) {
        await opensAsBefore(withData(` ${w}`.repeat(5 * SECTIONS)));
      }
    });
  }

  it('the xref inside startxref is not counted as xref', async () => {
    // Exactly maxSections startxref: as xref keywords they would be one more than the limit.
    await opensAsBefore(withData(' startxref'.repeat(SECTIONS - OWN)));
  });

  it('the three counts are separate: maxSections of each in one file opens as before', async () => {
    await opensAsBefore(withData(' xref trailer startxref'.repeat(SECTIONS - OWN)));
  });

  it('the keywords are not added to the sections counted today', async () => {
    // 10 updates: 11 sections, 11 of each keyword. With 39 loose keywords of each, every count is 50.
    const make = (k: number): Uint8Array => updated(withData(' xref trailer startxref'.repeat(k)), 10);
    await opensAsBefore(make(SECTIONS - 11));
    await refused(make(SECTIONS - 10), lowered, 'maxSections', 'xref');
  });

  it('10 000 updates are refused under maxSections by the keyword count (only the message is new)', async () => {
    const error = await expectCode(inspect(updated(plainDoc(), 10_000)), 'LIMIT_EXCEEDED');
    expect(error.details).toMatchObject({ limit: 'maxSections', value: 10_000 });
    expect(error.message).toContain('too many xref keywords');
  });
});

describe('ends of stream data count against maxObjects, the three spellings together', () => {
  it('exactly maxObjects open as before, one more is refused (maxObjects 1 000)', async () => {
    await opensAsBefore(withData(' endstream'.repeat(OBJECTS - OWN)));
    await refused(withData(' endstream'.repeat(OBJECTS - OWN + 1)), lowered, 'maxObjects', 'endstream');
  });

  it('at the default limit, 250 000 open as before, 250 001 are refused', async () => {
    await opensAsBefore(withData(' endstream'.repeat(250_000 - OWN)), {});
    await refused(withData(' endstream'.repeat(250_000 - OWN + 1)), {}, 'maxObjects', 'endstream');
  });

  const loose = OBJECTS - OWN;
  const ways: [string, (k: number) => Uint8Array][] = [
    ['endstream after a space', (k) => withData(' endstream'.repeat(k))],
    ['endstream inside a longer word', (k) => withData('xendstreamy'.repeat(k))],
    ['endstream before a delimiter', (k) => withData('/endstream/'.repeat(k))],
    ['endstream at the start of the data', (k) => doc({ prefix: 'endstream\n', objects: [{ num: 4, dict: '', stream: ' endstream'.repeat(k - 1) }] })],
    ['endstream at the end of the data', (k) => latin1(`${text(withData(' endstream'.repeat(k - 1)))}endstream`)],
    ['endstream in a comment line', (k) => latin1(`${text(withData(''))}%${' endstream'.repeat(k)}\n`)],
    ...[['SP', ' '], ['HT', '\t'], ['CR', '\r'], ['LF', '\n']].flatMap(([name, c]): [string, (k: number) => Uint8Array][] => [
      [`endsteam before ${name}`, (k) => withData(`endsteam${c}`.repeat(k))],
      [`endstrea before ${name}`, (k) => withData(`endstrea${c}`.repeat(k))],
    ]),
    ['the three spellings mixed', (k) => withData(Array.from({ length: k }, (_, i) => ['endstream ', 'endsteam\n', 'endstrea\t'][i % 3]).join(''))],
  ];
  for (const [name, make] of ways) {
    it(`${name}: counted (exactly the limit opens as before, one more is refused)`, async () => {
      await opensAsBefore(make(loose));
      await refused(make(loose + 1), lowered, 'maxObjects', 'endstream');
    });
  }

  it('endstrea before m is one end (endstream), not two', async () => {
    await opensAsBefore(withData(' endstream'.repeat(loose)));
  });

  it('endsteam and endstrea before other bytes, or with nothing after them, are not counted', async () => {
    for (const w of ['endsteam\x0c', 'endstrea\x0c', 'endsteam\x00', 'endstrea\x00', 'endsteamx', 'endstreax', 'endsteam/', 'endstrea(', 'endstre ', 'endstreaendstrea']) {
      await opensAsBefore(withData(w.repeat(5 * OBJECTS)));
    }
    await opensAsBefore(latin1(`${text(withData(' endstream'.repeat(loose)))}endsteam`));
  });

  it('the ends are not added to the objects or to the obj keywords', async () => {
    // 600 stream objects: 600 ends, 603 definitions and obj keywords, 604 cross-reference entries, each under
    // 1 000; with 400 loose ends the count of ends is 1 000.
    const streams = 600;
    const make = (k: number): Uint8Array =>
      doc({ objects: [{ num: 4, dict: '', stream: ' endstream'.repeat(k) }, ...Array.from({ length: streams - 1 }, (_, i) => ({ num: 5 + i, dict: '', stream: 'x' }))] });
    await opensAsBefore(make(OBJECTS - streams));
    await refused(make(OBJECTS - streams + 1), lowered, 'maxObjects', 'endstream');
  });

  it('the ends and the section keywords are separate counts: every count at its limit opens as before', async () => {
    await opensAsBefore(withData(`${' obj'.repeat(OBJECTS - 4)}${' endstream'.repeat(OBJECTS - OWN)}${' xref trailer startxref'.repeat(SECTIONS - OWN)}`));
  });
});

describe('several counts over: the limit named follows the order of the scan', () => {
  const over = (word: string, limit: number): string => ` ${word}`.repeat(limit + 1);
  it('obj keywords first', async () => {
    await refused(withData(over('obj', OBJECTS) + over('endstream', OBJECTS) + over('xref', SECTIONS)), lowered, 'maxObjects', 'obj');
  });
  it('then the ends of stream data', async () => {
    await refused(withData(over('endstream', OBJECTS) + over('startxref', SECTIONS) + over('trailer', SECTIONS) + over('xref', SECTIONS)), lowered, 'maxObjects', 'endstream');
  });
  it('then xref, trailer and startxref, in that order', async () => {
    await refused(withData(over('startxref', SECTIONS) + over('trailer', SECTIONS) + over('xref', SECTIONS)), lowered, 'maxSections', 'xref');
    await refused(withData(over('startxref', SECTIONS) + over('trailer', SECTIONS)), lowered, 'maxSections', 'trailer');
  });
});

describe('a file over a count is refused for that, whatever else is wrong with it', () => {
  /** Loose words as a comment line after the end of the file: the rest of the file is not touched. */
  const withWords = (bytes: Uint8Array, word: string, count: number): Uint8Array => latin1(`${text(bytes)}%${` ${word}`.repeat(count)}\n`);
  const secret = (): Uint8Array => doc({ encrypt: { user: 'user', owner: 'owner' } });
  // A header and a trailer that names no catalog.
  const broken = (): Uint8Array => latin1('%PDF-1.7\n1 0 obj\nnull\nendobj\ntrailer\n<< /Size 2 /Root 9 0 R >>\nstartxref\n0\n%%EOF\n');
  const cases: [string, () => Uint8Array, OpenOptions, 'ENCRYPTED' | 'WRONG_PASSWORD' | 'DAMAGED'][] = [
    ['an encrypted file without a password', secret, lowered, 'ENCRYPTED'],
    ['an encrypted file with a wrong password', secret, { ...lowered, password: 'wrong' }, 'WRONG_PASSWORD'],
    ['a damaged file', broken, lowered, 'DAMAGED'],
  ];
  const counts: [string, number, 'maxSections' | 'maxObjects'][] = [
    ['xref', SECTIONS, 'maxSections'],
    ['trailer', SECTIONS, 'maxSections'],
    ['startxref', SECTIONS, 'maxSections'],
    ['endstream', OBJECTS, 'maxObjects'],
  ];
  for (const [name, make, options, code] of cases) {
    for (const [word, limit, which] of counts) {
      it(`${name}: ${code} with a few ${word}, LIMIT_EXCEEDED with more than the limit`, async () => {
        await expectCode(inspect(withWords(make(), word, 5), options), code);
        await refused(withWords(make(), word, limit + 1), options, which, word);
      });
    }
  }
});

/** A file of `word` and a space up to 19.9 MB, after the one-page document: within every limit but the count. */
const fullOf = (word: string): Uint8Array => {
  const head = text(doc());
  return latin1(head + `${word} `.repeat(Math.floor((19_900_000 - head.length) / (word.length + 1))));
};

describe('files full of one keyword, default limits', () => {
  it('a file full of trailer is refused quickly (each one was read as a trailer)', async () => {
    const bytes = fullOf('trailer');
    const before = sampleTime();
    const start = performance.now();
    const error = await expectCode(open(bytes), 'LIMIT_EXCEEDED');
    const ms = performance.now() - start;
    const factor = slowdown([...before, ...sampleTime()]);
    expect(error.details.limit).toBe('maxSections');
    expect(ms).toBeLessThan(allowance(400, factor, 1_200));
  });

  const strips = Boolean((process.features as { typescript?: unknown }).typescript);
  for (const word of ['xref', 'trailer', 'startxref', 'endstream', 'endstrea\n']) {
    it.skipIf(!strips)(`open() on a file full of ${word.trim()} adds less than 60 MB to the resident memory of a fresh process`, async () => {
      const r = await growthOf(fullOf(word));
      expect(r).toMatchObject({ code: 'LIMIT_EXCEEDED' });
      expect((r as { grew: number }).grew).toBeLessThan(60e6);
    });
  }
});

/** How far the peak resident memory of a fresh process rose during open() of `bytes`, and its error code. */
async function growthOf(bytes: Uint8Array): Promise<{ code: string; grew: number } | { crashed: string }> {
  const root = join(import.meta.dirname, '..');
  const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'child-'));
  try {
    const file = join(dir, 'open-child.mjs');
    const input = join(dir, 'full.pdf');
    writeFileSync(input, bytes);
    // maxRSS is in kB; what the process holds before the call (the runtime and the input) differs between platforms.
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
    return await new Promise((resolve) => {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
