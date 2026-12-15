// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files for the loops of the header scan, the integer-form check and the PDF/A claim reader: each is built here,
// from the bytes up, with one long run of line ends, comments, separator lines, repeated keys or colons in the
// place a loop runs over it. The runs are sized by the caller, so that a test can make the loop long (to time it)
// or small (to compare the turns it gives with the long one).

import { filtered } from './filtered.ts';

const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');

/** `unit` written `count` times (a `Buffer`, built by doubling, so that tens of millions of bytes cost milliseconds). */
export function repeat(unit: string, count: number): Buffer {
  const u = latin1(unit);
  const out = Buffer.alloc(u.length * count);
  if (out.length === 0) return out;
  u.copy(out, 0);
  for (let filled = u.length; filled < out.length; ) {
    const n = Math.min(filled, out.length - filled);
    out.copy(out, filled, 0, n);
    filled += n;
  }
  return out;
}

/** A piece of a file: bytes, or an object whose header starts where the piece starts (`num`; its offset goes into the table). */
export type Piece = Buffer | string | { num: number; data: Buffer | string };

const piece = (p: Piece): Buffer => (Buffer.isBuffer(p) ? p : typeof p === 'string' ? latin1(p) : Buffer.isBuffer(p.data) ? p.data : latin1(p.data));

const HEAD = '%PDF-1.7\n';
const CATALOG = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
const PAGES = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
const PAGE = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n';

/** The three objects of a one-page file, as pieces. */
export const base = (): Piece[] => [
  { num: 1, data: CATALOG },
  { num: 2, data: PAGES },
  { num: 3, data: PAGE },
];

/**
 * A file of the pieces in order after the header line, a classic cross-reference table that gives the offset of
 * every numbered piece, and a trailer (`trailerExtra` goes inside its dictionary).
 */
