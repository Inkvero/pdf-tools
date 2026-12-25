// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Values written back in PDF syntax, in one fixed form that every reader reads alike:
//
// - integers in digits, reals in digits with a point and never an exponent (`0.0000001`, not `1e-7`): the
//   shortest text that reads back as the same number;
// - names with every byte outside `!` to `~`, and `#` and the delimiters, written as `#xx`;
// - strings as hex strings (`<48656C6C6F>`), so that no escape is needed and none can be read otherwise;
// - arrays and dictionaries with one space where two tokens would otherwise run together, and none elsewhere.
//
// A reference is not written here: the caller is given it and writes it (or notes where it goes).

import { damaged, PdfToolsError } from './errors.ts';
import { PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, realsOf, type PdfValue } from './values.ts';

/** Bytes written one after another into a buffer that grows as needed. */
export class ByteWriter {
  bytes: Uint8Array;
  length = 0;
  /**
   * Whether the stepped writers write a number noted as written as a real (`PdfDict.reals`, `realsOf`) as one
   * (`realText`). Kept here, not passed along, so that the writers' frames stay as small as they are for deep values.
   */
  reals = false;

  constructor(capacity = 4096) {
    this.bytes = new Uint8Array(capacity);
  }

  /** Makes room for `n` more bytes. */
  room(n: number): void {
    const need = this.length + n;
    if (need <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < need) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
  }

  byte(c: number): void {
    if (this.length === this.bytes.length) this.room(1);
    this.bytes[this.length++] = c;
  }

  /** Text of characters below 256, one byte each. */
  text(s: string): void {
    this.room(s.length);
    const b = this.bytes;
    let at = this.length;
    for (let i = 0; i < s.length; i += 1) b[at++] = s.charCodeAt(i);
    this.length = at;
  }

  raw(data: Uint8Array): void {
    this.room(data.length);
    this.bytes.set(data, this.length);
    this.length += data.length;
  }

  /** A copy of the bytes from `start` to `end`, in a buffer of its own. */
  copy(start = 0, end = this.length): Uint8Array {
    return this.bytes.slice(start, end);
  }
}

/**
 * The text of a number: the shortest decimal that reads back as the same number (JavaScript's own), written in digits
 * with a point and never an exponent (`0.0000001`, not `1e-7`). This library's parser, which reads numbers as pdf.js
 * does, reads it back as the same number whenever it has at most 15 significant digits and at most 22 places, as
 * producers write numbers; beyond that its running products round, and it reads within a few units in the last
 * place. Not a number or infinite: `DAMAGED` (the parser gives such a value only for a token it reads as no number).
 */
export function numberText(n: number): string {
  if (!Number.isFinite(n)) throw damaged('a number that cannot be written');
  const s = String(n);
  const e = s.indexOf('e');
  if (e < 0) return s;
  const sign = s.charCodeAt(0) === 0x2d ? '-' : '';
  const digits = s.slice(sign.length, e).replace('.', '');
  const exponent = Number(s.slice(e + 1));
  // From 1e21 up (always a whole number): the digits, then zeros. Below 1e-6: a point, zeros, then the digits.
  if (exponent > 0) return `${sign}${digits}${'0'.repeat(exponent + 1 - digits.length)}`;
  return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
}

/**
 * The text of a number that was written as a real in the file it was read from: as `numberText`, with `.0` after a
 * whole number. Some readers read a key that wants an integer as absent when its value is written as a real (`/F 2.0`,
 * `/Rotate 90.0`), so a copy keeps the form.
 */
export function realText(n: number): string {
  const s = numberText(n);
  return s.includes('.') ? s : `${s}.0`;
}

/** Whether `a[i]` is noted as written as a real (`realsOf`, whose indexes ascend). */
function realAt(a: readonly PdfValue[], i: number): boolean {
  const marked = realsOf(a);
  if (marked === undefined) return false;
  let lo = 0;
  let hi = marked.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (marked[mid] === i) return true;
    if (marked[mid] < i) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/** For dictionaries with many keys written as reals: those keys, as a set. */
const realKeySets = new WeakMap<PdfDict, Set<string>>();

/** Whether the value of `key` in `d` is noted as written as a real (`PdfDict.reals`). */
function realKey(d: PdfDict, key: string): boolean {
  const reals = d.reals;
  if (reals === undefined) return false;
  if (reals.length <= 8) return reals.includes(key);
  let set = realKeySets.get(d);
  if (!set) {
    set = new Set(reals);
    realKeySets.set(d, set);
  }
  return set.has(key);
}

const HEX = '0123456789ABCDEF';

/** The bytes a name writes as they are: `!` to `~`, except `#` and the delimiters `( ) < > [ ] { } / %`. */
const NAME_PLAIN = new Uint8Array(256);
for (let c = 0x21; c <= 0x7e; c += 1) NAME_PLAIN[c] = 1;
for (const c of '#()<>[]{}/%') NAME_PLAIN[c.charCodeAt(0)] = 0;

/** `/` and the name, its bytes outside the plain ones as `#xx`. */
export function writeName(w: ByteWriter, name: string): void {
  w.room(1 + name.length * 3);
  const b = w.bytes;
  let at = w.length;
  b[at++] = 0x2f;
  for (let i = 0; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    if (c > 0xff) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'name' });
    if (NAME_PLAIN[c] === 1) {
      b[at++] = c;
    } else {
      b[at++] = 0x23;
      b[at++] = HEX.charCodeAt(c >> 4);
      b[at++] = HEX.charCodeAt(c & 15);
    }
  }
  w.length = at;
}

