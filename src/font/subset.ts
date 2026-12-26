// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The bundled font as it is embedded in a stamped file: a subset that keeps every glyph id (glyphs not drawn are
// left empty, so the glyph ids stay those of the bundled font and CIDToGIDMap is /Identity), written as a Type0 font
// with a CIDFontType2 descendant, a ToUnicode CMap and a CIDSet. Everything here is derived from the glyphs used, so
// the same glyphs give the same bytes. The loops run over the bundled font's glyphs and code points, which the
// whitelist bounds; nothing here loops over input-sized data.

import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type { NewObject, StreamBody } from '../update.ts';
import { PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from '../values.ts';
import type { FontData } from './font.ts';
import { dataView, table } from './sfnt.ts';

/** How deep composite glyphs may nest (the bundled font nests at most 2 deep). */
const MAX_COMPONENT_DEPTH = 8;

/** The data of glyph `gid` in `glyf`, by `loca`. */
function glyphData(font: FontData, gid: number): Uint8Array {
  const head = dataView(table(font.tables, 'head'));
  const loca = dataView(table(font.tables, 'loca'));
  const glyf = table(font.tables, 'glyf');
  const long = head.getInt16(50) === 1;
  const at = (g: number): number => (long ? loca.getUint32(g * 4) : loca.getUint16(g * 2) * 2);
  return glyf.subarray(at(gid), at(gid + 1));
}

/** The glyph ids a composite glyph is made of. */
function components(data: Uint8Array): number[] {
  if (data.length < 10) return [];
  const v = dataView(data);
  if (v.getInt16(0) >= 0) return [];
  const out: number[] = [];
  let at = 10;
  for (;;) {
    const flags = v.getUint16(at);
    out.push(v.getUint16(at + 2));
    at += 4 + (flags & 0x0001 ? 4 : 2);
    if (flags & 0x0008) at += 2;
    else if (flags & 0x0040) at += 4;
    else if (flags & 0x0080) at += 8;
    if (!(flags & 0x0020)) return out;
  }
}

/** The glyphs to keep: glyph 0, the glyphs drawn, and the components of composite ones, to a depth of 8. */
export function glyphClosure(font: FontData, gids: ReadonlySet<number>): Set<number> {
  const keep = new Set<number>([0]);
  let level = [...gids].filter((g) => g >= 0 && g < font.numGlyphs);
  for (let depth = 0; level.length > 0 && depth <= MAX_COMPONENT_DEPTH; depth += 1) {
    const next: number[] = [];
    for (const g of level) {
      if (keep.has(g) && depth > 0) continue;
      keep.add(g);
      for (const c of components(glyphData(font, g))) if (!keep.has(c) && c < font.numGlyphs) next.push(c);
    }
    level = next;
  }
  return keep;
}

const pad4 = (b: Uint8Array): Uint8Array => {
  if (b.length % 4 === 0) return b;
  const p = new Uint8Array(b.length + 4 - (b.length % 4));
  p.set(b);
  return p;
};

function checksum(b: Uint8Array): number {
  const p = pad4(b);
  const v = dataView(p);
  let s = 0;
  for (let i = 0; i < p.length; i += 4) s = (s + v.getUint32(i)) >>> 0;
  return s;
}

/** A cmap with one format 4 subtable (Windows, Unicode BMP) for the code points given, in order, with their glyphs. */
function cmapTable(map: [number, number][]): Uint8Array {
  const segs = [...map.map(([cp, g]) => [cp, (g - cp) & 0xffff] as const), [0xffff, 1] as const];
  const n = segs.length;
  const length = 16 + n * 8;
  const out = new Uint8Array(12 + length);
  const v = dataView(out);
  v.setUint16(0, 0);
  v.setUint16(2, 1);
  v.setUint16(4, 3);
  v.setUint16(6, 1);
  v.setUint32(8, 12);
  const o = 12;
  let range = 1;
  while (range * 2 <= n) range *= 2;
  v.setUint16(o, 4);
  v.setUint16(o + 2, length);
  v.setUint16(o + 4, 0);
  v.setUint16(o + 6, n * 2);
  v.setUint16(o + 8, range * 2);
  v.setUint16(o + 10, Math.log2(range));
  v.setUint16(o + 12, n * 2 - range * 2);
  segs.forEach(([cp, delta], i) => {
    v.setUint16(o + 14 + i * 2, cp); // end
    v.setUint16(o + 16 + n * 2 + i * 2, cp); // start
    v.setUint16(o + 16 + n * 4 + i * 2, delta);
    v.setUint16(o + 16 + n * 6 + i * 2, 0); // idRangeOffset
  });
  return out;
}

/** Six capital letters from the SHA-256 of the sorted glyph ids: the subset's tag in /FontName. */
function subsetTag(gids: ReadonlySet<number>): string {
  const sorted = [...gids].sort((a, b) => a - b);
  const bytes = new Uint8Array(sorted.length * 2);
  sorted.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  let n = BigInt(`0x${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`);
  let tag = '';
  for (let i = 0; i < 6; i += 1) {
    tag += String.fromCharCode(65 + Number(n % 26n));
    n /= 26n;
  }
  return tag;
}

/**
 * A TrueType font with every glyph id of the bundled font, the outlines of only the glyphs in `gids` (and their
 * components), and a cmap of only the code points drawn with those glyphs. Tables head (checkSumAdjustment computed,
 * long loca), hhea, maxp, OS/2, hmtx, name as in the bundled font; cmap, loca, glyf new; post format 3. Sorted by tag,
 * each 4-byte aligned, with its checksum.
 */
export function subsetFont(font: FontData, gids: ReadonlySet<number>): { ttf: Uint8Array; tag: string } {
  const keep = glyphClosure(font, gids);
  const glyfParts: Uint8Array[] = [];
  const loca = new Uint8Array((font.numGlyphs + 1) * 4);
  const lv = dataView(loca);
  let offset = 0;
  for (let g = 0; g < font.numGlyphs; g += 1) {
    lv.setUint32(g * 4, offset);
    if (!keep.has(g)) continue;
    const d = pad4(glyphData(font, g));
    glyfParts.push(d);
    offset += d.length;
  }
  lv.setUint32(font.numGlyphs * 4, offset);
  const glyf = new Uint8Array(offset);
  let at = 0;
  for (const p of glyfParts) {
    glyf.set(p, at);
    at += p.length;
  }
  const head = table(font.tables, 'head').slice();
  dataView(head).setUint32(8, 0);
  dataView(head).setInt16(50, 1);
  const post = table(font.tables, 'post').slice(0, 32);
  dataView(post).setUint32(0, 0x00030000);
  const cmap = cmapTable([...font.cmap].filter(([cp, g]) => gids.has(g) && cp <= 0xffff));
  const tables: [string, Uint8Array][] = [
    ['OS/2', table(font.tables, 'OS/2')],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', table(font.tables, 'hhea')],
    ['hmtx', table(font.tables, 'hmtx')],
    ['loca', loca],
    ['maxp', table(font.tables, 'maxp')],
    ['name', table(font.tables, 'name')],
    ['post', post],
  ];
  tables.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const count = tables.length;
  let range = 1;
  while (range * 2 <= count) range *= 2;
  let size = 12 + count * 16;
  for (const [, t] of tables) size += pad4(t).length;
  const ttf = new Uint8Array(size);
  const v = dataView(ttf);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, count);
  v.setUint16(6, range * 16);
  v.setUint16(8, Math.log2(range));
  v.setUint16(10, count * 16 - range * 16);
  let pos = 12 + count * 16;
  let headAt = 0;
  tables.forEach(([tag, t], i) => {
    const d = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) ttf[d + k] = tag.charCodeAt(k);
    v.setUint32(d + 4, checksum(t));
    v.setUint32(d + 8, pos);
    v.setUint32(d + 12, t.length);
    ttf.set(t, pos);
    if (tag === 'head') headAt = pos;
    pos += pad4(t).length;
  });
  v.setUint32(headAt + 8, (0xb1b0afba - checksum(ttf)) >>> 0);
  return { ttf, tag: subsetTag(gids) };
}

