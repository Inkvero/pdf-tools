// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Images for the imageToPdf tests, every one built here. JPEG files that a reader decodes are made with sharp (a
// development dependency); JPEG files whose structure is what is tested (markers, frame headers, EXIF and Adobe
// segments) are written byte by byte, with a token of entropy-coded data that no test decodes.

import sharp from 'sharp';
import type { Orientation } from '../../src/exif.ts';

const bytesOf = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u16be = (n: number): number[] => [(n >> 8) & 255, n & 255];

/** A marker segment: `FF`, the marker, the length (2 + body), the body. */
export const segment = (marker: number, body: number[]): number[] => [0xff, marker, ...u16be(body.length + 2), ...body];

// ---- EXIF ----

export interface TiffEntry {
  tag: number;
  type: number;
  count: number;
  /** The value, in the first bytes of the 4-byte value field. */
  value: number;
}

/** A TIFF structure as an EXIF block holds it: IFD0 with `ifd0`, then IFD1 with `ifd1` when given. */
export function tiff(order: 'II' | 'MM', ifd0: TiffEntry[], ifd1?: TiffEntry[]): number[] {
  const le = order === 'II';
  const u16 = (n: number): number[] => (le ? [n & 255, (n >> 8) & 255] : u16be(n));
  const u32 = (n: number): number[] => (le ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255] : [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  const ifd = (entries: TiffEntry[], next: number): number[] => [
    ...u16(entries.length),
    ...entries.flatMap((e) => [...u16(e.tag), ...u16(e.type), ...u32(e.count), ...(e.type === 3 ? [...u16(e.value), 0, 0] : u32(e.value))]),
    ...u32(next),
  ];
  const first = 8;
  const second = first + 2 + 12 * ifd0.length + 4;
  return [...bytesOf(order), ...u16(42), ...u32(first), ...ifd(ifd0, ifd1 ? second : 0), ...(ifd1 ? ifd(ifd1, 0) : [])];
}

export const orientationEntry = (value: number): TiffEntry => ({ tag: 0x0112, type: 3, count: 1, value });

/** An APP1 segment holding an EXIF block. */
export const exifSegment = (block: number[]): number[] => segment(0xe1, [...bytesOf('Exif\0\0'), ...block]);

/** An APP14 Adobe segment with colour transform `transform`. */
export const adobeSegment = (transform: number): number[] => segment(0xee, [...bytesOf('Adobe'), 0, 100, 0, 0, 0, 0, transform]);

// ---- JPEG structure ----

export interface SkeletonOptions {
  width?: number;
  height?: number;
  components?: number;
  precision?: number;
  /** The frame header's marker. Default SOF0 (0xc0). */
  sof?: number;
  /** The frame header's length as written, when it is to be wrong. */
  sofLength?: number;
  /** Segments before the frame header (APPn, COM). */
  before?: number[][];
  /** Leave out the scan. */
  noSos?: boolean;
  /** Leave out the end-of-image marker. */
  noEoi?: boolean;
  /** Only the start of image and the frame header. */
  sofOnly?: boolean;
}

/**
 * A JPEG with the markers of a real one (SOI, segments, DQT, SOF, DHT, SOS, entropy-coded bytes with a stuffed zero
 * and a restart marker, EOI) and data no decoder is asked to decode.
 */
export function jpegSkeleton(o: SkeletonOptions = {}): Uint8Array {
  const width = o.width ?? 64;
  const height = o.height ?? 48;
  const nc = o.components ?? 3;
  const sofBody = [o.precision ?? 8, ...u16be(height), ...u16be(width), nc, ...Array.from({ length: nc }, (_, i) => [i + 1, 0x11, 0]).flat()];
  const sof = o.sofLength === undefined ? segment(o.sof ?? 0xc0, sofBody) : [0xff, o.sof ?? 0xc0, ...u16be(o.sofLength), ...sofBody];
  const out: number[] = [0xff, 0xd8, ...(o.before ?? []).flat()];
  if (o.sofOnly) return new Uint8Array([...out, ...sof]);
  out.push(...segment(0xdb, [0, ...new Array<number>(64).fill(1)]), ...sof);
  out.push(...segment(0xc4, [0x00, ...new Array<number>(16).fill(0)]));
  if (!o.noSos) out.push(...segment(0xda, [nc, ...Array.from({ length: nc }, (_, i) => [i + 1, 0]).flat(), 0, 63, 0]), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56);
  if (!o.noEoi) out.push(0xff, 0xd9);
  return new Uint8Array(out);
}

// ---- JPEG files a reader decodes ----

/**
 * Pixels of `w` by `h` whose colour tells where each one is: red grows from left to right, green from top to bottom,
 * blue is fixed (slopes of about one level a pixel, so that a drawing a fraction of a pixel off differs little).
 */
export function gradient(w: number, h: number): Uint8Array {
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = 3 * (y * w + x);
      px[i] = Math.round(40 + (x * 150) / Math.max(1, w - 1));
      px[i + 1] = Math.round(40 + (y * 150) / Math.max(1, h - 1));
      px[i + 2] = 110;
    }
  }
  return px;
}

export type JpegKind = 'baseline' | 'progressive' | 'gray';

/** A JPEG of the gradient, stored `w` by `h`, with EXIF orientation `orientation` (1: none written). */
export async function jpeg(kind: JpegKind, orientation: Orientation, w = 128, h = 96): Promise<Uint8Array> {
  let image = sharp(gradient(w, h), { raw: { width: w, height: h, channels: 3 } });
  if (kind === 'gray') image = image.toColourspace('b-w');
  image = image.jpeg({ quality: 95, progressive: kind === 'progressive', chromaSubsampling: '4:4:4' });
  if (orientation !== 1) image = image.withMetadata({ orientation });
  return new Uint8Array(await image.toBuffer());
}

/** An image file decoded and shown upright (its EXIF orientation applied), as RGB. */
export async function decodedUpright(file: Uint8Array): Promise<{ width: number; height: number; rgb: Uint8Array }> {
  const { data, info } = await sharp(file).rotate().removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, rgb: new Uint8Array(data) };
}
