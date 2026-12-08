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

import { WINDOW } from '../src/bytes.ts';
import { inspect, open, type Metadata, type OpenOptions } from '../src/index.ts';
import { streamEnds } from '../src/lexer.ts';
import { keywordOffsets } from '../src/reader.ts';
import { doc, latin1, lastStartxref, rawPdf, text, type PdfObject } from './support/build.ts';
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
      expect(yields).toBe(Math.ceil(b.length / WINDOW));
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

/** What the reader gives for the files above (from the release before the searches were changed). */
const ONE_REVISION = { revisions: 1, xrefStreams: false, objectStreams: false, linearized: false, shadowedObjects: 0 };
const PIN = {
  /** `HELLO` and the end of line before the end. */
  endsAt: 6,
  /** All 20 bytes of the data and the end of line before the real `endstream`. */
  endsAfter: 21,
  /** `HELLOx`. */
  endsAtTight: 6,
  manyTrailersInfo: { Title: 'six' },
  manyTrailersStructure: { ...ONE_REVISION, hiddenObjects: 0, repaired: true },
  realTrailerStructure: { ...ONE_REVISION, hiddenObjects: 0, repaired: false },
  orders: Array.from({ length: 4 }, () => ({ pages: 1, structure: { ...ONE_REVISION, hiddenObjects: 1, repaired: true }, info: {} })),
};

