// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Generated files of the shapes of the header scan, the integer-form check and the PDF/A claim reader: line ends,
// comments and separator lines before, between and inside objects and inside streams, objects whose number and
// `obj` are on separate lines, dictionaries with many repeated keys, and XMP packets with many colons, at sizes
// that reach past each border where a loop gives way. The same seed gives the same files; the files are made one
// after the other (each draws from one stream), so a caller reads each as it is made.

import { filtered } from './filtered.ts';
import { COLONS, FLOODS, LINE_ENDS, SPLIT, base, classic, embeddedLengthDict, hiddenSection, objectStreamDict, repeat, trailerDict, twoRevisions, xrefStreamDict, type Piece } from './header-scan.ts';

/** `count` files from the stream of `seed`: the shape of each, and its bytes. */
export function* generated(count: number, seed: number): Generator<{ shape: number; bytes: Uint8Array }> {
  let s = (seed * 2654435761) >>> 0 || 1;
  const rnd = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  const ri = (a: number, b: number): number => a + Math.floor(rnd() * (b - a + 1));
  const pick = <T>(xs: T[]): T => xs[ri(0, xs.length - 1)];
  const BORDERS = [4096, 8192, 21846, 65536, 21845 * 3, 1 << 20];
  const size = (max: number): number => {
    const r = rnd();
    const bs = BORDERS.filter((x) => x <= max);
    if (r < 0.3 && bs.length) return Math.max(0, pick(bs) + ri(-2, 2));
    if (r < 0.4) return ri(0, 12);
    return Math.min(max, Math.floor(Math.exp(rnd() * Math.log(max + 1))));
  };
  const ENDS = ['\n', '\r', '\r\n', '\n\r', ' \n', '\t\r\n', '%\n', '% x\r', '%\r\n', '\f\n', '\0\n'];
  const units = (): string => pick(ENDS);
  const KEYS = ['N', 'Size', 'Length', 'W', 'Index', 'Prev', 'First', 'Names'];
  const flood = (key: string, k: number): string => {
    const f = pick(['prefix', 'digits', 'array', 'longArray', 'bare', 'bad'] as const);
    if (f === 'bad') { const kk = Math.max(k, 1); const at = Math.min(kk - 1, pick([0, kk - 1, 4095, 4096, 4097, 8191, 8192, ri(0, kk - 1), ri(0, kk - 1)])); return FLOODS.badAt(key, kk, at, pick(['6.0', '+6', '1 0 R', '6x', '(6)', '-1', '007'])); }
    return FLOODS[f](key, k);
  };
  const nospace = (k: number, unit: string): string => repeat(unit, k).toString('latin1');
  const shapes: (() => Uint8Array)[] = [
    () => { const k = pick(['lfInStream', 'crInStream', 'crlfInStream', 'percentInStream', 'lettersInStream', 'blankCrBefore', 'commentLinesBefore'] as const); return LINE_ENDS[k](size(3_000_000 >> ri(0, 5))); },
    () => { const k = pick(Object.keys(SPLIT) as (keyof typeof SPLIT)[]); return SPLIT[k](size(k === 'spaceBeforeObj' || k === 'spaceBeforeGeneration' ? 1_200_000 : k === 'oneComment' ? 2 << 20 : 150_000)); },
    () => objectStreamDict(flood('N', size(30000))),
    () => objectStreamDict(nospace(size(20000), '/N1')),
    () => objectStreamDict(nospace(size(20000), '/N 1 ')),
    () => objectStreamDict(nospace(size(20000), '/N1/N[1]')),
    () => xrefStreamDict(flood(pick(['W', 'Index', 'Size']), size(30000))),
    () => embeddedLengthDict(flood('Length', size(30000))),
    () => trailerDict(flood(pick(KEYS), size(30000))),
    () => twoRevisions(flood(pick(['Size', 'Prev']), size(30000)), pick(['first', 'second'])),
    () => hiddenSection(flood('Size', size(30000)), rnd() < 0.5),
    () => { // mixed: random runs between and inside objects
      const pieces: Buffer[] = [];
      const k = ri(1, 5);
      for (let i = 0; i < k; i++) pieces.push(repeat(units(), size(rnd() < 0.2 ? 70000 : 3000)));
      const body: Piece[] = [];
      for (let i = 0; i < k; i++) {
        const num = 4 + i, mid = pick(['0 obj', '0\n' + units() + 'obj', ' 0 ' + repeat(pick([' ', '\n', '%c\n']), size(5000)).toString('latin1') + 'obj']);
        body.push(pieces[i], { num, data: Buffer.concat([Buffer.from(`${num}\n`), pieces[ri(0, k - 1)], Buffer.from(`${mid}\n<< /A 1 >>\nendobj\n`)]) });
        if (rnd() < 0.5) body.push(Buffer.from(`${num + 20} 0 obj\n<< /Length ${pieces[i].length} >>\nstream\n`), pieces[i], Buffer.from('\nendstream\nendobj\n'));
      }
      return classic([...base(), ...body], rnd() < 0.3 ? `/Junk (${flood(pick(KEYS), size(8000))})` : '');
    },
    () => { // soup: random short runs of line ends, %, digits before many obj keywords
      const T = ['%', '\n', '\r', '\r\n', ' ', '1', '0', '12 ', 'a', '\t', '%\n', '\n\r', '(', ')', '<<', '/'];
      const body: Piece[] = [];
      const k = ri(1, 30);
      for (let i = 0; i < k; i++) {
        let pre = ''; const m = ri(0, 8); for (let j = 0; j < m; j++) pre += pick(T);
        if (rnd() < 0.3) pre += repeat(pick(['\n', '\r', '%', '\r\n']), size(5000)).toString('latin1');
        const hdr = pick(['obj', '0 obj', '7 0 obj', '1 0\nobj', '1\n0\nobj', '% c 8 0 obj', '9\r0\robj']);
        body.push({ num: 4 + i, data: `${pre}${hdr}\n<< /A ${i} >>\nendobj\n` });
      }
      return classic([...base(), ...body]);
    },
    () => { // soup2: obj keywords glued to line ends and %, on a file with no line end after the header
      const C = '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj';
      const R = ' 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj trailer<</Root 1 0 R/Size 4>>';
      const S = ['%obj ', '\nobj ', '\robj ', '\r\nobj ', '%c', '\n', '\r', ' ', '5 0 obj<<>>endobj', ' 6 0 obj<<>>endobj', '%', '4 0\nobj<<>>endobj', '4 0\r\nobj<<>>endobj', '\n%x '];
      let soup = ''; const m = ri(0, 14); for (let j = 0; j < m; j++) soup += pick(S);
      if (rnd() < 0.3) soup += repeat(pick(['\n', '\r', '%', '\r\n']), size(9000)).toString('latin1') + pick(S) + ' 7 0 obj<<>>endobj';
      return new Uint8Array(Buffer.from(pick(['%PDF-1.7 ', '%PDF-1.7\n', '%PDF-1.7\r', '%PDF-1.7\r\n']) + C + soup + R, 'latin1'));
    },
    () => { // XMP in a metadata stream via 'xmp' caller with many prefixes / colons
      const m = size(200000);
      const text = pick([COLONS.inComment(m), COLONS.afterBinding(m), COLONS.none(m), COLONS.every(m + 1, ri(1, 50))]);
      return filtered('xmp', [], new TextEncoder().encode(text)).bytes;
    },
  ];
  for (let i = 0; i < count; i += 1) {
    const shape = ri(0, shapes.length - 1);
    yield { shape, bytes: shapes[shape]() };
  }
}
