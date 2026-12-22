// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The code points the bundled stamp font has a glyph for: one list, read by the build script that reduces the font
// and by the tests. Basic Latin, Latin-1 Supplement and Latin Extended-A, except the two Inter has no glyph for
// (U+00AD soft hyphen, U+0149 ŉ); of Latin Extended-B the digraphs Dž to nj (U+01C5 to U+01CC; Inter has no
// U+01C4 DŽ); of Latin Extended Additional only capital sharp s (U+1E9E); and the punctuation – — ‘ ’ ‚ “ ” „ …
// and €. Inclusive ranges, sorted, not overlapping.

export const WHITELIST: readonly (readonly [number, number])[] = Object.freeze([
  [0x20, 0x7e],
  [0xa0, 0xac],
  [0xae, 0x148],
  [0x14a, 0x17f],
  [0x1c5, 0x1cc],
  [0x1e9e, 0x1e9e],
  [0x2013, 0x2014],
  [0x2018, 0x201a],
  [0x201c, 0x201e],
  [0x2026, 0x2026],
  [0x20ac, 0x20ac],
].map((r) => Object.freeze(r) as readonly [number, number]));

/** Whether `codePoint` is in the whitelist. */
export function whitelisted(codePoint: number): boolean {
  for (const [a, b] of WHITELIST) if (codePoint >= a && codePoint <= b) return true;
  return false;
}
