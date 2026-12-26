// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A JPEG checked for passing through to a PDF as it is (`/DCTDecode`): its markers are walked by their lengths and
// its entropy-coded data scanned to the end of the image, without decoding a pixel. The accepted form, decided before
// any code: baseline (SOF0) or progressive (SOF2) Huffman coding, 8 bits, 1, 3 or 4 components, exactly one frame
// header before the first scan, and an end of image. Anything else is `IMAGE_INVALID`: `jpeg-kind` for a kind outside
// this form (arithmetic coding, 12 bits, lossless, hierarchical, 2 components), `jpeg-markers` for a broken structure.
// The sides and the pixel count are checked against the limits as soon as the frame header is read.

import { imageInvalid, limitError } from './errors.ts';
import { exifOrientation, type Orientation } from './exif.ts';
import type { ImageLimits } from './types.ts';
import type { Work } from './work.ts';

export interface JpegInfo {
  width: number;
  height: number;
  components: 1 | 3 | 4;
  progressive: boolean;
  /** The colour transform of the first Adobe APP14 segment, when there is one. */
  adobeTransform: number | undefined;
  orientation: Orientation;
  /** The file up to and with its end-of-image marker (what follows it is dropped). */
  data: Uint8Array;
}

/** Entropy-coded bytes scanned between two checks of the time limit and the abort, each followed by a step. */
const SCAN_STEP = 64 * 1024;

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const SOF0 = 0xc0;
const SOF2 = 0xc2;
const DHT = 0xc4;
const DQT = 0xdb;
const DRI = 0xdd;
const COM = 0xfe;
const APP1 = 0xe1;
const APP14 = 0xee;

/** Frame headers of the kinds not accepted: extended, lossless, hierarchical and arithmetic-coded frames, and DAC. */
const OTHER_FRAMES = new Set([0xc1, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf]);

const isApp = (m: number): boolean => m >= 0xe0 && m <= 0xef;
const startsWith = (b: Uint8Array, at: number, text: string): boolean => {
  if (at + text.length > b.length) return false;
  for (let i = 0; i < text.length; i += 1) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

/** Whether the bytes start as a JPEG does (`FF D8 FF`). */
export const looksLikeJpeg = (b: Uint8Array): boolean => b.length >= 3 && b[0] === 0xff && b[1] === SOI && b[2] === 0xff;

export function* readJpeg(bytes: Uint8Array, limits: ImageLimits, work: Work): Generator<void, JpegInfo, void> {
  const n = bytes.length;
  if (!looksLikeJpeg(bytes)) throw imageInvalid('format');
  let frame: { width: number; height: number; components: 1 | 3 | 4; progressive: boolean } | undefined;
  let adobeTransform: number | undefined;
  let orientation: Orientation = 1;
  let exifSeen = false;
  let scans = 0;
  let at = 2;
  let segments = 0;
  for (;;) {
    if ((++segments & 255) === 0) {
      work.checkpoint();
      yield;
    }
    if (at >= n || bytes[at] !== 0xff) throw imageInvalid('jpeg-markers');
    // Fill bytes before a marker, with a step as in the scan data.
    let filled = 0;
    while (at < n && bytes[at] === 0xff) {
      at += 1;
      if (++filled >= SCAN_STEP) {
        filled = 0;
        work.checkpoint();
        yield;
      }
    }
    if (at >= n) throw imageInvalid('jpeg-markers');
    const marker = bytes[at];
    at += 1;
    if (marker === EOI) {
      if (scans === 0) throw imageInvalid('jpeg-markers');
      return { ...frame!, adobeTransform, orientation, data: bytes.slice(0, at) };
    }
    if (marker === 0x00 || marker === SOI || (marker >= 0xd0 && marker <= 0xd7)) throw imageInvalid('jpeg-markers');
    if (marker === 0x01) continue; // TEM: no length
    if (at + 2 > n) throw imageInvalid('jpeg-markers');
    const length = (bytes[at] << 8) | bytes[at + 1];
    if (length < 2 || at + length > n) throw imageInvalid('jpeg-markers');
    const body = at + 2;
    const end = at + length;
    if (OTHER_FRAMES.has(marker)) throw imageInvalid('jpeg-kind');
    if (marker === SOF0 || marker === SOF2) {
      if (frame || scans > 0) throw imageInvalid('jpeg-markers');
      if (length < 8) throw imageInvalid('jpeg-markers');
      const precision = bytes[body];
      const height = (bytes[body + 1] << 8) | bytes[body + 2];
      const width = (bytes[body + 3] << 8) | bytes[body + 4];
      const components = bytes[body + 5];
      if (length !== 8 + 3 * components) throw imageInvalid('jpeg-markers');
      if (precision !== 8 || (components !== 1 && components !== 3 && components !== 4)) throw imageInvalid('jpeg-kind');
      if (width === 0 || height === 0) throw imageInvalid('jpeg-markers');
      if (width > limits.maxWidth) throw limitError('maxWidth', limits.maxWidth, 'the image is wider than allowed');
      if (height > limits.maxHeight) throw limitError('maxHeight', limits.maxHeight, 'the image is higher than allowed');
      if (width * height > limits.maxPixels) throw limitError('maxPixels', limits.maxPixels, 'the image has more pixels than allowed');
      frame = { width, height, components, progressive: marker === SOF2 };
    } else if (marker === APP1) {
      if (!exifSeen && startsWith(bytes, body, 'Exif\0\0')) {
        exifSeen = true;
        orientation = exifOrientation(bytes.subarray(body + 6, end), work);
      }
    } else if (marker === APP14) {
      if (adobeTransform === undefined && length >= 2 + 12 && startsWith(bytes, body, 'Adobe')) adobeTransform = bytes[body + 11];
    } else if (marker === SOS) {
      if (!frame) throw imageInvalid('jpeg-markers');
      scans += 1;
      at = end;
      // The entropy-coded data: up to the next marker that is not a stuffed zero, a restart or a fill byte.
      let scanned = 0;
      for (;;) {
        if (at + 1 >= n) throw imageInvalid('jpeg-markers');
        if (bytes[at] === 0xff) {
          const next = bytes[at + 1];
          if (next !== 0x00 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) break;
          at += next === 0xff ? 1 : 2;
        } else at += 1;
        if (++scanned >= SCAN_STEP) {
          scanned = 0;
          work.checkpoint();
          yield;
        }
      }
      continue;
    } else if (!(marker === DHT || marker === DQT || marker === DRI || marker === COM || isApp(marker))) {
      // DNL, the reserved and extension markers: not in the accepted form.
      throw imageInvalid('jpeg-markers');
    }
    at = end;
  }
}
