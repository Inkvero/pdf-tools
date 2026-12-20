// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A merged file built one input at a time. Each input is opened with the same reading as `open()`, and what its pages
// reach is copied into written bytes with slots for its references (copy.ts); its buffer is let go when `add`
// returns. Objects equal to one kept already are kept once. Nothing is numbered before `finish`, which numbers the
// objects in a fixed walk and writes the file:
//
// - `%PDF-1.7`, the catalog (object 1), the page tree (object 2, every page in order as its kids), then the inputs'
//   objects in the order of their walks: an object is numbered where the first input that reaches it reaches it;
// - a classic cross-reference table, and a trailer with `/Size`, `/Root` and `/ID`, whose two halves are both the first
//   16 bytes of the SHA-256 of the file before its cross-reference table. No Info dictionary, no date, no randomness.
//
// The bookkeeping, so that an input can be taken out again: every input keeps the list of the objects it reaches
// (each once, in walk order), and every kept object the number of inputs whose list holds it. Since an object is
// numbered only by these lists, and equal objects are written alike whichever input kept one first, a merger without
// an input writes the same bytes as one that never had it.

import { createHash } from 'node:crypto';
import { analyseWith, readPages, type PageNode } from './document.ts';
import { copyInput, PAGE_DROPS, ROOT, type Chunk, type CopiedInput, type KeptIndex } from './copy.ts';
import { PdfToolsError, reported } from './errors.ts';
import { readArguments, readCallOptions, readLimits, type OptionsSnapshot } from './options.ts';
import type { Limits } from './types.ts';
import { drive, Work } from './work.ts';

export interface MergerOptions {
  /** Add a blank A4 portrait page after each input with an odd number of pages. */
  padToEven?: boolean;
  /** The limits each input is read under, and the time limit of each call. */
  limits?: Partial<Limits>;
}

/** The options of one call: its abort signal and its time limit. */
export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** One input in the merger. */
interface Input {
  id: number;
  /** Every object it reaches, by id, each once, in the order of its walk. */
  order: Int32Array;
  /** Its pages by id, in order, then the padding page if there is one. */
  pages: Int32Array;
  padded: boolean;
}

const grow = (a: Int32Array<ArrayBuffer>, n: number): Int32Array<ArrayBuffer> => {
  if (n <= a.length) return a;
  const next = new Int32Array(Math.max(n, a.length * 2));
  next.set(a);
  return next;
};

/** The objects kept, by id: one chunk per input that added any, and for each object how many inputs reach it. */
class Store implements KeptIndex {
  count = 0;
  readonly chunks: Chunk[] = [];
  /** Per id: the chunk that holds it, and the number of inputs whose list holds it. */
  chunkOf = new Int32Array(1024);
  owners = new Int32Array(1024);
  /** Content key to id. */
  readonly index = new Map<string, number>();

  find(key: string): number | undefined {
    return this.index.get(key);
  }

  /** Takes in an input's objects; no step can fail or be stopped. */
  commit(copied: CopiedInput): void {
    const { chunk } = copied;
    if (chunk.first !== this.count) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'commit' });
    const end = this.count + chunk.count;
    this.chunkOf = grow(this.chunkOf, end);
    this.owners = grow(this.owners, end);
    const c = this.chunks.length;
    this.chunks.push(chunk);
    for (let k = 0; k < chunk.count; k += 1) {
      this.chunkOf[chunk.first + k] = c;
      const key = chunk.keys[k];
      if (key !== undefined) this.index.set(key, chunk.first + k);
    }
    this.count = end;
    for (const id of copied.order) this.owners[id] += 1;
  }
}

const HEADER = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
const CATALOG = '<</Type/Catalog/Pages 2 0 R>>';
/** Objects written between two steps of the cross-reference table. */
const XREF_STEP = 4096;
/** Bytes hashed between two steps. */
const HASH_STEP = 64 * 1024;

/** The trailer: `/Size`, `/Root`, `/ID` with both halves `id` (32 hex digits), and the offset of the table. */
const trailerText = (size: number, id: string, xrefAt: number): string => `trailer\n<</Size ${size}/Root 1 0 R/ID[<${id}><${id}>]>>\nstartxref\n${xrefAt}\n%%EOF\n`;

const digits = (n: number): number => (n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : n < 10000 ? 4 : n < 100000 ? 5 : String(n).length);

/** Writes the digits of a whole number at `at`; returns the offset after them. */
function putInt(out: Uint8Array, at: number, n: number): number {
  const len = digits(n);
  let i = at + len;
  let v = n;
  do {
    out[--i] = 0x30 + (v % 10);
    v = Math.floor(v / 10);
  } while (v > 0);
  return at + len;
}

