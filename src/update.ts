// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The objects an incremental update adds to a file.

import type { PdfDict, PdfValue } from './values.ts';

/** A stream to write: its dictionary (without /Length, which the writer adds) and its data, encoded, not encrypted. */
export interface StreamBody {
  dict: PdfDict;
  data: Uint8Array;
}

/** An object to write; strings in it are held as plain bytes (the writer encrypts them for an encrypted file). */
export interface NewObject {
  num: number;
  gen: number;
  value: PdfValue | StreamBody;
}
