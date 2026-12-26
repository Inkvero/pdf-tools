// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import type { ImageLimits, Limits, MergeLimits, StampLimits } from './types.ts';

export type PdfToolsErrorCode =
  /** The bytes are not a PDF: no `%PDF-` header in the first 1024 bytes. */
  | 'NOT_PDF'
  /** The file is a PDF but cannot be read completely: an object, a compressed stream or the page tree is broken. */
  | 'DAMAGED'
  /** The file needs a password to open, and none was given. */
  | 'ENCRYPTED'
  /** The password given does not open the file. */
  | 'WRONG_PASSWORD'
  /** The file is encrypted with certificates, or with a method this library does not read. */
  | 'UNSUPPORTED_SECURITY'
  /** A limit was reached; `details.limit` names it and `details.value` is the limit in force. */
  | 'LIMIT_EXCEEDED'
  /** The time limit (`limits.timeoutMs`) passed. */
  | 'TIMEOUT'
  /** The abort signal fired. */
  | 'ABORTED'
  /** The arguments are not valid; `details.path` names the one at fault. */
  | 'INVALID_ARGUMENT'
  /** An input of `merge` or of a merger's `add` holds something outside the form a merge accepts; `details.reason` says what, and for `merge` `details.input` names the input. */
  | 'NOT_MERGEABLE'
  /** The stamp text has a character the stamp's font has no glyph for; `details.codePoint` is the first one. */
  | 'MISSING_GLYPH'
  /** The input of `imageToPdf` is not a JPEG or PNG of the accepted kinds, or is broken; `details.reason` says which, from a fixed list of words. */
  | 'IMAGE_INVALID'
  /** A defect in this library or a dependency, not a problem with the input: please report it. */
  | 'INTERNAL';

/**
 * Extra context of an error. Never holds text taken from the file: only numbers and the fixed names below.
 */
export interface PdfToolsErrorDetails {
  /** The limit that was reached (`LIMIT_EXCEEDED`). */
  limit?: keyof Limits | keyof MergeLimits | keyof StampLimits | keyof ImageLimits;
  /** The limit in force (`LIMIT_EXCEEDED`, `TIMEOUT`). */
  value?: number;
  /** A byte offset in the file, where one helps (`DAMAGED`). */
  offset?: number;
  /** What was broken, not supported or not accepted (`DAMAGED`, `UNSUPPORTED_SECURITY`, `NOT_MERGEABLE`, `IMAGE_INVALID`), from a fixed list of words. */
  reason?: string;
  /** Which input of `merge` the error is about, counted from 0. */
  input?: number;
  /** The dictionary key refused (`NOT_MERGEABLE`), when it is one of the keys the library names; never a key taken from the file otherwise. */
  key?: string;
  /** The security handler revision (`ENCRYPTED`, `WRONG_PASSWORD`, `UNSUPPORTED_SECURITY`). */
  revision?: number;
  /** The option at fault (`INVALID_ARGUMENT`). */
  path?: string;
  /**
   * Present, and `true`, only on `DAMAGED` from `open` and `inspect` when the file does not end where a PDF ends
   * (as `Inspection.structure.truncated`): it was likely cut off. A hint, not a proof. Absent otherwise.
   */
  truncated?: true;
  /** The code point without a glyph (`MISSING_GLYPH`): of the stamp text as given, never of the file. */
  codePoint?: number;
  /** The page at fault, counted from 1 as `open()` counts the pages (`DAMAGED` from `stamp` for a page tree readers read differently). */
  page?: number;
}

/** The error thrown (as a rejection) for every problem this library reports. */
export class PdfToolsError extends Error {
  readonly code: PdfToolsErrorCode;
  readonly details: PdfToolsErrorDetails;

  constructor(code: PdfToolsErrorCode, message: string, details: PdfToolsErrorDetails = {}) {
    super(message);
    this.name = 'PdfToolsError';
    this.code = code;
    this.details = details;
  }
}

/** A `LIMIT_EXCEEDED` error for `limit`. */
export const limitError = (limit: keyof Limits | keyof MergeLimits | keyof StampLimits | keyof ImageLimits, value: number, what: string): PdfToolsError =>
  new PdfToolsError('LIMIT_EXCEEDED', `${what} (limit ${limit} = ${value})`, { limit, value });

/** A `NOT_MERGEABLE` error with a reason from a fixed list, and the key refused when the library names it. */
export const notMergeable = (reason: string, key?: string): PdfToolsError =>
  new PdfToolsError('NOT_MERGEABLE', `the file cannot be merged: ${reason}${key === undefined ? '' : ` (/${key})`}`, key === undefined ? { reason } : { reason, key });

/** A `DAMAGED` error with a reason from a fixed list. */
export const damaged = (reason: string, offset?: number): PdfToolsError =>
  new PdfToolsError('DAMAGED', `the file is damaged: ${reason}${offset === undefined ? '' : ` at byte ${offset}`}`, offset === undefined ? { reason } : { reason, offset });

/** A `PdfToolsError` as it is; anything else as `INTERNAL`. */
export function reported(error: unknown): PdfToolsError {
  if (error instanceof PdfToolsError) return error;
  // The message of an error from a dependency may hold text from the file; only its class name is kept.
  const reason = error instanceof Error ? error.constructor.name : typeof error;
  return new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason });
}

/**
 * Why an image is refused (`IMAGE_INVALID`): `format` (neither a JPEG nor a PNG), `jpeg-markers` (the JPEG's
 * structure is broken), `jpeg-kind` (a JPEG outside the accepted kinds), `png-chunks` (the PNG's chunks are broken or
 * out of order, or one is unknown and critical), `png-crc` (a chunk's checksum is wrong), `png-kind` (a colour type and
 * bit depth that PNG does not define, or an unknown method), `png-data` (the image data does not decode to the rows the
 * header announces).
 */
export type ImageInvalidReason = 'format' | 'jpeg-markers' | 'jpeg-kind' | 'png-chunks' | 'png-crc' | 'png-kind' | 'png-data';

/** An `IMAGE_INVALID` error with its reason. */
export const imageInvalid = (reason: ImageInvalidReason): PdfToolsError =>
  new PdfToolsError('IMAGE_INVALID', `the image cannot be used: ${reason}`, { reason });