function putText(out: Uint8Array, at: number, s: string): number {
  for (let i = 0; i < s.length; i += 1) out[at + i] = s.charCodeAt(i);
  return at + s.length;
}

const busyError = (): PdfToolsError => new PdfToolsError('INVALID_ARGUMENT', 'the merger is busy with another call', { path: 'merger' });
const finishedError = (): PdfToolsError => new PdfToolsError('INVALID_ARGUMENT', 'the merger has finished', { path: 'merger' });

export class Merger {
  private readonly limits: Limits;
  private readonly padToEven: boolean;
  private store = new Store();
  private readonly inputs: Input[] = [];
  private nextId = 0;
  private busy = false;
  private finished = false;

  constructor(options: MergerOptions = {}) {
    this.limits = readLimits(options.limits);
    this.padToEven = options.padToEven === true;
  }

  /** The pages the merged file has now, padding included. */
  get pages(): number {
    let n = 0;
    for (const input of this.inputs) n += input.pages.length;
    return n;
  }

  /**
   * Opens one input under the limits, copies what its pages reach, and lets its buffer go. An add that fails or is
   * stopped (time limit, abort) leaves the merger as it was before it.
   */
  async add(bytes: Uint8Array, call?: CallOptions): Promise<{ id: number; pages: number; padded: boolean }> {
    if (this.finished) throw finishedError();
    if (this.busy) throw busyError();
    this.busy = true;
    try {
      const { limits, signal } = readCallOptions(call, this.limits);
      const snapshot = readArguments(bytes, { limits, signal });
      const work = new Work(snapshot.limits, snapshot.signal);
      work.checkpoint();
      const copied = await drive(this.read(snapshot, work), work);
      // (Nothing runs between this check and the end of the commit, so an add either takes effect whole or not.)
      work.abortpoint();
      this.store.commit(copied);
      const id = this.nextId++;
      this.inputs.push({ id, order: copied.order, pages: copied.pages, padded: copied.padded });
      return { id, pages: copied.pages.length - (copied.padded ? 1 : 0), padded: copied.padded };
    } catch (error) {
      throw reported(error);
    } finally {
      this.busy = false;
    }
  }

  private *read(snapshot: OptionsSnapshot, work: Work): Generator<void, CopiedInput, void> {
    const { analysis, reader, catalog } = yield* analyseWith(snapshot, work);
    // The strings and streams of an encrypted file would be copied still encrypted.
    if (analysis.inspection.encrypted) {
      throw new PdfToolsError('ENCRYPTED', 'an encrypted file cannot be merged', { revision: analysis.inspection.encrypted.revision });
    }
    const leaves: PageNode[] = [];
    yield* readPages(reader, catalog, 0, leaves);
    return yield* copyInput(reader, work, catalog, leaves, this.store, { padToEven: this.padToEven, pageDrops: PAGE_DROPS });
  }

  /** Writes the merged file. A finish that fails or is stopped leaves the merger as it was; after one that ends, the merger takes no more calls. */
  async finish(call?: CallOptions): Promise<Uint8Array> {
    if (this.finished) throw finishedError();
    if (this.busy) throw busyError();
    this.busy = true;
    try {
      const { limits, signal } = readCallOptions(call, this.limits);
      const work = new Work(limits, signal);
      work.checkpoint();
      if (this.inputs.length === 0) throw new PdfToolsError('INVALID_ARGUMENT', 'nothing was added to the merger', { path: 'merger' });
      const bytes = await drive(this.write(work), work);
      work.abortpoint();
      this.finished = true;
      // What the file was written from is not needed any more.
      this.store = new Store();
      this.inputs.length = 0;
      return bytes;
    } catch (error) {
      throw reported(error);
    } finally {
      this.busy = false;
    }
  }