/** The bytes as a hex string. */
export function writeHexString(w: ByteWriter, bytes: Uint8Array): void {
  w.room(2 + bytes.length * 2);
  const b = w.bytes;
  let at = w.length;
  b[at++] = 0x3c;
  for (let i = 0; i < bytes.length; i += 1) {
    const c = bytes[i];
    b[at++] = HEX.charCodeAt(c >> 4);
    b[at++] = HEX.charCodeAt(c & 15);
  }
  b[at++] = 0x3e;
  w.length = at;
}

/** Writes a reference: its text, or a note of where it goes. */
export type RefWriter = (w: ByteWriter, ref: PdfRef) => void;

/** Whether a value's text starts with a delimiter, so that no space is needed before it. */
const startsWithDelimiter = (v: PdfValue): boolean => v instanceof PdfName || v instanceof PdfString || v instanceof PdfDict || Array.isArray(v);

/**
 * A value. A dictionary that holds stream data is written only as the object itself (see `writeStreamDict`); one
 * inside another value is `DAMAGED`, as is a word that is not a value (`PdfKeyword`).
 */
export function writeValue(w: ByteWriter, v: PdfValue, ref: RefWriter): void {
  if (v === null) w.text('null');
  else if (v === true) w.text('true');
  else if (v === false) w.text('false');
  else if (typeof v === 'number') w.text(numberText(v));
  else if (v instanceof PdfName) writeName(w, v.name);
  else if (v instanceof PdfString) writeHexString(w, v.bytes());
  else if (v instanceof PdfRef) ref(w, v);
  else if (Array.isArray(v)) {
    w.byte(0x5b);
    for (let i = 0; i < v.length; i += 1) {
      if (i > 0) w.byte(0x20);
      writeValue(w, v[i], ref);
    }
    w.byte(0x5d);
  } else if (v instanceof PdfDict) {
    if (v.stream) throw damaged('a stream inside another object');
    writeEntries(w, v.entries, ref);
  } else if (v instanceof PdfKeyword) {
    throw damaged('a word that is not a value');
  } else {
    throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'value' });
  }
}

/** One entry of a dictionary: the key, a space when the value would run into it, the value. */
export function writeEntry(w: ByteWriter, key: string, value: PdfValue, ref: RefWriter): void {
  writeName(w, key);
  if (!startsWithDelimiter(value)) w.byte(0x20);
  writeValue(w, value, ref);
}

/** `<<`, the entries in order, `>>`. */
export function writeEntries(w: ByteWriter, entries: readonly [string, PdfValue][], ref: RefWriter): void {
  w.byte(0x3c);
  w.byte(0x3c);
  for (const [key, value] of entries) writeEntry(w, key, value, ref);
  w.byte(0x3e);
  w.byte(0x3e);
}

/**
 * The dictionary of a stream whose data is `length` bytes: its entries in order without `/Length`, then `/Length`
 * as that number (a `/Length` given by reference is not carried over).
 */
export function writeStreamDict(w: ByteWriter, dict: PdfDict, length: number, ref: RefWriter): void {
  w.byte(0x3c);
  w.byte(0x3c);
  for (const [key, value] of dict.entries) if (key !== 'Length') writeEntry(w, key, value, ref);
  w.text(`/Length ${length}>>`);
}

// The same, in steps: the same bytes and the same calls of `ref` in the same order, with a chance to give a step after
// each value inside an array or a dictionary, and inside a long string. `due()` says whether to give one there (the
// caller counts what its `ref` does and the bytes written), so that a value holding many references, many values or
// many bytes is written over many steps. A reference may come with steps of its own (work its writer does before it
// writes it): they run where the reference is met, before anything after it is written.

/** A step to give when `due()` says so. */
export type Due = () => boolean;

/** Writes a reference, as `RefWriter` does, or gives the steps that do (undefined when it is written at once). */
export type RefSteps = (w: ByteWriter, ref: PdfRef) => Generator<void, void, void> | undefined;

