// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// imageToPdf(): a JPEG or PNG laid on one page. The image is shown upright as its EXIF orientation says, in its
// displayed size at one point per pixel, scaled down to fit inside the margins (never up), centred across the page
// and at its top. The file: a header, objects 1 catalog, 2 page tree, 3 page, 4 contents, 5 image (6 its soft mask
// when it has one), a cross-reference table and a trailer. No /Info, no /ID, no date: the same input and options give
// the same bytes.

import { imageInvalid } from './errors.ts';
import type { Orientation } from './exif.ts';
import { looksLikeJpeg, readJpeg, type JpegInfo } from './jpeg.ts';
import type { ImageSnapshot } from './options.ts';
import { readPng } from './png.ts';
import { ByteWriter, numberText, writeStreamDict, type RefWriter } from './serialise.ts';
import type { StreamBody } from './update.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from './values.ts';
import { drive, type Work } from './work.ts';

/** An image ready to be written: its pixel size as stored, its orientation, its stream and its soft mask's. */
export interface PreparedImage {
  width: number;
  height: number;
  orientation: Orientation;
  /** The image XObject's entries besides /Type, /Subtype, /Width, /Height, /SMask and /Length, and its data. */
  image: StreamBody;
  smask: StreamBody | undefined;
}

/** Where the image goes: the matrix that maps its unit square onto the page, and the box it fills there. */
export interface Placement {
  matrix: [number, number, number, number, number, number];
  box: { x: number; y: number; w: number; h: number };
}

/** A number rounded to 4 places, as written in the content. */
const r4 = (n: number): number => {
  const r = Math.round(n * 10_000) / 10_000;
  return r === 0 ? 0 : r;
};

/**
 * The placement of an image of `width` by `height` pixels as stored, shown with `orientation`, on a page of `page`
 * points with `margin` points free at each edge.
 */
export function placement(width: number, height: number, orientation: Orientation, page: readonly [number, number], margin: number): Placement {
  const turned = orientation >= 5;
  const shownW = turned ? height : width;
  const shownH = turned ? width : height;
  const [pw, ph] = page;
  const scale = Math.min(1, (pw - 2 * margin) / shownW, (ph - 2 * margin) / shownH);
  const w = r4(shownW * scale);
  const h = r4(shownH * scale);
  const x = r4((pw - w) / 2);
  const y = r4(ph - margin - h);
  // The image's unit square: (0, 0) is the bottom left of the stored image, its first row is at the top.
  const matrices: Record<Orientation, Placement['matrix']> = {
    1: [w, 0, 0, h, x, y],
    2: [-w, 0, 0, h, x + w, y],
    3: [-w, 0, 0, -h, x + w, y + h],
    4: [w, 0, 0, -h, x, y + h],
    5: [0, -h, -w, 0, x + w, y + h],
    6: [0, -h, w, 0, x, y + h],
    7: [0, h, w, 0, x, y],
    8: [0, h, -w, 0, x + w, y],
  };
  return { matrix: matrices[orientation].map(r4) as Placement['matrix'], box: { x, y, w, h } };
}

const name = (n: string): PdfName => new PdfName(n);

/** The image stream of a JPEG: passed through as `/DCTDecode`, with the colour space its components give. */
export function jpegImage(info: JpegInfo): PreparedImage {
  const entries: [string, PdfValue][] = [
    ['ColorSpace', name(info.components === 1 ? 'DeviceGray' : info.components === 3 ? 'DeviceRGB' : 'DeviceCMYK')],
    ['BitsPerComponent', 8],
    ['Filter', name('DCTDecode')],
  ];
  // An Adobe CMYK JPEG holds its inks inverted; an Adobe RGB JPEG with transform 0 holds RGB, not YCbCr.
  if (info.components === 4 && info.adobeTransform !== undefined) entries.push(['Decode', [1, 0, 1, 0, 1, 0, 1, 0]]);
  if (info.components === 3 && info.adobeTransform === 0) entries.push(['DecodeParms', new PdfDict([['ColorTransform', 0]])]);
  return { width: info.width, height: info.height, orientation: info.orientation, image: { dict: new PdfDict(entries), data: info.data }, smask: undefined };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const looksLikePng = (b: Uint8Array): boolean => b.length >= 8 && PNG_SIGNATURE.every((c, i) => b[i] === c);

/** The image of the input, checked; `IMAGE_INVALID` with `format` for anything but a JPEG or a PNG. */
async function prepare(snapshot: ImageSnapshot, work: Work): Promise<PreparedImage> {
  const { bytes, limits } = snapshot;
  if (looksLikeJpeg(bytes)) return jpegImage(await drive(readJpeg(bytes, limits, work), work));
  if (looksLikePng(bytes)) return readPng(bytes, limits, work);
  throw imageInvalid('format');
}

const refText: RefWriter = (w, ref) => w.text(`${ref.num} ${ref.gen} R`);

/** The one-page PDF of `prepared` on the page and margin of `snapshot`. */
export function writeImagePdf(prepared: PreparedImage, page: readonly [number, number], margin: number): Uint8Array {
  const { matrix } = placement(prepared.width, prepared.height, prepared.orientation, page, margin);
  const w = new ByteWriter(prepared.image.data.length + (prepared.smask?.data.length ?? 0) + 2048);
  const offsets: number[] = [];
  w.text('%PDF-1.7\n%');
  w.raw(new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3]));
  w.text('\n');
  const object = (num: number, body: string): void => {
    offsets[num] = w.length;
    w.text(`${num} 0 obj\n${body}\nendobj\n`);
  };
  const stream = (num: number, dict: PdfDict, data: Uint8Array): void => {
    offsets[num] = w.length;
    w.text(`${num} 0 obj\n`);
    writeStreamDict(w, dict, data.length, refText);
    w.text('\nstream\n');
    w.raw(data);
    w.text('\nendstream\nendobj\n');
  };
  const n = (v: number): string => numberText(v);
  object(1, '<</Type/Catalog/Pages 2 0 R>>');
  object(2, '<</Type/Pages/Kids[3 0 R]/Count 1>>');
  object(3, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${n(page[0])} ${n(page[1])}]/Resources<</XObject<</Im0 5 0 R>>>>/Contents 4 0 R>>`);
  const content = new TextEncoder().encode(`q ${matrix.map(n).join(' ')} cm /Im0 Do Q\n`);
  stream(4, new PdfDict([]), content);
  const head: [string, PdfValue][] = [
    ['Type', name('XObject')],
    ['Subtype', name('Image')],
    ['Width', prepared.width],
    ['Height', prepared.height],
  ];
  const smaskEntry: [string, PdfValue][] = prepared.smask ? [['SMask', new PdfRef(6, 0)]] : [];
  stream(5, new PdfDict([...head, ...prepared.image.dict.entries, ...smaskEntry]), prepared.image.data);
  if (prepared.smask) stream(6, new PdfDict([...head, ...prepared.smask.dict.entries]), prepared.smask.data);
  const size = prepared.smask ? 7 : 6;
  const xref = w.length;
  w.text(`xref\n0 ${size}\n0000000000 65535 f\r\n`);
  for (let i = 1; i < size; i += 1) w.text(`${String(offsets[i]).padStart(10, '0')} 00000 n\r\n`);
  w.text(`trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
  return w.copy();
}

export async function imagePdf(snapshot: ImageSnapshot, work: Work): Promise<Uint8Array> {
  const prepared = await prepare(snapshot, work);
  work.checkpoint();
  return writeImagePdf(prepared, snapshot.page, snapshot.margin);
}
