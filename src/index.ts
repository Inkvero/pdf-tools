// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { analyse, type Analysis } from './document.ts';
import { PdfToolsError } from './errors.ts';
import { DEFAULT_LIMITS, readArguments } from './options.ts';
import type { EmbeddedFiles, Inspection, Limits, Metadata, OpenOptions, PdfDoc } from './types.ts';
import { drive, Work } from './work.ts';

export { PdfToolsError } from './errors.ts';
export type { PdfToolsErrorCode, PdfToolsErrorDetails } from './errors.ts';
export type {
  ActiveCounts,
  ActiveKind,
  EInvoiceClaim,
  EmbeddedFile,
  EmbeddedFiles,
  InfoField,
  Inspection,
  Limits,
  Metadata,
  OpenOptions,
  PageSize,
  PdfDoc,
  XmlCheck,
} from './types.ts';

/** The default limits, for untrusted uploads of up to 20 MB. */
export const defaultLimits: Readonly<Limits> = DEFAULT_LIMITS;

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
    if (error instanceof PdfToolsError) throw error;
    // The message of an error from a dependency may hold text from the file; only its class name is kept.
    const reason = error instanceof Error ? error.constructor.name : typeof error;
    throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason });
  }
}

/** `open(bytes, options)`, then `inspect()`. */
export async function inspect(bytes: Uint8Array, options?: OpenOptions): Promise<Inspection> {
  return (await open(bytes, options)).inspect();
}
