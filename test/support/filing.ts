// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files whose object-stream members are filed under the numbers of compressed-object entries. A member is
// filed under its own number, and again under the number of every compressed-object entry that names its
// object stream and index; these files make many such copies from few bytes.

import { DEFAULT_LIMITS } from '../../src/options.ts';
import { Reader } from '../../src/reader.ts';
import { Work } from '../../src/work.ts';

/** An object stream: its number, and the header number of each member (every member's value is `null`). */
export interface Stream {
  num: number;
  members: number[];
}

/** One cross-reference stream: its compressed-object entries, number -> [object stream number, index]. */
export type Entries = Record<number, [number, number]>;

/**
 * A file with a catalog (1), a page tree (2), the object streams in the order given, then one cross-reference
 * stream per element of `sections`, each numbered 3 and chained to the one before it by /Prev (the last is the
 * newest). Each section lists object 0 (free), 1, 2, itself, the first definition of every object stream number,
 * and its compressed-object entries; no other number.
 */
export function filingPdf(streams: Stream[], sections: Entries[]): Uint8Array {
  const parts: Buffer[] = [];
  let length = 0;
  const add = (s: string | Buffer): void => {
    const b = typeof s === 'string' ? Buffer.from(s, 'latin1') : s;
    parts.push(b);
    length += b.length;
  };
  add('%PDF-1.7\n');
  const at = new Map<number, number>();
  at.set(1, length);
  add('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  at.set(2, length);
  add('2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n');
  for (const s of streams) {
    let offsets = '';
    let body = '';
    for (const num of s.members) {
      offsets += `${num} ${body.length} `;
      body += 'null ';
    }
    const data = offsets + body;
    if (!at.has(s.num)) at.set(s.num, length);
    add(`${s.num} 0 obj\n<< /Type /ObjStm /N ${s.members.length} /First ${offsets.length} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`);
  }
  let prev = -1;
  for (const entries of sections) {
    const self = length;
    const rows = new Map<number, [number, number, number]>([
      [0, [0, 0, 65535]],
      [1, [1, at.get(1)!, 0]],
      [2, [1, at.get(2)!, 0]],
      [3, [1, self, 0]],
    ]);
    for (const s of streams) rows.set(s.num, [1, at.get(s.num)!, 0]);
    for (const [num, [stream, index]] of Object.entries(entries)) rows.set(Number(num), [2, stream, index]);
    const nums = [...rows.keys()].sort((a, b) => a - b);
    const index: number[] = [];
    const data = Buffer.alloc(nums.length * 7);
    let row = 0;
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
      index.push(nums[i], j - i + 1);
      for (let k = i; k <= j; k += 1, row += 1) {
        const [type, second, third] = rows.get(nums[k])!;
        data[row * 7] = type;
        data.writeUInt32BE(second, row * 7 + 1);
        data.writeUInt16BE(third, row * 7 + 5);
      }
      i = j + 1;
    }
    const size = nums[nums.length - 1] + 1;
    add(`3 0 obj\n<< /Type /XRef /Size ${size} /Index [${index.join(' ')}] /W [1 4 2] /Root 1 0 R${prev >= 0 ? ` /Prev ${prev}` : ''} /Length ${data.length} >>\nstream\n`);
    add(data);
    add('\nendstream\nendobj\n');
    prev = self;
  }
  add(`startxref\n${prev}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts, length));
}

/** The header number of the members of `copies`: listed by no cross-reference entry. */
export const MEMBER = 900_000;

/**
 * `streams` object streams all numbered 4, each with one member (numbered MEMBER) at index 0, and `entries`
 * compressed-object entries (numbers 5 and up) that all name stream 4, index 0. Every entry files a copy of every
 * member: streams x entries copies, and 3 + 2 x streams + streams x entries definitions in all.
 */
export function copies(streams: number, entries: number): Uint8Array {
  const all: Entries = {};
  for (let i = 0; i < entries; i += 1) all[5 + i] = [4, 0];
  return filingPdf(Array.from({ length: streams }, () => ({ num: 4, members: [MEMBER] })), [all]);
}

/** The definitions `copies(streams, entries)` holds: the catalog, the page tree, the cross-reference stream, the streams, their members and the copies. */
export const definitionsOf = (streams: number, entries: number): number => 3 + 2 * streams + streams * entries;

/**
 * `streams` object streams all numbered 4, each with one member numbered 5 at index 0, and `sections`
 * cross-reference streams, each with the entry 5 -> (4, 0). Nothing is filed (the member has the entry's number),
 * but every section's entry names every member.
 */
export function repeatedEntry(streams: number, sections: number): Uint8Array {
  return filingPdf(
    Array.from({ length: streams }, () => ({ num: 4, members: [5] })),
    Array.from({ length: sections }, () => ({ 5: [4, 0] as [number, number] })),
  );
}

/** Runs `steps` to its end and returns its value. */
export function run<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** A reader of `bytes` that has done every step of the analysis before it reads the object streams. */
export function readerBeforeObjectStreams(bytes: Uint8Array, work = new Work({ ...DEFAULT_LIMITS }, undefined)): Reader {
  const reader = new Reader(bytes, work, 0);
  run(reader.scan());
  run(reader.walk());
  run(reader.readXrefStreams());
  run(reader.readScannedHeaders());
  run(reader.readAllTrailers());
  for (;;) {
    const found = run(reader.checkXrefOffsets());
    if (found === 0 && run(reader.readXrefStreams()) === 0) break;
  }
  run(reader.rereadStreams());
  run(reader.classifyObjWords());
  run(reader.buildChain());
  run(reader.checkTrailers());
  run(reader.openEncryption(undefined));
  return reader;
}

/** A file of the given objects, each `[number, value]` in order, ending with `streams` (each `[number, dictionary]`, empty data), without a cross-reference section. */
function objectsPdf(objects: [number, string][], streams: [number, string][]): Uint8Array {
  const parts = ['%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'];
  for (const [num, value] of objects) parts.push(`${num} 0 obj\n${value}\nendobj\n`);
  for (const [num, dict] of streams) parts.push(`${num} 0 obj\n<< ${dict} /Length 0 >>\nstream\n\nendstream\nendobj\n`);
  parts.push('trailer\n<< /Root 1 0 R >>\n%%EOF\n');
  return new Uint8Array(Buffer.from(parts.join(''), 'latin1'));
}

/**
 * `streams` streams without /Type whose /N and /First are references to object 5, and `definitions` definitions of
 * object 5, each `null`. Each stream may be an object stream, so the reader looks at every candidate of its /N and
 * /First: every definition of object 5.
 */
export function referredHeaders(streams: number, definitions: number): Uint8Array {
  const objects: [number, string][] = Array.from({ length: definitions }, () => [5, 'null']);
  return objectsPdf(objects, Array.from({ length: streams }, (_, i) => [10 + i, '/N 5 0 R /First 5 0 R']));
}

/**
 * `streams` streams without /Type whose /N and /First refer each to an object of its own, defined once as a
 * reference to object 5; object 5 has `definitions` definitions, each a reference to an object that is not defined.
 */
export function hubHeaders(streams: number, definitions: number): Uint8Array {
  const objects: [number, string][] = Array.from({ length: definitions }, (_, j) => [5, `${2_000_000 + j} 0 R`]);
  for (let i = 0; i < streams; i += 1) objects.push([1_000_000 + i, '5 0 R']);
  return objectsPdf(objects, Array.from({ length: streams }, (_, i) => [10 + i, `/N ${1_000_000 + i} 0 R /First ${1_000_000 + i} 0 R`]));
}

/**
 * One stream without /Type whose /N refers to object 7 (8 definitions: the numbers 1 to 8, so 8 candidates) and
 * whose /First refers to object 5, `total` definitions in all. `kind`: `null` gives object 5 every other definition,
 * each `null`; `references` makes each of them a reference to a different object that is not defined; `paths` gives
 * object 5 about √n definitions referring to objects x, each of which has about √n definitions referring to the
 * same √n objects y (each `null`), so that every definition of a y is reached by every path.
 */
export function longestWalk(kind: 'null' | 'references' | 'paths', total: number): Uint8Array {
  const objects: [number, string][] = Array.from({ length: 8 }, (_, i) => [7, `${i + 1}`]);
  const room = total - 3 - 8 - 1;
  if (kind === 'null') for (let i = 0; i < room; i += 1) objects.push([5, 'null']);
  else if (kind === 'references') for (let i = 0; i < room; i += 1) objects.push([5, `${1_000_000 + i} 0 R`]);
  else {
    const g = Math.floor(Math.sqrt(room));
    const f = Math.floor((room - g) / (g + 1));
    for (let i = 0; i < f; i += 1) objects.push([5, `${1_000_000 + i} 0 R`]);
    for (let i = 0; i < f; i += 1) for (let j = 0; j < g; j += 1) objects.push([1_000_000 + i, `${2_000_000 + j} 0 R`]);
    for (let j = 0; j < g; j += 1) objects.push([2_000_000 + j, 'null']);
  }
  return objectsPdf(objects, [[10, '/N 7 0 R /First 5 0 R']]);
}
