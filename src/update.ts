// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An incremental update written after a file's own bytes, which stay as they are.
//
// Two forms:
// - `update`: only the new and changed objects, and a cross-reference section of the kind of the section the file's
//   last `startxref` leads to (a table, or a cross-reference stream), with /Prev to that section. For every file whose
//   last section is sound (`updateForm`), whatever else its reading repaired.
// - `full`: every object in force written again after the file, followed by the new objects and a section that lists
//   them all, without /Prev. The stamp writes it only for a file whose sole damage is entries that lead elsewhere
//   (`Reader.onlyEntriesLeadElsewhere`): written again, every object is where each reader finds it, as every reader's
//   repair would read it. Object and cross-reference streams are not written again: the objects held in object
//   streams are written as objects of their own. An object the reading could not parse (its definition in force is
//   `undecodable`) is left out, listed free and named in `UpdatePlan.omitted` (the stamp never gets here with one).
//
// No date, no producer, nothing random: the same input and objects give the same bytes.

import { deflateSync } from 'node:zlib';
import { decryptString, type ObjectCrypt } from './crypt.ts';
import { damaged, PdfToolsError } from './errors.ts';
import { DEFAULT_LIMITS } from './options.ts';
import type { Reader } from './reader.ts';
import { ByteWriter, writeStreamDictSteps, writeValueSteps, type RefSteps } from './serialise.ts';
import { isName, PdfDict, PdfRef, PdfString, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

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

export interface UpdatePlan {
  /** `update`: only new objects, /Prev; `full`: every object in force written again, no /Prev. */
  form: 'update' | 'full';
  kind: 'table' | 'stream';
  /** The /Prev (`update` only). */
  prev: number | undefined;
  /** The new objects' numbers, ascending (not always consecutive: referenced numbers are passed over); with the `stream` kind, the last is the cross-reference stream's own. */
  numbers: number[];
  /** The trailer's /Size: one past the highest number the section lists (with the `stream` kind's own object). */
  size: number;
  /** /Root (the catalog the reading used), /Info, /Encrypt, /ID as in force. */
  trailer: [string, PdfValue][];
  /** `full` only: the object numbers left out because the reading could not parse their definition in force. */
  omitted: number[];
}

/** The `DAMAGED` reason for a file that cannot take an ordinary update and is not damaged only in its table's entries. */
export const REPAIRED_DIFFERENTLY = 'a file that readers repair differently';

/**
 * Which update a file takes: `update` (with /Prev) when its last cross-reference section is sound, whether or not the
 * reading repaired anything else; `full` (written again whole) when its only damage is cross-reference entries that
 * lead elsewhere, so that every reader's repair finds what this reading finds; otherwise `DAMAGED`
 * (`REPAIRED_DIFFERENTLY`): readers repair the file each in its own way, and no update shows each of them the
 * original as it did.
 */
export function* updateForm(reader: Reader, catalogRef: PdfRef): Generator<void, 'update' | 'full', void> {
  if (yield* reader.chainSound(catalogRef)) return 'update';
  if (yield* reader.onlyEntriesLeadElsewhere(catalogRef)) return 'full';
  throw damaged(REPAIRED_DIFFERENTLY);
}

/** The largest object number readers accept (MuPDF refuses a higher one; ISO 32000, Annex C). */
export const MAX_OBJECT_NUMBER = 8_388_607;

const isStreamBody = (v: PdfValue | StreamBody): v is StreamBody => v !== null && typeof v === 'object' && !Array.isArray(v) && 'data' in v && 'dict' in v;

/**
 * The plan of the update for a file read by `reader` (its object streams read), the reference of the catalog the
 * reading used, and `newObjects` new objects. `full`: write the file again whole (the stamp decides it with
 * `updateForm`); a file whose last `startxref` leads to no section gets the full form in any case.
 *
 * New objects take the first numbers above the highest the file defines (and its /Size less one) that no reference in
 * the file names: a reference to an object the file does not define must not come to lead to a new object, and the
 * numbers stay near the file's own, where every reader reads them (qpdf ignores numbers far above the file's length).
 * They must stay within `maxObjects` of that highest number, and at or below MAX_OBJECT_NUMBER, the largest object
 * number readers accept: otherwise `LIMIT_EXCEEDED` (`maxObjects`).
 */
export function planUpdate(reader: Reader, catalogRef: PdfRef, newObjects: number, full: boolean, maxObjects: number = DEFAULT_LIMITS.maxObjects): UpdatePlan {
  const newest = reader.newestSectionKind();
  const form = newest === undefined || full ? 'full' : 'update';
  const kind = newest ?? 'table';
  const own = reader.highestObjectNumber();
  // The new objects' numbers, then (for a cross-reference stream) the stream's own.
  const numbers = reader.freeNumbersAbove(own, newObjects + (kind === 'stream' ? 1 : 0), maxObjects, MAX_OBJECT_NUMBER);
  const size = (numbers.at(-1) ?? own) + 1;
  const trailer: [string, PdfValue][] = [['Root', catalogRef]];
  for (const key of ['Info', 'Encrypt', 'ID'] as const) {
    const v = reader.trailer[key];
    if (v !== undefined && v !== null) trailer.push([key, v]);
  }
  const omitted: number[] = [];
  if (form === 'full') {
    for (const num of reader.definedNumbers()) if (num >= 1 && num <= own && reader.inForce(num)?.undecodable) omitted.push(num);
  }
  return { form, kind, prev: form === 'update' ? reader.chainStart() : undefined, numbers, size, trailer, omitted };
}

const deflate = (data: Uint8Array): Uint8Array => new Uint8Array(deflateSync(data));
const refText: RefSteps = (w, r) => {
  w.text(`${r.num} ${r.gen} R`);
  return undefined;
};

/** `v` with every string replaced by `f` of its bytes; dictionaries and arrays copied, everything else as it is. */
function mapStrings(v: PdfValue, f: (bytes: Uint8Array) => Uint8Array): PdfValue {
  if (v instanceof PdfString) {
    const bytes = f(v.bytes());
    return new PdfString(() => bytes, undefined, bytes.length);
  }
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v instanceof PdfDict) {
    const d = new PdfDict(v.entries.map(([k, x]) => [k, mapStrings(x, f)] as [string, PdfValue]));
    d.stream = v.stream;
    return d;
  }
  return v;
}