export function classic(pieces: Piece[], trailerExtra: Piece = ''): Uint8Array {
  const parts: Buffer[] = [latin1(HEAD)];
  let at = parts[0].length;
  const offsets = new Map<number, number>();
  for (const p of pieces) {
    if (typeof p === 'object' && !Buffer.isBuffer(p)) offsets.set(p.num, at);
    const b = piece(p);
    parts.push(b);
    at += b.length;
  }
  const size = Math.max(...offsets.keys()) + 1;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n += 1) table += offsets.has(n) ? `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
  parts.push(latin1(`${table}trailer\n<< /Size ${size} /Root 1 0 R `), piece(trailerExtra), latin1(` >>\nstartxref\n${at}\n%%EOF\n`));
  return new Uint8Array(Buffer.concat(parts));
}

/** An object `num` whose number is written as `first`, then `filler`, then `rest` (`0 obj ... endobj`). */
const split = (num: number, first: string, filler: Buffer, rest: string): Piece => ({
  num,
  data: Buffer.concat([latin1(first), filler, latin1(`${rest}\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`)]),
});

/** Objects 2 and 3 for a file whose first object was written by `split`. */
const rest = (): Piece[] => [{ num: 2, data: PAGES }, { num: 3, data: PAGE }];

/** Stream object 4 of `payload` bytes (its length written directly), then a small object 5 after it. */
const streamThenObject = (payload: Buffer): Piece[] => [
  { num: 4, data: Buffer.concat([latin1(`4 0 obj\n<< /Length ${payload.length} >>\nstream\n`), payload, latin1('\nendstream\nendobj\n')]) },
  { num: 5, data: '5 0 obj\n<< /A 1 >>\nendobj\n' },
];

/** The line-end shapes of the scan for an object's header (line ends in a stream, before the first object, and comment lines). */
export const LINE_ENDS = {
  /** A stream of line feeds, then another object: every one is a place the header scan has to pass. */
  lfInStream: (n: number): Uint8Array => classic([...base(), ...streamThenObject(repeat('\n', n))]),
  crInStream: (n: number): Uint8Array => classic([...base(), ...streamThenObject(repeat('\r', n))]),
  crlfInStream: (n: number): Uint8Array => classic([...base(), ...streamThenObject(repeat('\r\n', n))]),
  percentInStream: (n: number): Uint8Array => classic([...base(), ...streamThenObject(repeat('%', n))]),
  /** A stream of `n` letters, then another object: a file of the size of the others with nothing in it for the scan to pass. */
  lettersInStream: (n: number): Uint8Array => classic([...base(), ...streamThenObject(repeat('a', n))]),
  /** Empty lines (CR) before the first object. */
  blankCrBefore: (n: number): Uint8Array => classic([repeat('\r', n), ...base()]),
  /** Comment lines (`%` LF) before the first object. */
  commentLinesBefore: (n: number): Uint8Array => classic([repeat('%\n', n), ...base()]),
} as const;

/** The shapes in which the object number and `obj` are on separate lines, with `n` separator lines between. */
export const SPLIT = {
  /** `1` LF, comment lines, `0 obj`. */
  commentLines: (n: number): Uint8Array => classic([split(1, '1\n', repeat('%\n', n), '0 obj'), ...rest()]),
  /** `1` LF, comment lines ended by CR LF, `0 obj`. */
  commentLinesCrlf: (n: number): Uint8Array => classic([split(1, '1\r\n', repeat('%\r\n', n), '0 obj'), ...rest()]),
  /** `1` LF, empty lines, `0 obj`. */
  blankLines: (n: number): Uint8Array => classic([split(1, '1\n', repeat('\n', n), '0 obj'), ...rest()]),
  /** `1` LF, one comment line of `n` bytes, `0 obj`. */
  oneComment: (n: number): Uint8Array => classic([split(1, '1\n', Buffer.concat([latin1('%'), repeat('a', n), latin1('\n')]), '0 obj'), ...rest()]),
  /** A line of `n` zeros and a 1, `0` LF, `obj` alone: the walk up from the generation passes a long run of number characters. */
  numberRun: (n: number): Uint8Array => classic([split(1, '', Buffer.concat([repeat('0', n), latin1('1\n0\n')]), 'obj'), ...rest()]),
  /** A line of `1` and `n` spaces, `0` LF, `obj` alone: the walk up passes white space after a number. */
  numberThenSpaces: (n: number): Uint8Array => classic([split(1, '1', Buffer.concat([repeat(' ', n), latin1('\n0\n')]), 'obj'), ...rest()]),
  /** `1` and `n` spaces, then `0 obj`: the white space is longer than one bounded skip when `n` is past one mebibyte. */
  spaceBeforeGeneration: (n: number): Uint8Array => classic([split(1, '1', repeat(' ', n), '0 obj'), ...rest()]),
  /** `1` LF, lines, `0` LF, lines, `obj` alone: the walk up from `obj` and the walk up from the generation. */
  twoWalks: (n: number): Uint8Array => classic([split(1, '1\n', Buffer.concat([repeat('\n', n), latin1('0\n'), repeat('\n', n)]), 'obj'), ...rest()]),
  /** `1 0` LF, comment lines, `obj` alone: white space and comments between the generation and `obj`. */
  commentsBeforeObj: (n: number): Uint8Array => classic([split(1, '1 0\n', repeat('%\n', n), 'obj'), ...rest()]),
  /** White space only between the generation and `obj`. */
  spaceBeforeObj: (n: number): Uint8Array => classic([split(1, '1 0', repeat(' ', n), 'obj'), ...rest()]),
  /** Comment lines between two objects (after `endobj`, before the next header). */
  commentsBetween: (n: number): Uint8Array => classic([{ num: 1, data: CATALOG }, repeat('%\n', n), { num: 2, data: PAGES }, { num: 3, data: PAGE }]),
  /** Comment lines inside an object's header, after the number. */
  commentsInHeader: (n: number): Uint8Array => classic([{ num: 1, data: Buffer.concat([latin1('1 '), repeat('%\n', n), latin1('0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')]) }, ...rest()]),
} as const;

/** What a flood of repeated keys is made of, and the key it is for. */
export const FLOODS = {
  /** The key written as the start of a longer name: places that the search finds and the reader then passes over. */
  prefix: (key: string, n: number): string => repeat(`/${key}x `, n).toString('latin1'),
  /** The key with a whole number: every place is read to its digits. */
  digits: (key: string, n: number): string => repeat(`/${key} 1 `, n).toString('latin1'),
  /** The key with an array of one whole number: every place and every element is read. */
  array: (key: string, n: number): string => repeat(`/${key} [1] `, n).toString('latin1'),
  /** `n` places of the key with a whole number, the one at index `at` written as `bad` instead (a real number, a sign, a reference). */
  badAt: (key: string, n: number, at: number, bad: string): string => repeat(`/${key} 1 `, at).toString('latin1') + `/${key} ${bad} ` + repeat(`/${key} 1 `, Math.max(0, n - at - 1)).toString('latin1'),
  /** One place of the key with one array of `n` whole numbers. */
  longArray: (key: string, n: number): string => `/${key} [${repeat('1 ', n).toString('latin1')}]`,
  /** The key and a line feed only (3 bytes a place). */
  bare: (key: string, n: number): string => repeat(`/${key}\n`, n).toString('latin1'),
} as const;

const junk = (flood: string): string => `/Junk (${flood})`;

/** A file whose object stream's dictionary holds `flood` in a string (the site in `readObjectStreams`). */
export const objectStreamDict = (flood: string): Uint8Array => filtered('objstm', [], new Uint8Array(0), undefined, undefined, junk(flood)).bytes;
/** A file whose cross-reference stream's dictionary holds `flood` in a string (the site in `readXrefStreamOnce`). */
export const xrefStreamDict = (flood: string): Uint8Array => filtered('xrefstm', [], new Uint8Array(0), undefined, undefined, junk(flood)).bytes;
/** A file whose embedded file's stream dictionary holds `flood` in a string (the site in the check of `/Length`). */
export const embeddedLengthDict = (flood: string): Uint8Array => filtered('embedded', [], new Uint8Array(0), undefined, undefined, junk(flood)).bytes;
/** A file whose trailer dictionary holds `flood` in a string (the site in `readTrailer`, reached from the walk). */
export const trailerDict = (flood: string): Uint8Array => classic(base(), junk(flood));

/**
 * A file of two revisions: the first has its own table and trailer, the second adds a table and a trailer that
 * names the first by /Prev. `flood` is in the trailer of the revision `which` (`first` or `second`).
 */
export function twoRevisions(flood: string, which: 'first' | 'second'): Uint8Array {
  const parts: Buffer[] = [latin1(HEAD)];
  let at = parts[0].length;
  const add = (s: string): number => {
    const from = at;
    parts.push(latin1(s));
    at += s.length;
    return from;
  };
  const o1 = add(CATALOG);
  const o2 = add(PAGES);
  const o3 = add(PAGE);
  const pad = (n: number): string => String(n).padStart(10, '0');
  const t1 = add(`xref\n0 4\n0000000000 65535 f \n${pad(o1)} 00000 n \n${pad(o2)} 00000 n \n${pad(o3)} 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R ${which === 'first' ? junk(flood) : ''} >>\nstartxref\n${at}\n%%EOF\n`);
  const o4 = add('4 0 obj\n<< /A 1 >>\nendobj\n');
  add(`xref\n4 1\n${pad(o4)} 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R /Prev ${t1} ${which === 'second' ? junk(flood) : ''} >>\nstartxref\n${at}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * A file with no table of its own: object 4 is a stream whose data holds a table and a trailer (or, without the
 * table, only a trailer), `flood` in the trailer's dictionary. `startxref` names the table in the stream when
 * there is one (the trailer is then read from the offset, `readTarget`) and the last line of the file otherwise
 * (the trailer is found by the scan for the keyword, `readAllTrailers`).
 */
