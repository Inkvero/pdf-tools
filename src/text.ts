// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Text strings of the file (metadata, file names): decrypted with the object that holds them, then decoded.

import { decryptString } from './crypt.ts';
import type { Definition, Reader } from './reader.ts';
import type { PdfString } from './values.ts';

/** PDFDocEncoding bytes 0x18 to 0x1f and 0x80 to 0xad that differ from Latin-1. */
const PDFDOC: Record<number, string> = {
  0x18: '˘', 0x19: 'ˇ', 0x1a: 'ˆ', 0x1b: '˙', 0x1c: '˝', 0x1d: '˛', 0x1e: '˚', 0x1f: '˜',
  0x80: '•', 0x81: '†', 0x82: '‡', 0x83: '…', 0x84: '—', 0x85: '–', 0x86: 'ƒ', 0x87: '⁄', 0x88: '‹', 0x89: '›',
  0x8a: '−', 0x8b: '‰', 0x8c: '„', 0x8d: '“', 0x8e: '”', 0x8f: '‘', 0x90: '’', 0x91: '‚', 0x92: '™', 0x93: 'ﬁ',
  0x94: 'ﬂ', 0x95: 'Ł', 0x96: 'Œ', 0x97: 'Š', 0x98: 'Ÿ', 0x99: 'Ž', 0x9a: 'ı', 0x9b: 'ł', 0x9c: 'œ', 0x9d: 'š',
  0x9e: 'ž', 0xa0: '€',
};

/** A text string: UTF-16BE or UTF-8 with a byte order mark, else PDFDocEncoding. */
export function textOf(b: Uint8Array): string {
  if (b[0] === 0xfe && b[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return s;
  }
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  let s = '';
  for (const c of b) s += PDFDOC[c] ?? String.fromCharCode(c);
  return s;
}

/** The bytes of string `s` held by definition `holder`, decrypted when the file is encrypted. */
export function stringBytes(reader: Reader, s: PdfString, holder: Definition | undefined): Uint8Array {
  const bytes = s.bytes();
  return holder && reader.security && reader.encrypted(holder) ? decryptString(reader.security, holder.num, holder.gen, bytes) : bytes;
}
