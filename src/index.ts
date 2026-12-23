// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { analyse, endsAsPdf, type Analysis } from './document.ts';
import { PdfToolsError, reported } from './errors.ts';
import { imagePdf } from './image.ts';
import { DEFAULT_IMAGE_LIMITS, DEFAULT_LIMITS, DEFAULT_MERGE_LIMITS, DEFAULT_STAMP_LIMITS, readArguments, readImageArguments, readPageImageArguments, readStampArguments } from './options.ts';
import { readImagePage } from './page-image.ts';
import { stampSteps } from './stamp.ts';
import type { EmbeddedFiles, ImageLimits, ImageToPdfOptions, Inspection, Limits, MergeLimits, Metadata, OpenOptions, PageImage, PageImageOptions, PdfDoc, StampLimits, StampOptions, StampResult } from './types.ts';
import { drive, Work } from './work.ts';

export { PdfToolsError } from './errors.ts';
export { createMerger, merge } from './merge.ts';
export type { PdfToolsErrorCode, PdfToolsErrorDetails } from './errors.ts';
export type {
  ActiveCounts,
  ActiveKind,
  EInvoiceClaim,
  EmbeddedFile,
  EmbeddedFiles,
  ImageLimits,
  ImageToPdfOptions,
  InfoField,
  Inspection,
  Limits,
  MergeClaim,
  MergeDrop,
  MergeDropKind,
  MergeDropReason,
  MergeInputReport,
  MergeLimits,
  MergePdfaReason,
  Merger,
  MergeOptions,
  MergeReport,
  MergeResult,
  Metadata,
  OpenOptions,
  PageImage,
  PageImageDetail,
  PageImageMaskFilter,
  PageImageOptions,
  PageImageRefusal,
  PageSize,
  PdfDoc,
  StampLimits,
  StampOptions,
  StampPosition,
  StampReport,
  StampResult,
  XmlCheck,
} from './types.ts';

/** The default limits, for untrusted uploads of up to 20 MB. */
export const defaultLimits: Readonly<Limits> = DEFAULT_LIMITS;

/** The default limits of a merged file (`merge`, `createMerger`). A frozen object. */
export const defaultMergeLimits: Readonly<MergeLimits> = DEFAULT_MERGE_LIMITS;

/** The default limits of `stamp`: those of reading, with `maxPages` 10 000, and `maxAddedBytes`. A frozen object. */
export const defaultStampLimits: Readonly<Limits & StampLimits> = DEFAULT_STAMP_LIMITS;

class OpenedDoc implements PdfDoc {
  readonly #analysis: Analysis;
  readonly pageCount: number;
  constructor(analysis: Analysis) {
    this.#analysis = analysis;
    this.pageCount = analysis.inspection.pages;
  }
  inspect(): Inspection {
    return structuredClone(this.#analysis.inspection);
  }
  readMetadata(): Metadata {
    // A copy of every object (`info` and `eInvoice` hold only strings and nulls); the strings are shared, so that
    // a long text is held once, not once more for each call.
    const { info, xmp, eInvoice } = this.#analysis.metadata;
    return { info: { ...info }, xmp, eInvoice: eInvoice && { ...eInvoice } };
  }
  readEmbeddedFiles(): EmbeddedFiles {
    // A copy of every object; the strings are shared, so that a name used by many files costs once.
    const { files, complete } = this.#analysis.embeddedFiles;
    return {
      files: files.map((f) => ({ ...f, xml: f.xml && { ...f.xml, root: f.xml.root && { ...f.xml.root } } })),
      complete,
    };
  }
}

/**
 * Opens a PDF under the limits and reads everything `inspect`, `readMetadata` and `readEmbeddedFiles` report. Rejects with
 * `PdfToolsError` for every problem; anything that cannot be read within the limits is an error, never an
 * empty report.
 */
export async function open(bytes: Uint8Array, options?: OpenOptions): Promise<PdfDoc> {
  const snapshot = readArguments(bytes, options);
  const work = new Work(snapshot.limits, snapshot.signal);
  try {
    work.checkpoint();
    return new OpenedDoc(await drive(analyse(snapshot, work), work));
  } catch (error) {
    const failure = reported(error);
    // A damaged file that does not end as a PDF ends was likely cut off; the caller can ask for it again.
    if (failure.code === 'DAMAGED' && !endsAsPdf(snapshot.bytes)) {
      throw new PdfToolsError(failure.code, failure.message, { ...failure.details, truncated: true });
    }
    throw failure;
  }
}

/** `open(bytes, options)`, then `inspect()`. */
export async function inspect(bytes: Uint8Array, options?: OpenOptions): Promise<Inspection> {
  return (await open(bytes, options)).inspect();
}

/**
 * Says whether a page (the first by default) is exactly one full-page `/DCTDecode` image, optionally with one
 * stencil mask painted over it, and if so returns the image stream's bytes as stored, not decoded. A page of any
 * other form is `{ ok: false, reason }`, never an error; damage, limits, the time limit, an abort and bad
 * arguments reject with `PdfToolsError` as for `open`. The page's content is read within fixed caps; the image is
 * never decoded.
 */
export async function readPageImage(bytes: Uint8Array, options?: PageImageOptions): Promise<PageImage> {
  const snapshot = readPageImageArguments(bytes, options);
  const work = new Work(snapshot.limits, snapshot.signal);
  try {
    work.checkpoint();
    return await drive(readImagePage(snapshot, work), work);
  } catch (error) {
    throw reported(error);
  }
}

/**
 * Draws a short text (one to three lines) on every page and returns the file with an incremental update after its own bytes: each page
 * gets a new version whose contents are the original's, wrapped, followed by the stamp. A file the reading had to
 * repair is written again whole after its own bytes. Rejects with `PdfToolsError` as `open` does, and with
 * `MISSING_GLYPH` for a character the bundled font cannot draw (unless `missingGlyph: 'replace'`).
 */
export async function stamp(bytes: Uint8Array, options: StampOptions): Promise<StampResult> {
  const snapshot = readStampArguments(bytes, options);
  const work = new Work(snapshot.limits, snapshot.signal);
  try {
    work.checkpoint();
    return await drive(stampSteps(snapshot, work), work);
  } catch (error) {
    throw reported(error);
  }
}

/** The default limits of `imageToPdf`. A frozen object. */
export const defaultImageLimits: Readonly<ImageLimits> = DEFAULT_IMAGE_LIMITS;

/**
 * Lays a JPEG or PNG on one page (A4 portrait by default) and returns the PDF: upright as its EXIF orientation says,
 * one point per pixel, scaled down to fit inside the margins and never up, centred across the page and at its top. A
 * JPEG is passed through as it is stored. Rejects with `IMAGE_INVALID` for anything else or a broken image,
 * `LIMIT_EXCEEDED` for an image beyond the limits, and `TIMEOUT`, `ABORTED` and `INVALID_ARGUMENT` as the other calls.
 */
export async function imageToPdf(bytes: Uint8Array, options?: ImageToPdfOptions): Promise<Uint8Array> {
  const snapshot = readImageArguments(bytes, options);
  const work = new Work({ ...DEFAULT_LIMITS, timeoutMs: snapshot.limits.timeoutMs }, snapshot.signal);
  try {
    work.checkpoint();
    const pdf = await imagePdf(snapshot, work);
    work.abortpoint();
    return pdf;
  } catch (error) {
    throw reported(error);
  }
}
