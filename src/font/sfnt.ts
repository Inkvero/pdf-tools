// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Reading the tables of a TrueType font. Only for the font this package bundles, which is fixed at build time and
// checked by its SHA-256 before it is read: the reads are not hardened against hostile fonts. A font that is not
// as expected fails with an exception, which the caller reports as INTERNAL.

/** The tables of a TrueType font, by tag, each a view of the font's bytes. */
export function readTables(font: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const version = view.getUint32(0);
  if (version !== 0x00010000) throw new Error('not a TrueType font');
  const count = view.getUint16(4);
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < count; i += 1) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(font[at]!, font[at + 1]!, font[at + 2]!, font[at + 3]!);
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > font.length) throw new Error(`table ${tag} past the end of the font`);
    tables.set(tag, font.subarray(offset, offset + length));
  }
  return tables;
}

export const dataView = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** The table `tag`, which the font must have. */
export function table(tables: ReadonlyMap<string, Uint8Array>, tag: string): Uint8Array {
  const t = tables.get(tag);
  if (!t) throw new Error(`the font has no ${tag} table`);
  return t;
}

/**
 * The font's map from Unicode code points to glyph ids (glyph 0 left out): from a Windows Unicode subtable of
 * format 12 (full repertoire) if there is one, else of format 4 (BMP), else a Unicode-platform one of either format.
 */
export function readCmap(cmap: Uint8Array): Map<number, number> {
  const v = dataView(cmap);
  const n = v.getUint16(2);
  const subtables: { platform: number; encoding: number; format: number; offset: number }[] = [];
  for (let i = 0; i < n; i += 1) {
    const offset = v.getUint32(4 + i * 8 + 4);
    subtables.push({ platform: v.getUint16(4 + i * 8), encoding: v.getUint16(4 + i * 8 + 2), format: v.getUint16(offset), offset });
  }
  const rank = (s: (typeof subtables)[number]): number => {
    if (s.format !== 4 && s.format !== 12) return -1;
    if (s.platform === 3 && s.encoding === 10 && s.format === 12) return 4;
    if (s.platform === 3 && s.encoding === 1) return 3;
    if (s.platform === 0 && s.format === 12) return 2;
    if (s.platform === 0) return 1;
    return -1;
  };
  const best = subtables.filter((s) => rank(s) >= 0).sort((a, b) => rank(b) - rank(a))[0];
  if (!best) throw new Error('the font has no Unicode cmap subtable of format 4 or 12');
  const map = new Map<number, number>();
  const o = best.offset;
  if (best.format === 12) {
    const groups = v.getUint32(o + 12);
    for (let g = 0; g < groups; g += 1) {
      const at = o + 16 + g * 12;
      const start = v.getUint32(at);
      const end = v.getUint32(at + 4);
      const glyph = v.getUint32(at + 8);
      for (let c = start; c <= end; c += 1) if (glyph + (c - start) !== 0) map.set(c, glyph + (c - start));
    }
    return map;
  }
  const segX2 = v.getUint16(o + 6);
  const ends = o + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const ranges = deltas + segX2;
  for (let s = 0; s < segX2; s += 2) {
    const end = v.getUint16(ends + s);
    const start = v.getUint16(starts + s);
    const delta = v.getInt16(deltas + s);
    const rangeOffset = v.getUint16(ranges + s);
    for (let c = start; c <= end && c !== 0xffff; c += 1) {
      let glyph: number;
      if (rangeOffset === 0) glyph = (c + delta) & 0xffff;
      else {
        const g = v.getUint16(ranges + s + rangeOffset + (c - start) * 2);
        glyph = g === 0 ? 0 : (g + delta) & 0xffff;
      }
      if (glyph !== 0) map.set(c, glyph);
    }
  }
  return map;
}
