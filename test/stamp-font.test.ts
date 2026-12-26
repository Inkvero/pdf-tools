// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { bundledFont, shapeText } from '../src/font/font.ts';
import { INTER_SHA256, INTER_TTF_BASE64, INTER_VERSION } from '../src/font/inter-data.ts';
import { readCmap, readTables } from '../src/font/sfnt.ts';
import { fontObjects, glyphClosure, subsetFont } from '../src/font/subset.ts';
import type { StreamBody } from '../src/update.ts';
import { PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { WHITELIST } from '../src/font/whitelist.ts';
import { stamp } from '../src/index.ts';
import { buildPdf } from './support/build.ts';
import { availableReaders, extractText } from './support/readers.ts';
import { runOn } from './support/tools.ts';

// Basic Latin, Latin-1 Supplement and Latin Extended-A without U+00AD and U+0149, the digraphs U+01C5 to U+01CC,
// capital sharp s, and the punctuation: the code points Inter 4.1 has of the stamp's set.
const R: [number, number][] = [[0x20, 0x7e], [0xa0, 0xac], [0xae, 0x148], [0x14a, 0x17f], [0x1c5, 0x1cc], [0x1e9e, 0x1e9e],
  [0x2013, 0x2014], [0x2018, 0x201a], [0x201c, 0x201e], [0x2026, 0x2026], [0x20ac, 0x20ac]];

test('the whitelist is exactly the stamp set', () => expect(WHITELIST).toEqual(R));

test('the bundled data is the recorded font', () => {
  const ttf = Buffer.from(INTER_TTF_BASE64, 'base64');
  expect(createHash('sha256').update(ttf).digest('hex')).toBe(INTER_SHA256);
  expect(INTER_VERSION).toMatch(/^4\.\d+$/);
});

test('the bundled font has TrueType outlines and no hinting or layout tables', () => {
  const tables = readTables(new Uint8Array(Buffer.from(INTER_TTF_BASE64, 'base64')));
  for (const tag of ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'OS/2', 'post']) expect(tables.has(tag), tag).toBe(true);
  for (const tag of ['GSUB', 'GPOS', 'GDEF', 'fpgm', 'prep', 'cvt ']) expect(tables.has(tag), tag).toBe(false);
});

test('every whitelisted code point has a glyph, nothing else does', () => {
  const f = bundledFont();
  for (const [a, b] of R) for (let c = a; c <= b; c++) expect(f.glyphOf(c), c.toString(16)).toBeGreaterThan(0);
  for (const c of [0x9, 0xa, 0xad, 0x149, 0x1c4, 0x301, 0x218, 0x2022, 0x0627]) expect(f.glyphOf(c), c.toString(16)).toBeUndefined();
});

test('the turkish, bosnian and german letters are there', () => {
  for (const ch of 'şğıİčćđšžŠŽÄÖÜäöüßẞ·–—‘’‚“”„…€ǅǆ') expect(bundledFont().glyphOf(ch.codePointAt(0)!), ch).toBeGreaterThan(0);
});

test('the metrics are read from the font', () => {
  const f = bundledFont();
  expect(f.unitsPerEm).toBe(2048);
  expect(f.ascent).toBeGreaterThan(f.capHeight);
  expect(f.descent).toBeLessThan(0);
  expect(f.italicAngle).toBe(0);
  expect(f.advance(f.glyphOf(0x20)!)).toBeGreaterThan(0);
  expect(f.advance(f.glyphOf(0x4d)!)).toBeGreaterThan(f.advance(f.glyphOf(0x69)!));
  expect(bundledFont()).toBe(f);
});

test('the package ships the licence and names it', () => {
  const root = new URL('..', import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { files: string[] };
  expect(pkg.files).toContain('licenses');
  expect(readFileSync(new URL('licenses/Inter-OFL.txt', root), 'utf8')).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/);
  expect(readFileSync(new URL('NOTICE', root), 'utf8')).toContain(`Inter typeface, version ${INTER_VERSION}`);
});

