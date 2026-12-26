// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The orientation of a photo, from its EXIF block (a TIFF structure): nothing else is read. Only the first image file
// directory (IFD0) is looked at, the one that describes the main image; a thumbnail's (IFD1) orientation is not the
// photo's. Any defect means orientation 1, the image as stored: a missing orientation is no reason to refuse a photo.

import type { Work } from './work.ts';

/** How the stored image is to be turned or mirrored to show it upright (EXIF tag 0x0112). */
export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** Entries of IFD0 looked at; a directory that announces more is taken as broken. */
const MAX_ENTRIES = 256;
const ORIENTATION_TAG = 0x0112;
const SHORT = 3;

/** The orientation the TIFF structure `tiff` (an EXIF block after its `Exif\0\0`) gives in IFD0; 1 for any defect. */
export function exifOrientation(tiff: Uint8Array, work: Work): Orientation {
  if (tiff.length < 8) return 1;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!little && !big) return 1;
  const u16 = (at: number): number => (little ? tiff[at] | (tiff[at + 1] << 8) : (tiff[at] << 8) | tiff[at + 1]);
  const u32 = (at: number): number => (little ? (tiff[at] | (tiff[at + 1] << 8) | (tiff[at + 2] << 16)) + tiff[at + 3] * 0x1000000 : tiff[at] * 0x1000000 + ((tiff[at + 1] << 16) | (tiff[at + 2] << 8) | tiff[at + 3]));
  if (u16(2) !== 42) return 1;
  const ifd = u32(4);
  if (ifd < 8 || ifd + 2 > tiff.length) return 1;
  const count = u16(ifd);
  if (count > MAX_ENTRIES || ifd + 2 + 12 * count > tiff.length) return 1;
  for (let i = 0; i < count; i += 1) {
    if ((i & 63) === 0) work.checkpoint();
    const entry = ifd + 2 + 12 * i;
    if (u16(entry) !== ORIENTATION_TAG) continue;
    if (u16(entry + 2) !== SHORT || u32(entry + 4) !== 1) return 1;
    const value = u16(entry + 8);
    return value >= 1 && value <= 8 ? (value as Orientation) : 1;
  }
  return 1;
}
