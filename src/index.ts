// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { PdfToolsError } from './errors.ts';
import type { Inspection, Limits, OpenOptions, PdfDoc } from './types.ts';

export { PdfToolsError } from './errors.ts';
export type { PdfToolsErrorCode, PdfToolsErrorDetails } from './errors.ts';
export type { ActiveCounts, ActiveKind, InfoField, Inspection, Limits, Metadata, OpenOptions, PageSize, PdfDoc } from './types.ts';

/** The default limits. */
export const defaultLimits: Readonly<Limits> = Object.freeze({
  maxBytes: 20_000_000,
  maxPages: 2_000,
  maxObjects: 500_000,
  maxValues: 5_000_000,
  maxInflateBytes: 200_000_000,
  maxStreamBytes: 50_000_000,
  maxDepth: 64,
  timeoutMs: 10_000,
});

export async function open(_bytes: Uint8Array, _options?: OpenOptions): Promise<PdfDoc> {
  throw new PdfToolsError('INTERNAL', 'not implemented');
}

export async function inspect(bytes: Uint8Array, options?: OpenOptions): Promise<Inspection> {
  return (await open(bytes, options)).inspect();
}