export function hiddenSection(flood: string, withTable: boolean): Uint8Array {
  const data = `${withTable ? 'xref\n0 1\n0000000000 65535 f \n' : ''}trailer\n<< /Size 4 /Root 1 0 R ${junk(flood)} >>\n`;
  const parts: Buffer[] = [latin1(HEAD), latin1(CATALOG), latin1(PAGES), latin1(PAGE)];
  let at = parts.reduce((n, b) => n + b.length, 0);
  const head = `4 0 obj\n<< /Length ${Buffer.byteLength(data)} >>\nstream\n`;
  const inside = at + head.length;
  parts.push(latin1(head), latin1(data), latin1('endstream\nendobj\n'));
  at = parts.reduce((n, b) => n + b.length, 0);
  parts.push(latin1(`startxref\n${withTable ? inside : at}\n%%EOF\n`));
  return new Uint8Array(Buffer.concat(parts));
}

/** The XMP packets of the colon search. */
export const PDFAID_NS = 'http://www.aiim.org/pdfa/ns/id/';
const XMP_OPEN = '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""';
const XMP_CLOSE = '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';

export const COLONS = {
  /** `n` colons in a comment, no prefix bound to the PDF/A namespace: only the first loop runs. */
  inComment: (n: number): string => `${XMP_OPEN}><!--${':'.repeat(n)}-->${XMP_CLOSE}`,
  /** The same after one prefix is bound to the PDF/A namespace, so that the second loop runs over them too. */
  afterBinding: (n: number): string => `${XMP_OPEN} xmlns:pdfaid="${PDFAID_NS}"><!--${':'.repeat(n)}--><pdfaid:part>2</pdfaid:part>${XMP_CLOSE}`,
  /** Text with no colon at all (the search runs to the end). */
  none: (n: number): string => `${XMP_OPEN}><!--${'a'.repeat(n)}-->${XMP_CLOSE}`,
  /** Text with a colon every `gap` characters. */
  every: (n: number, gap: number): string => `${XMP_OPEN}><!--${('a'.repeat(gap - 1) + ':').repeat(Math.ceil(n / gap))}-->${XMP_CLOSE}`,
};