const latin1 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const name = (n: string): PdfName => new PdfName(n);
const ref = (n: number): PdfRef => new PdfRef(n, 0);
const string = (s: string): PdfString => {
  const bytes = latin1(s);
  return new PdfString(() => bytes, undefined, bytes.length);
};
const dict = (entries: [string, PdfValue][]): PdfDict => new PdfDict(entries);
const stream = (entries: [string, PdfValue][], data: Uint8Array): StreamBody => ({ dict: dict(entries), data });
const hex4 = (n: number): string => n.toString(16).toUpperCase().padStart(4, '0');

/** UTF-16BE of a code point, as hex digits. */
const utf16 = (cp: number): string => {
  if (cp <= 0xffff) return hex4(cp);
  const c = cp - 0x10000;
  return hex4(0xd800 + (c >> 10)) + hex4(0xdc00 + (c & 0x3ff));
};

/** A ToUnicode CMap from glyph id (the CID, 2 bytes) to the code point drawn with it. */
function toUnicode(used: ReadonlyMap<number, number>): Uint8Array {
  const pairs = [...used].sort((a, b) => a[0] - b[0]);
  let blocks = '';
  for (let i = 0; i < pairs.length; i += 100) {
    const part = pairs.slice(i, i + 100);
    blocks += `${part.length} beginbfchar\n${part.map(([g, cp]) => `<${hex4(g)}> <${utf16(cp)}>`).join('\n')}\nendbfchar\n`;
  }
  return latin1(
    '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
      '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n' +
      '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n' +
      blocks +
      'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n',
  );
}