  /**
   * The merged file, in steps: per 4,096 objects numbered, per object measured, per object written, per 4,096 table
   * entries and per 64 KB hashed, each with a checkpoint of `work`.
   */
  private *write(work: Work): Generator<void, Uint8Array, void> {
    const { store } = this;
    // 1. Numbers: 1 the catalog, 2 the page tree, then each input's objects in the order of its walk.
    const num = new Int32Array(store.count);
    const byNum = new Int32Array(store.count + 3);
    let next = 3;
    let pageCount = 0;
    let steps = 0;
    for (const input of this.inputs) {
      pageCount += input.pages.length;
      for (const id of input.order) {
        if (num[id] === 0) {
          num[id] = next;
          byNum[next] = id;
          next += 1;
        }
        if ((++steps & (XREF_STEP - 1)) === 0) {
          work.checkpoint();
          yield;
        }
      }
    }
    const last = next - 1;
    const numberOf = (id: number): number => {
      const n = id === ROOT ? 2 : num[id];
      if (n === 0) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'slot' });
      return n;
    };

    // 2. The length of everything before the cross-reference table.
    let size = HEADER.length;
    size += digits(1) + 7 + CATALOG.length + 8;
    // `<</Type/Pages/Kids[` ... `]/Count n>>`: each kid `n 0 R`, one space between.
    let kids = 0;
    for (const input of this.inputs) {
      for (const id of input.pages) kids += digits(numberOf(id)) + 4;
      work.checkpoint();
      yield;
    }
    const pagesBody = '<</Type/Pages/Kids['.length + kids + Math.max(0, pageCount - 1) + ']/Count '.length + digits(pageCount) + '>>'.length;
    size += digits(2) + 7 + pagesBody + 8;
    for (let n = 3; n <= last; n += 1) {
      const id = byNum[n];
      const chunk = store.chunks[store.chunkOf[id]];
      const k = id - chunk.first;
      let length = chunk.bodyAt[k + 1] - chunk.bodyAt[k];
      for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) length += digits(numberOf(chunk.slots[s + 1])) + 4;
      const data = chunk.data[k];
      if (data !== undefined) length += 8 + data.length + 10;
      size += digits(n) + 7 + length + 8;
      work.checkpoint();
      yield;
    }
    const xrefAt = size;
    const entries = last + 1;
    const xrefLength = `xref\n0 ${entries}\n`.length + 20 * entries;
    const trailerLength = trailerText(entries, '0'.repeat(32), xrefAt).length;
    const out = new Uint8Array(size + xrefLength + trailerLength);
    const offsets = new Float64Array(entries);

    // 3. The objects.
    let at = putText(out, 0, HEADER);
    offsets[1] = at;
    at = putText(out, at, `1 0 obj\n${CATALOG}\nendobj\n`);
    offsets[2] = at;
    at = putText(out, at, '2 0 obj\n<</Type/Pages/Kids[');
    let first = true;
    for (const input of this.inputs) {
      for (const id of input.pages) {
        if (!first) out[at++] = 0x20;
        first = false;
        at = putInt(out, at, numberOf(id));
        at = putText(out, at, ' 0 R');
      }
      work.checkpoint();
      yield;
    }
    at = putText(out, at, ']/Count ');
    at = putInt(out, at, pageCount);
    at = putText(out, at, '>>\nendobj\n');
    for (let n = 3; n <= last; n += 1) {
      offsets[n] = at;
      const id = byNum[n];
      const chunk = store.chunks[store.chunkOf[id]];
      const k = id - chunk.first;
      at = putInt(out, at, n);
      at = putText(out, at, ' 0 obj\n');
      let from = chunk.bodyAt[k];
      const end = chunk.bodyAt[k + 1];
      for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) {
        const to = chunk.bodyAt[k] + chunk.slots[s];
        out.set(chunk.bodies.subarray(from, to), at);
        at += to - from;
        from = to;
        at = putInt(out, at, numberOf(chunk.slots[s + 1]));
        at = putText(out, at, ' 0 R');
      }
      out.set(chunk.bodies.subarray(from, end), at);
      at += end - from;
      const data = chunk.data[k];
      if (data !== undefined) {
        at = putText(out, at, '\nstream\n');
        out.set(data, at);
        at += data.length;
        at = putText(out, at, '\nendstream');
      }
      at = putText(out, at, '\nendobj\n');
      work.checkpoint();
      yield;
    }
    if (at !== xrefAt) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'length' });

    // 4. The cross-reference table: 20 bytes an entry.
    at = putText(out, at, 'xref\n0 ');
    at = putInt(out, at, entries);
    at = putText(out, at, '\n0000000000 65535 f \n');
    for (let n = 1; n < entries; n += 1) {
      const o = String(offsets[n]);
      for (let i = o.length; i < 10; i += 1) out[at++] = 0x30;
      at = putText(out, at, o);
      at = putText(out, at, ' 00000 n \n');
      if ((n & (XREF_STEP - 1)) === 0) {
        work.checkpoint();
        yield;
      }
    }

    // 5. The trailer, with /ID from the file before its cross-reference table.
    const hash = createHash('sha256');
    for (let i = 0; i < xrefAt; i += HASH_STEP) {
      hash.update(out.subarray(i, Math.min(xrefAt, i + HASH_STEP)));
      work.checkpoint();
      yield;
    }
    at = putText(out, at, trailerText(entries, hash.digest('hex').slice(0, 32).toUpperCase(), xrefAt));
    if (at !== out.length) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'length' });
    return out;
  }
}
