// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bundledFont } from '../src/font/font.ts';
import { INTER_SHA256, INTER_TTF_BASE64, INTER_VERSION } from '../src/font/inter-data.ts';
import { readTables } from '../src/font/sfnt.ts';
import { WHITELIST } from '../src/font/whitelist.ts';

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