// ---- shaping, subset and the PDF font objects ------------------------------------------------------------------

test('NFC first: a decomposed s-cedilla is the precomposed glyph', () => {
  const s = shapeText('s\u0327', bundledFont(), 'refuse');
  expect(s.codePoints).toEqual([0x15f]);
  expect(s.gids).toEqual([bundledFont().glyphOf(0x15f)]);
  expect(s.text).toBe('\u015f');
});

test('refuse names the first missing code point', () => {
  for (const [t, cp] of [['ax\u0301', 0x301], ['a\uD800b', 0xd800], ['a\tb', 0x9], ['a\nb', 0xa], ['a\u0627\u4e2d', 0x627]] as const) {
    expect(() => shapeText(t, bundledFont(), 'refuse')).toThrow(expect.objectContaining({ code: 'MISSING_GLYPH', details: { codePoint: cp } }));
  }
});

test('replace draws "?" and lists each missing character once, in order', () => {
  const s = shapeText('a\u0627b\u0627\u4e2d', bundledFont(), 'replace');
  expect(s.text).toBe('a?b??');
  expect(s.replaced).toEqual(['\u0627', '\u4e2d']);
  expect(s.codePoints).toEqual([0x61, 0x3f, 0x62, 0x3f, 0x3f]);
});

test('shaping draws one glyph per code point, astral characters included', () => {
  const s = shapeText('Ä\u{1F600}b', bundledFont(), 'replace');
  expect(s.gids.length).toBe(3);
  expect(s.replaced).toEqual(['\u{1F600}']);
});

/** The glyph data of a TrueType font's glyph, by its loca. */
function glyph(ttf: Uint8Array, gid: number): Uint8Array {
  const t = readTables(ttf);
  const loca = t.get('loca')!;
  const long = (t.get('head')![50]! << 8 | t.get('head')![51]!) === 1;
  const v = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
  const at = (g: number): number => (long ? v.getUint32(g * 4) : v.getUint16(g * 2) * 2);
  return t.get('glyf')!.subarray(at(gid), at(gid + 1));
}

/** The sum of the font as 32-bit words: 0xB1B0AFBA when checkSumAdjustment is right. */
function wholeSum(ttf: Uint8Array): number {
  const p = new Uint8Array(Math.ceil(ttf.length / 4) * 4);
  p.set(ttf);
  const v = new DataView(p.buffer);
  let s = 0;
  for (let i = 0; i < p.length; i += 4) s = (s + v.getUint32(i)) >>> 0;
  return s;
}

test('subset keeps glyph ids, composite components and is deterministic', () => {
  const f = bundledFont();
  const gids = new Set([...'Äİ…'].map((c) => f.glyphOf(c.codePointAt(0)!)!));
  const a = subsetFont(f, gids);
  const b = subsetFont(f, gids);
  expect(Buffer.compare(a.ttf, b.ttf)).toBe(0);
  expect(a.tag).toMatch(/^[A-Z]{6}$/);
  expect(a.tag).not.toBe(subsetFont(f, new Set([f.glyphOf(0x41)!])).tag);
  expect(a.ttf.length).toBeLessThan(20_000);
  const tables = readTables(a.ttf);
  expect(new DataView(tables.get('maxp')!.buffer, tables.get('maxp')!.byteOffset).getUint16(4)).toBe(f.numGlyphs);
  // Every glyph drawn and every component of it keeps its outline; a glyph not used is empty.
  const kept = glyphClosure(f, gids);
  expect(kept.size).toBeGreaterThan(gids.size); // Ä and İ are composites
  for (const g of kept) {
    const original = glyph(f.bytes, g);
    expect(Buffer.compare(glyph(a.ttf, g).subarray(0, original.length), original), String(g)).toBe(0);
  }
  expect(glyph(a.ttf, f.glyphOf(0x5a)!).length).toBe(0);
  // Only the code points drawn are mapped.
  expect([...readCmap(tables.get('cmap')!).keys()].sort((x, y) => x - y)).toEqual([...f.cmap].filter(([, g]) => gids.has(g)).map(([c]) => c).sort((x, y) => x - y));
  expect(wholeSum(a.ttf)).toBe(0xb1b0afba);
  expect(tables.has('post') && new DataView(tables.get('post')!.buffer, tables.get('post')!.byteOffset).getUint32(0)).toBe(0x00030000);
});

