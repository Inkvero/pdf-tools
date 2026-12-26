// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The font stamp() draws with: the bundled subset of Inter (src/font/inter-data.ts), read once, and the shaping of a
// stamp text into its glyphs (one glyph per code point; the stamp does no kerning and no ligatures).

import { createHash } from 'node:crypto';
import { PdfToolsError } from '../errors.ts';
import { INTER_SHA256, INTER_TTF_BASE64 } from './inter-data.ts';
import { dataView, readCmap, readTables, table } from './sfnt.ts';

export interface BundledFont {
  readonly unitsPerEm: number;
  /** Ascender and descender (hhea), cap height (OS/2), in font units. */
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  /** xMin, yMin, xMax, yMax of all glyphs (head), in font units. */
  readonly bbox: readonly [number, number, number, number];
  readonly italicAngle: number;
  /** The vertical stem width for the font descriptor (the font does not state one; estimated from its weight). */
  readonly stemV: number;
  /** The glyph of a code point, or undefined when the font has none for it. */
  glyphOf(codePoint: number): number | undefined;
  /** The advance width of a glyph, in font units. */
  advance(gid: number): number;
}

/** What the subsetter reads besides the metrics. */
export interface FontData extends BundledFont {
  readonly bytes: Uint8Array;
  readonly tables: ReadonlyMap<string, Uint8Array>;
  readonly numGlyphs: number;
  /** Every mapped code point with its glyph, in code point order. */
  readonly cmap: ReadonlyMap<number, number>;
}

let cached: FontData | undefined;

/** The bundled font, read once. Its bytes are checked against their recorded SHA-256 first: `INTERNAL` if they differ. */
export function bundledFont(): FontData {
  if (cached) return cached;
  const bytes = new Uint8Array(Buffer.from(INTER_TTF_BASE64, 'base64'));
  if (createHash('sha256').update(bytes).digest('hex') !== INTER_SHA256) {
    throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'font' });
  }
  try {
    cached = readFont(bytes);
  } catch {
    throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'font' });
  }
  return cached;
}

function readFont(bytes: Uint8Array): FontData {
  const tables = readTables(bytes);
  const head = dataView(table(tables, 'head'));
  const hhea = dataView(table(tables, 'hhea'));
  const maxp = dataView(table(tables, 'maxp'));
  const hmtxBytes = table(tables, 'hmtx');
  const hmtx = dataView(hmtxBytes);
  const os2 = dataView(table(tables, 'OS/2'));
  const post = dataView(table(tables, 'post'));
  const cmap = readCmap(table(tables, 'cmap'));
  const unitsPerEm = head.getUint16(18);
  const bbox = [head.getInt16(36), head.getInt16(38), head.getInt16(40), head.getInt16(42)] as const;
  const numGlyphs = maxp.getUint16(4);
  const metrics = hhea.getUint16(34);
  const advances = new Uint16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g += 1) advances[g] = hmtx.getUint16(Math.min(g, metrics - 1) * 4);
  const capHeight = os2.getUint16(0) >= 2 ? os2.getInt16(88) : bbox[3];
  // italicAngle is a 16.16 fixed-point number.
  const italicAngle = post.getInt32(4) / 65536;
  // usWeightClass: the common estimate of the stem width from the weight, 50 + (weight / 65)^2 (about 74 for 400).
  const weight = os2.getUint16(4);
  const stemV = Math.round(50 + (weight / 65) ** 2);
  const sorted = new Map([...cmap].sort((a, b) => a[0] - b[0]));
  return {
    bytes,
    tables,
    numGlyphs,
    cmap: sorted,
    unitsPerEm,
    ascent: hhea.getInt16(4),
    descent: hhea.getInt16(6),
    capHeight,
    bbox,
    italicAngle,
    stemV,
    glyphOf: (codePoint) => cmap.get(codePoint),
    advance: (gid) => advances[gid] ?? 0,
  };
}

export interface ShapedText {
  /** The text as drawn (see `stampText`), with every character the font lacks replaced by "?" (with `replace`). */
  text: string;
  codePoints: number[];
  gids: number[];
  /** The characters drawn as "?", each once, in the order of first use. */
  replaced: string[];
}

const hex = (n: number): string => n.toString(16).toUpperCase().padStart(4, '0');

/**
 * The stamp text as it is drawn and checked: NFC, without soft hyphens (U+00AD, never drawn, never an error), and with
 * DŽ (U+01C4, which the font has no glyph for) as its compatibility decomposition D Ž. The one place stamp text enters.
 */
export function stampText(text: string): string {
  return text.normalize('NFC').replace(/\u00AD/g, '').replace(/\u01C4/g, 'D\u017D');
}

/**
 * The glyphs of `stampText(text)`. A code point without a glyph (a lone surrogate, a control character, a combining
 * mark left over after NFC, a script the font does not cover) is refused as `MISSING_GLYPH` with that code point, the
 * first one, or with `replace` drawn as "?" and listed in `replaced`. The text is at most 500 code points (checked
 * with the arguments), so the loop is bounded.
 */
export function shapeText(text: string, font: BundledFont, missingGlyph: 'refuse' | 'replace'): ShapedText {
  const nfc = stampText(text);
  const question = font.glyphOf(0x3f);
  if (question === undefined) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'font' });
  const out: ShapedText = { text: '', codePoints: [], gids: [], replaced: [] };
  for (const ch of nfc) {
    const cp = ch.codePointAt(0)!;
    const gid = font.glyphOf(cp);
    if (gid !== undefined) {
      out.text += ch;
      out.codePoints.push(cp);
      out.gids.push(gid);
      continue;
    }
    if (missingGlyph === 'refuse') {
      throw new PdfToolsError('MISSING_GLYPH', `the stamp's font has no glyph for U+${hex(cp)}`, { codePoint: cp });
    }
    if (!out.replaced.includes(ch)) out.replaced.push(ch);
    out.text += '?';
    out.codePoints.push(0x3f);
    out.gids.push(question);
  }
  return out;
}