/**
 * The PDF objects of the stamp's font, numbered from `first` on (or with the six numbers `first` gives): the Type0 font (Identity-H), its CIDFontType2
 * descendant (CIDToGIDMap /Identity, /W from the advances), the font descriptor, the subset font file (FontFile2),
 * the ToUnicode CMap and the CIDSet. `used` maps each glyph drawn to the code point it is drawn for.
 */
export function fontObjects(font: FontData, used: ReadonlyMap<number, number>, first: number | readonly number[]): { objects: NewObject[]; type0: PdfRef } {
  const gids = new Set(used.keys());
  const { ttf, tag } = subsetFont(font, gids);
  const fontName = `${tag}+Inter-Regular`;
  const per = (units: number): number => Math.round((units * 1000) / font.unitsPerEm);
  const [type0, cid, descriptor, file, unicode, cidSet] = [0, 1, 2, 3, 4, 5].map((i) => (typeof first === 'number' ? first + i : first[i])) as [number, number, number, number, number, number];

  // /W: runs of consecutive glyph ids, each with its widths.
  const sorted = [...gids].sort((a, b) => a - b);
  const widths: PdfValue[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    widths.push(sorted[i], sorted.slice(i, j + 1).map((g) => per(font.advance(g))));
    i = j + 1;
  }

  // CIDSet: one bit per CID, set for every glyph id the font file has. The subset keeps every glyph id of the bundled
  // font (those not drawn with an empty outline), and PDF/A validators count each of them as present in the font
  // program: a CIDSet of only the glyphs drawn fails PDF/A-2 and PDF/A-3 validation.
  const set = new Uint8Array(((font.numGlyphs - 1) >> 3) + 1);
  for (let g = 0; g < font.numGlyphs; g += 1) set[g >> 3] |= 0x80 >> (g & 7);

  const objects: NewObject[] = [
    {
      num: type0, gen: 0,
      value: dict([['Type', name('Font')], ['Subtype', name('Type0')], ['BaseFont', name(fontName)], ['Encoding', name('Identity-H')], ['DescendantFonts', [ref(cid)]], ['ToUnicode', ref(unicode)]]),
    },
    {
      num: cid, gen: 0,
      value: dict([
        ['Type', name('Font')], ['Subtype', name('CIDFontType2')], ['BaseFont', name(fontName)],
        ['CIDSystemInfo', dict([['Registry', string('Adobe')], ['Ordering', string('Identity')], ['Supplement', 0]])],
        ['FontDescriptor', ref(descriptor)], ['W', widths], ['CIDToGIDMap', name('Identity')],
      ]),
    },
    {
      num: descriptor, gen: 0,
      value: dict([
        ['Type', name('FontDescriptor')], ['FontName', name(fontName)], ['Flags', 32],
        ['FontBBox', font.bbox.map(per)], ['ItalicAngle', font.italicAngle], ['Ascent', per(font.ascent)], ['Descent', per(font.descent)],
        ['CapHeight', per(font.capHeight)], ['StemV', font.stemV], ['FontFile2', ref(file)], ['CIDSet', ref(cidSet)],
      ]),
    },
    { num: file, gen: 0, value: stream([['Length1', ttf.length], ['Filter', name('FlateDecode')]], new Uint8Array(deflateSync(ttf, { level: 9 }))) },
    { num: unicode, gen: 0, value: stream([['Filter', name('FlateDecode')]], new Uint8Array(deflateSync(toUnicode(used), { level: 9 }))) },
    { num: cidSet, gen: 0, value: stream([], set) },
  ];
  return { objects, type0: ref(type0) };
}