/** For `writeValue` of a value that is not a reference (the stepped writers write references themselves). */
const noRef: RefWriter = () => {
  throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'reference' });
};

/** A string written in more bytes than this is decoded and written in steps. */
export const LONG_STRING = 64 * 1024;
/** Bytes of a string written as hex digits between two chances to give a step. */
const HEX_PART = 32 * 1024;

const isContainer = (v: PdfValue): v is PdfValue[] | PdfDict => Array.isArray(v) || v instanceof PdfDict;
const isLong = (v: PdfValue): v is PdfString => v instanceof PdfString && v.written > LONG_STRING;

/** As `writeHexString`, in steps: a chance to give a step after every HEX_PART bytes of `bytes`. */
export function* writeHexStringSteps(w: ByteWriter, bytes: Uint8Array, due: Due): Generator<void, void, void> {
  w.byte(0x3c);
  for (let from = 0; from < bytes.length; from += HEX_PART) {
    const to = Math.min(bytes.length, from + HEX_PART);
    w.room(2 * (to - from));
    const b = w.bytes;
    let at = w.length;
    for (let i = from; i < to; i += 1) {
      const c = bytes[i];
      b[at++] = HEX.charCodeAt(c >> 4);
      b[at++] = HEX.charCodeAt(c & 15);
    }
    w.length = at;
    if (due()) yield;
  }
  w.byte(0x3e);
}

/** A long string, decoded in steps and written as `writeHexString` writes it, in steps. */
function* writeLongString(w: ByteWriter, s: PdfString, due: Due): Generator<void, void, void> {
  yield* writeHexStringSteps(w, yield* s.bytesSteps(), due);
}

/** As `writeValue`, in steps. */
export function* writeValueSteps(w: ByteWriter, v: PdfValue, ref: RefSteps, due: Due): Generator<void, void, void> {
  if (Array.isArray(v)) {
    w.byte(0x5b);
    for (let i = 0; i < v.length; i += 1) {
      if (i > 0) w.byte(0x20);
      const x = v[i];
      if (isContainer(x)) yield* writeValueSteps(w, x, ref, due);
      else if (w.reals && typeof x === 'number' && realAt(v, i)) w.text(realText(x));
      else if (x instanceof PdfRef) {
        // (Its steps, if any, run here; none are made for a reference written at once.)
        const steps = ref(w, x);
        if (steps !== undefined) yield* steps;
      } else if (isLong(x)) yield* writeLongString(w, x, due);
      else writeValue(w, x, noRef);
      if (due()) yield;
    }
    w.byte(0x5d);
  } else if (v instanceof PdfDict && !v.stream) {
    w.byte(0x3c);
    w.byte(0x3c);
    for (const [key, value] of v.entries) {
      if (w.reals && typeof value === 'number' && realKey(v, key)) realEntry(w, key, value);
      else yield* writeEntrySteps(w, key, value, ref, due);
    }
    w.byte(0x3e);
    w.byte(0x3e);
  } else if (v instanceof PdfRef) {
    const steps = ref(w, v);
    if (steps !== undefined) yield* steps;
  } else if (isLong(v)) {
    yield* writeLongString(w, v, due);
  } else {
    writeValue(w, v, noRef);
  }
}

/** An entry whose number was written as a real (see `ByteWriter.reals`). */
function realEntry(w: ByteWriter, key: string, value: number): void {
  writeName(w, key);
  w.byte(0x20);
  w.text(realText(value));
}

/** As `writeEntry`, in steps. */
export function* writeEntrySteps(w: ByteWriter, key: string, value: PdfValue, ref: RefSteps, due: Due): Generator<void, void, void> {
  writeName(w, key);
  if (!startsWithDelimiter(value)) w.byte(0x20);
  if (isContainer(value)) yield* writeValueSteps(w, value, ref, due);
  else if (value instanceof PdfRef) {
    const steps = ref(w, value);
    if (steps !== undefined) yield* steps;
  } else if (isLong(value)) yield* writeLongString(w, value, due);
  else writeValue(w, value, noRef);
  if (due()) yield;
}

/** As `writeStreamDict`, in steps. */
export function* writeStreamDictSteps(w: ByteWriter, dict: PdfDict, length: number, ref: RefSteps, due: Due): Generator<void, void, void> {
  w.byte(0x3c);
  w.byte(0x3c);
  for (const [key, value] of dict.entries) {
    if (key === 'Length') continue;
    if (w.reals && typeof value === 'number' && realKey(dict, key)) realEntry(w, key, value);
    else yield* writeEntrySteps(w, key, value, ref, due);
  }
  w.text(`/Length ${length}>>`);
}