const get = (v: PdfValue | StreamBody, key: string): PdfValue | undefined => (v instanceof PdfDict ? v.get(key) : 'dict' in (v as object) ? (v as StreamBody).dict.get(key) : undefined);
const nameOf = (v: PdfValue | undefined): string | undefined => (v instanceof PdfName ? v.name : undefined);
const text = (v: PdfValue | undefined): string => (v instanceof PdfString ? Buffer.from(v.bytes()).toString('latin1') : '');

test('font objects: Type0 Identity-H, CIDFontType2, CIDToGIDMap Identity, ToUnicode, CIDSet, /W from advances', () => {
  const f = bundledFont();
  const A = f.glyphOf(0x41)!;
  const B = f.glyphOf(0x42)!;
  const { objects, type0 } = fontObjects(f, new Map([[A, 0x41], [B, 0x42]]), 100);
  expect(type0.num).toBe(100);
  expect(objects.map((o) => o.num)).toEqual([100, 101, 102, 103, 104, 105]);
  const [t0, cid, desc, file, unicode, cidSet] = objects.map((o) => o.value);
  expect(nameOf(get(t0!, 'Subtype'))).toBe('Type0');
  expect(nameOf(get(t0!, 'Encoding'))).toBe('Identity-H');
  expect((get(t0!, 'DescendantFonts') as PdfRef[])[0]!.num).toBe(101);
  expect((get(t0!, 'ToUnicode') as PdfRef).num).toBe(104);
  expect(nameOf(get(cid!, 'Subtype'))).toBe('CIDFontType2');
  expect(nameOf(get(cid!, 'CIDToGIDMap'))).toBe('Identity');
  const info = get(cid!, 'CIDSystemInfo') as PdfDict;
  expect([text(info.get('Registry')), text(info.get('Ordering')), info.get('Supplement')]).toEqual(['Adobe', 'Identity', 0]);
  const w = get(cid!, 'W') as PdfValue[];
  const per = (g: number): number => Math.round((f.advance(g) * 1000) / f.unitsPerEm);
  const [lo, hi] = [Math.min(A, B), Math.max(A, B)];
  expect(w).toEqual(hi === lo + 1 ? [lo, [per(lo), per(hi)]] : [lo, [per(lo)], hi, [per(hi)]]);
  const fontName = nameOf(get(desc!, 'FontName'))!;
  expect(fontName).toMatch(/^[A-Z]{6}\+Inter-Regular$/);
  expect(nameOf(get(t0!, 'BaseFont'))).toBe(fontName);
  expect(nameOf(get(cid!, 'BaseFont'))).toBe(fontName);
  expect((get(desc!, 'FontFile2') as PdfRef).num).toBe(103);
  expect((get(desc!, 'CIDSet') as PdfRef).num).toBe(105);
  // The font file: Flate, /Length1 the length of the TrueType data.
  const ttf = inflateSync((file as StreamBody).data);
  expect(get(file!, 'Length1')).toBe(ttf.length);
  expect(readCmap(readTables(new Uint8Array(ttf)).get('cmap')!)).toEqual(new Map([[0x41, A], [0x42, B]]));
  // ToUnicode: glyph id to UTF-16BE.
  const cmap = inflateSync((unicode as StreamBody).data).toString('latin1');
  expect(cmap).toContain(`<${A.toString(16).toUpperCase().padStart(4, '0')}> <0041>`);
  expect(cmap).toContain('2 beginbfchar');
  // CIDSet: a bit for every glyph id of the font file (all of the bundled font's), and none past them.
  const bits = (cidSet as StreamBody).data;
  const n = bundledFont().numGlyphs;
  const has = (g: number): boolean => (bits[g >> 3]! & (0x80 >> (g & 7))) !== 0;
  expect(bits.length).toBe(((n - 1) >> 3) + 1);
  for (let g = 0; g < bits.length * 8; g += 1) expect(has(g), String(g)).toBe(g < n);
});