/** Bytes needed for `n` as an unsigned big-endian number (at least 1). */
const widthOf = (n: number): number => {
  let w = 1;
  while (n >= 2 ** (8 * w)) w += 1;
  return w;
};

/**
 * The file with the update after it: the input's bytes as they are, an end of line if they do not end in one, the
 * objects (for the `full` form every object in force first), the cross-reference section and the trailer. `crypt`
 * encrypts the strings and streams of the new objects (and of objects taken out of object streams) for an encrypted
 * file. A step after every object and every 1,024 entries; a value that cannot be written is `DAMAGED`. `cap`: the most
 * bytes the update may add after the input; `cap.error` is thrown as soon as more are written, before any further object.
 */
export function* writeUpdate(reader: Reader, plan: UpdatePlan, objects: readonly NewObject[], crypt: ObjectCrypt | undefined, work: Work, cap?: { bytes: number; error: () => PdfToolsError }): Generator<void, Uint8Array, void> {
  // New objects of an encrypted file, and objects taken out of its object streams, must be encrypted.
  if (reader.security && !crypt) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'crypt' });
  const input = reader.bytes;
  const w = new ByteWriter(64 * 1024);
  const base = input.length;
  const last = input[input.length - 1];
  if (input.length === 0 || (last !== 0x0a && last !== 0x0d)) w.byte(0x0a);
  const offsets = new Map<number, { offset: number; gen: number }>();
  let values = 0;
  const due = (): boolean => (++values & 4095) === 0;
  const step = function* (): Generator<void, void, void> {
    work.checkpoint();
    yield;
  };

  function* writeObject(num: number, gen: number, value: PdfValue | StreamBody): Generator<void, void, void> {
    offsets.set(num, { offset: base + w.length, gen });
    w.text(`${num} ${gen} obj\n`);
    if (isStreamBody(value)) {
      yield* writeStreamDictSteps(w, value.dict, value.data.length, refText, due);
      w.text('\nstream\n');
      w.raw(value.data);
      w.text('\nendstream\nendobj\n');
    } else {
      yield* writeValueSteps(w, value, refText, due);
      w.text('\nendobj\n');
    }
    if (cap && w.length > cap.bytes) throw cap.error();
    yield* step();
  }

  const changed = new Set(objects.map((o) => o.num));
  if (plan.form === 'full') {
    const security = reader.security;
    // The numbers with a definition, not 1 to /Size - 1: a trailer's /Size is not bounded by the file.
    let n = 0;
    for (const num of reader.definedNumbers()) {
      if ((++n & 1023) === 0) yield* step();
      if (num < 1 || changed.has(num)) continue;
      const d = reader.inForce(num);
      // An object the reading could not parse is not written again (plan.omitted): listed free, read as null.
      if (!d || d.undecodable) continue;
      let v = d.value;
      if (v instanceof PdfDict && (isName(v.get('Type'), 'XRef') || isName(v.get('Type'), 'ObjStm'))) continue;
      // Strings and streams of an encrypted file are encrypted with their object's number and generation: written
      // again under the same ones they stay as they are. An object held in an object stream has plain strings (the
      // object stream was encrypted as a whole), which an object of its own must have encrypted: through `crypt`,
      // which an encrypted file must be given.
      if (crypt && security && d.container) {
        v = mapStrings(v, (b) => crypt.string(num, d.gen, b));
      } else if (crypt && security && reader.encrypted(d) && d.num !== num) {
        v = mapStrings(v, (b) => crypt.string(num, d.gen, decryptString(security, d.num, d.gen, b)));
      }
      if (v instanceof PdfDict && v.stream) yield* writeObject(num, d.gen, { dict: v, data: v.stream.data });
      else yield* writeObject(num, d.gen, v);
    }
  }
  for (const o of objects) {
    let value = o.value;
    if (crypt) {
      if (isStreamBody(value)) {
        value = { dict: mapStrings(value.dict, (b) => crypt.string(o.num, o.gen, b)) as PdfDict, data: crypt.stream(o.num, o.gen, value.data) };
      } else value = mapStrings(value, (b) => crypt.string(o.num, o.gen, b));
    }
    yield* writeObject(o.num, o.gen, value);
  }

  const trailerText = (): string => {
    const t = new ByteWriter(256);
    for (const [key, value] of plan.trailer) {
      t.byte(0x2f);
      t.text(key);
      t.byte(0x20);
      const gen = writeValueSteps(t, value, refText, () => false);
      while (!gen.next().done);
    }
    if (plan.prev !== undefined) t.text(`/Prev ${plan.prev}`);
    return Buffer.from(t.copy()).toString('latin1');
  };

  if (plan.kind === 'table') {
    // Both forms list only the numbers written, in subsections, so the section grows with the objects written and not
    // with the highest number. The full form also lists entry 0 and the objects it leaves out (plan.omitted), free and
    // linked from entry 0; a number it does not list is no object to any reader (it has no /Prev), as when it was read.
    const nums = plan.form === 'full' ? [...new Set([0, ...offsets.keys(), ...plan.omitted])].sort((a, b) => a - b) : [...offsets.keys()].sort((a, b) => a - b);
    const free = plan.form === 'full' ? nums.filter((n) => n !== 0 && !offsets.has(n)) : [];
    const nextFree = new Map<number, number>();
    free.forEach((n, i) => nextFree.set(n, free[i + 1] ?? 0));
    const xrefAt = base + w.length;
    w.text('xref\r\n');
    let entries = 0;
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
      w.text(`${nums[i]} ${j - i + 1}\r\n`);
      for (let k = i; k <= j; k += 1) {
        const n = nums[k];
        const e = offsets.get(n);
        if (e) w.text(`${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n\r\n`);
        else if (n === 0) w.text(`${String(free[0] ?? 0).padStart(10, '0')} 65535 f\r\n`);
        else w.text(`${String(nextFree.get(n) ?? 0).padStart(10, '0')} 00000 f\r\n`);
        if ((++entries & 1023) === 0) yield* step();
      }
      i = j + 1;
    }
    w.text(`trailer\n<</Size ${plan.size}${trailerText()}>>\nstartxref\n${xrefAt}\n%%EOF\n`);
  } else {
    // The cross-reference stream is the last new object, listed in its own section; it is never encrypted.
    const self = plan.size - 1;
    const at = base + w.length;
    offsets.set(self, { offset: at, gen: 0 });
    const nums = [...offsets.keys()].sort((a, b) => a - b);
    const wide = widthOf(at);
    const row = 1 + wide + 2;
    const rows = new Uint8Array(nums.length * row);
    nums.forEach((n, i) => {
      const e = offsets.get(n)!;
      const r = i * row;
      rows[r] = 1;
      for (let b = 0; b < wide; b += 1) rows[r + 1 + b] = Math.floor(e.offset / 2 ** (8 * (wide - 1 - b))) & 0xff;
      rows[r + 1 + wide] = (e.gen >> 8) & 0xff;
      rows[r + 2 + wide] = e.gen & 0xff;
      if (((i + 1) & 1023) === 0) work.checkpoint();
    });
    const index: number[] = [];
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
      index.push(nums[i], j - i + 1);
      i = j + 1;
    }
    const data = deflate(rows);
    w.text(`${self} 0 obj\n<</Type/XRef/Size ${plan.size}/W[1 ${wide} 2]/Index[${index.join(' ')}]/Filter/FlateDecode${trailerText()}/Length ${data.length}>>\nstream\n`);
    w.raw(data);
    w.text(`\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
  }
  if (cap && w.length > cap.bytes) throw cap.error();
  yield* step();
  const out = new Uint8Array(base + w.length);
  out.set(input, 0);
  out.set(w.bytes.subarray(0, w.length), base);
  return out;
}
