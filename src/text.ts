// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Text strings of the file (metadata, file names): decrypted with the object that holds them, then decoded.

import { decryptString, decryptStringSteps } from './crypt.ts';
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

/**
 * A text string: UTF-16BE or UTF-8 with a byte order mark, else PDFDocEncoding. UTF-16BE is read pair by pair
 * as code units (an unpaired surrogate kept as it is, an odd last byte dropped). Each form is decoded in one
 * step from a buffer of UTF-16LE code units, whose byte order is written out here rather than taken from the
 * platform, so that a long text is never built a character at a time.
 */
export function textOf(b: Uint8Array): string {
  if (b[0] === 0xfe && b[1] === 0xff) {
    const le = Buffer.allocUnsafe((b.length - 2) & ~1);
    le.set(b.subarray(2, 2 + le.length));
    return le.swap16().toString('utf16le');
  }
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  return pdfDocText(b);
}

/** Bytes as PDFDocEncoding text, whatever they start with: one character for each byte. */
export function pdfDocText(b: Uint8Array): string {
  // Bytes PDFDocEncoding maps as Latin-1 (all but 0x18 to 0x1f and 0x80 to 0xad) decode in one step.
  let plain = true;
  for (let i = 0; i < b.length && plain; i += 1) {
    const c = b[i];
    if ((c >= 0x18 && c <= 0x1f) || (c >= 0x80 && c <= 0xad)) plain = false;
  }
  if (plain) return Buffer.from(b.buffer, b.byteOffset, b.length).toString('latin1');
  const le = Buffer.allocUnsafe(b.length * 2);
  for (let i = 0; i < b.length; i += 1) {
    const u = PDFDOC_UNITS[b[i]];
    le[2 * i] = u & 0xff;
    le[2 * i + 1] = u >> 8;
  }
  return le.toString('utf16le');
}

/** Each byte in PDFDocEncoding as its UTF-16 code unit (every one in the Basic Multilingual Plane, none a surrogate). */
const PDFDOC_UNITS = Uint16Array.from({ length: 256 }, (_, c) => (PDFDOC[c] ?? String.fromCharCode(c)).charCodeAt(0));

/** The bytes of string `s` held by definition `holder`, decrypted when the file is encrypted. */
export function stringBytes(reader: Reader, s: PdfString, holder: Definition | undefined): Uint8Array {
  const bytes = s.bytes();
  return holder && reader.security && reader.encrypted(holder) ? decryptString(reader.security, holder.num, holder.gen, bytes) : bytes;
}

/** As `stringBytes`, in steps: the string decoded as `bytesSteps` decodes it, then decrypted in steps. */
export function* stringBytesSteps(reader: Reader, s: PdfString, holder: Definition | undefined): Generator<void, Uint8Array, void> {
  const bytes = yield* s.bytesSteps();
  return holder && reader.security && reader.encrypted(holder) ? yield* decryptStringSteps(reader.security, holder.num, holder.gen, bytes, () => reader.work.checkpoint()) : bytes;
}

/**
 * Whether every reader is bound to show text string `b` as `textOf(b)`. Not when readers decode it
 * differently: a UTF-16LE byte order mark (some readers take it, others read PDFDocEncoding), UTF-16BE of an
 * odd length or with an unpaired surrogate, a UTF-8 byte order mark before bytes that are not UTF-8, or a
 * PDFDocEncoding code that is not defined (0x7F, 0x9F, 0xAD); nor when the text holds a control character
 * (C0, DEL or C1: language escapes and NULs are dropped or cut at by some readers), a backslash (some
 * readers show it as a path separator), a slash (pdf.js shows only what follows it), or a byte order mark after
 * the first (some readers drop it).
 */
/**
 * The text of `b` when it is printable ASCII without a backslash or a slash, which every reader shows as it is (then
 * `plainText(b)` is true and `textOf(b)` is this text); otherwise null. One pass, for long keys.
 */
export function printableAscii(b: Uint8Array): string | null {
  for (let i = 0; i < b.length; i += 1) {
    const c = b[i];
    if (c < 0x20 || c > 0x7e || c === 0x5c || c === 0x2f) return null;
  }
  return Buffer.from(b.buffer, b.byteOffset, b.length).toString('latin1');
}

/** (`known` is `textOf(b)` when the caller has it already.) */
export function plainText(b: Uint8Array, known?: string): boolean {
  if (b[0] === 0xff && b[1] === 0xfe) return false;
  let text: string;
  if (b[0] === 0xfe && b[1] === 0xff) {
    if (b.length % 2 !== 0) return false;
    try {
      text = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true }).decode(b.subarray(2));
    } catch {
      return false;
    }
  } else if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(3));
    } catch {
      return false;
    }
  } else {
    for (let i = 0; i < b.length; i += 1) if (b[i] === 0x7f || b[i] === 0x9f || b[i] === 0xad) return false;
    text = known ?? textOf(b);
  }
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x5c || c === 0x2f || c === 0xfeff) return false;
  }
  return true;
}