test('font objects for the same glyphs are the same bytes', () => {
  const f = bundledFont();
  const used = new Map([...'Grüße…'].map((c) => [f.glyphOf(c.codePointAt(0)!)!, c.codePointAt(0)!] as [number, number]));
  const a = fontObjects(f, used, 7).objects.map((o) => ('data' in (o.value as object) ? Buffer.from((o.value as StreamBody).data).toString('hex') : ''));
  const b = fontObjects(f, used, 7).objects.map((o) => ('data' in (o.value as object) ? Buffer.from((o.value as StreamBody).data).toString('hex') : ''));
  expect(a).toEqual(b);
});

// Every whitelisted character drawn on one wide page comes back from every reader at hand, and pdffonts shows the
// font embedded, subset and with a ToUnicode map.
test('every whitelisted glyph extracts as its code point', { timeout: 60_000 }, async () => {
  let all = '';
  for (const [a, b] of WHITELIST) for (let c = a; c <= b; c += 1) all += String.fromCodePoint(c);
  const page = buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 3000 100] >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << >> >>' },
    ],
  });
  const { bytes } = await stamp(page, { text: all });
  // White space is left out of the comparison: readers turn U+00A0 into a space and join runs of spaces.
  const want = [...all].filter((c) => !/\s/u.test(c)).join('');
  for (const tool of availableReaders()) {
    const [got] = await extractText(tool, bytes);
    // pdf.js gives the micro sign U+00B5 as the Greek small mu U+03BC, its compatibility form; the others keep it.
    const expected = tool === 'pdfjs' ? want.replace('\u00B5', '\u03BC') : want;
    expect([...got].filter((c) => !/\s/u.test(c)).join(''), tool).toBe(expected);
  }
  if (availableReaders().includes('poppler')) {
    const fonts = runOn('pdffonts', (f) => [f], bytes);
    expect(fonts).toMatch(/Inter-Regular\s+CID TrueType\s+Identity-H\s+yes\s+yes\s+yes/);
  }
});

test('a soft hyphen is never drawn and never an error', () => {
  for (const mode of ['refuse', 'replace'] as const) {
    const s = shapeText('Rech\u00ADnung', bundledFont(), mode);
    expect(s.text).toBe('Rechnung');
    expect(s.replaced).toEqual([]);
  }
  expect(shapeText('\u00AD', bundledFont(), 'refuse').gids).toEqual([]);
});

test('DŽ (U+01C4) is drawn as D and Ž', () => {
  const f = bundledFont();
  const s = shapeText('\u01C4ep', f, 'refuse');
  expect(s.codePoints).toEqual([0x44, 0x17d, 0x65, 0x70]);
  expect(s.gids).toEqual([f.glyphOf(0x44), f.glyphOf(0x17d), f.glyphOf(0x65), f.glyphOf(0x70)]);
  expect(s.text).toBe('D\u017Dep');
});

test('ŉ (U+0149) has no glyph: refused, or drawn as "?"', () => {
  expect(() => shapeText('\u0149', bundledFont(), 'refuse')).toThrow(expect.objectContaining({ code: 'MISSING_GLYPH', details: { codePoint: 0x149 } }));
  const s = shapeText('a\u0149', bundledFont(), 'replace');
  expect(s.text).toBe('a?');
  expect(s.replaced).toEqual(['\u0149']);
});
