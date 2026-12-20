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
//
// Each input is checked against the form a merge accepts (mergeable.ts) as it is read and copied, and the limits of
// the merged file are checked before the work that would pass them: its pages before an input's pages are copied,
// its objects as they are copied, its bytes before an input's objects are kept. Inputs are only ever added, so the
// numbers an input's objects get, and so the exact length of the file, are known when it is added.

import { createHash } from 'node:crypto';
import { analyseWith, readPages, type PageNode } from './document.ts';
import { copyInput, ROOT, type Chunk, type CopiedInput, type KeptIndex } from './copy.ts';
import { damaged, limitError, PdfToolsError, reported } from './errors.ts';
import { checkDocument, Findings, InputRules, PAGE_DROPS } from './mergeable.ts';
import { DEFAULT_MERGE_LIMITS, readArguments, readCallOptions, readLimits, type OptionsSnapshot } from './options.ts';
import type { Limits, MergeLimits } from './types.ts';
import { drive, Work } from './work.ts';

export interface MergerOptions {
  /** Add a blank A4 portrait page after each input with an odd number of pages. */
  padToEven?: boolean;
  /** The limits each input is read under, and the time limit of each call. */
  limits?: Partial<Limits>;
  /** The limits of the merged file. */
  merge?: Partial<MergeLimits>;
}

/** The options of one call: its abort signal and its time limit. */
export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A time limit that runs over several calls: since `started` (`performance.now()`), `timeoutMs`. */
export interface Clock {
  started: number;
  timeoutMs: number;
}

/** What `add` reports about an input. */
export interface Added {
  id: number;
  /** Its pages, without the padding page. */
  pages: number;
  padded: boolean;
  /** What was left out of it. */
  findings: Findings;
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
/** The page tree's dictionary before its kids, and between its kids and its count. */
const KIDS_OPEN = '<</Type/Pages/Kids[';
const KIDS_CLOSE = ']/Count ';
/** Objects written between two steps of the cross-reference table. */
const XREF_STEP = 4096;
/** Bytes hashed between two steps. */
const HASH_STEP = 64 * 1024;

/** The trailer: `/Size`, `/Root`, `/ID` with both halves `id` (32 hex digits), and the offset of the table. */
const trailerText = (size: number, id: string, xrefAt: number): string => `trailer\n<</Size ${size}/Root 1 0 R/ID[<${id}><${id}>]>>\nstartxref\n${xrefAt}\n%%EOF\n`;

const digits = (n: number): number => (n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : n < 10000 ? 4 : n < 100000 ? 5 : String(n).length);

/**
 * The layout of a merged file whose objects 3 to `last` take `body` bytes (each `n 0 obj` to `endobj` and its
 * line end) and whose `pages` kids take `kids` bytes (each `n 0 R`): where its cross-reference table starts, and its
 * length.
 */
function layout(body: number, kids: number, pages: number, last: number): { xrefAt: number; length: number } {
  const pagesBody = KIDS_OPEN.length + kids + Math.max(0, pages - 1) + KIDS_CLOSE.length + digits(pages) + '>>'.length;
  const xrefAt = HEADER.length + (digits(1) + 7 + CATALOG.length + 8) + (digits(2) + 7 + pagesBody + 8) + body;
  const entries = last + 1;
  const length = xrefAt + `xref\n0 ${entries}\n`.length + 20 * entries + trailerText(entries, '0'.repeat(32), xrefAt).length;
  return { xrefAt, length };
}

/** What an input adds to the merged file's numbers and layout, worked out before it is kept. */
interface Measured {
  /** The numbers of its new objects, by their place in its chunk. */
  numbers: Int32Array;
  /** The next number after them. */
  next: number;
  body: number;
  kids: number;
  /** The length of the merged file with it. */
  length: number;
}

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

/** The budget of one call: its own time limit, or what is left of `clock`'s, whichever ends first. */
function callWork(limits: Limits, signal: AbortSignal | undefined, clock: Clock | undefined): Work {
  if (clock !== undefined && clock.started + clock.timeoutMs <= performance.now() + limits.timeoutMs) {
    return new Work({ ...limits, timeoutMs: clock.timeoutMs }, signal, clock.started);
  }
  return new Work(limits, signal);
}

export class Merger {
  private readonly limits: Limits;
  private readonly mergeLimits: MergeLimits;
  private readonly padToEven: boolean;
  private store = new Store();
  private readonly inputs: Input[] = [];
  private nextId = 0;
  private busy = false;
  private finished = false;
  // ---- the numbers and the layout of the merged file as it is now ----
  /** Per id: the object's number in the merged file. */
  private numbers = new Int32Array(1024);
  /** The next number to give (1 is the catalog, 2 the page tree). */
  private next = 3;
  private body = 0;
  private kids = 0;
  private pageCount = 0;

  constructor(options: MergerOptions = {}) {
    this.limits = readLimits(options.limits);
    this.mergeLimits = { ...DEFAULT_MERGE_LIMITS, ...options.merge };
    this.padToEven = options.padToEven === true;
  }

  /** The pages the merged file has now, padding included. */
  get pages(): number {
    return this.pageCount;
  }

  /** The exact length `finish` would give now. */
  get size(): number {
    return layout(this.body, this.kids, this.pageCount, this.next - 1).length;
  }

  /**
   * Opens one input under the limits, checks it against the form a merge accepts, copies what its pages reach, and
   * lets its buffer go. An add that fails or is stopped (time limit, abort) leaves the merger as it was before it.
   * With `clock`, the call also ends within that time limit.
   */
  async add(bytes: Uint8Array, call?: CallOptions, clock?: Clock): Promise<Added> {
    if (this.finished) throw finishedError();
    if (this.busy) throw busyError();
    this.busy = true;
    try {
      const { limits, signal } = readCallOptions(call, this.limits);
      if (this.inputs.length >= this.mergeLimits.maxInputs) throw limitError('maxInputs', this.mergeLimits.maxInputs, `more than ${this.mergeLimits.maxInputs} inputs`);
      const snapshot = readArguments(bytes, { limits, signal });
      const work = callWork(snapshot.limits, snapshot.signal, clock);
      work.checkpoint();
      const { copied, findings, measured } = await drive(this.read(snapshot, work), work);
      // (Nothing runs between this check and the end of the commit, so an add either takes effect whole or not.)
      work.abortpoint();
      this.store.commit(copied);
      this.numbers = grow(this.numbers, this.store.count);
      this.numbers.set(measured.numbers, copied.chunk.first);
      this.next = measured.next;
      this.body += measured.body;
      this.kids += measured.kids;
      this.pageCount += copied.pages.length;
      const id = this.nextId++;
      this.inputs.push({ id, order: copied.order, pages: copied.pages, padded: copied.padded });
      return { id, pages: copied.pages.length - (copied.padded ? 1 : 0), padded: copied.padded, findings };
    } catch (error) {
      throw reported(error);
    } finally {
      this.busy = false;
    }
  }

  private *read(snapshot: OptionsSnapshot, work: Work): Generator<void, { copied: CopiedInput; findings: Findings; measured: Measured }, void> {
    const { analysis, reader, catalog } = yield* analyseWith(snapshot, work);
    const leaves: PageNode[] = [];
    const { regular } = yield* readPages(reader, catalog, 0, leaves);
    const findings = yield* checkDocument(reader, analysis, catalog, leaves, regular, work);
    const { maxMergedPages, maxMergedObjects, maxMergedBytes } = this.mergeLimits;
    const padded = this.padToEven && leaves.length % 2 === 1;
    if (this.pageCount + leaves.length + (padded ? 1 : 0) > maxMergedPages) throw limitError('maxMergedPages', maxMergedPages, 'the merged file would have too many pages');
    const copied = yield* copyInput(reader, work, catalog, leaves, this.store, {
      padToEven: this.padToEven,
      pageDrops: PAGE_DROPS,
      rules: new InputRules(reader, leaves, findings),
      objects: { room: maxMergedObjects - (this.next - 1), limit: maxMergedObjects },
    });
    // A lookup on the way that found an object only by repairing the file.
    if (reader.repaired) throw damaged('repaired file');
    const measured = yield* this.measure(copied, work);
    if (measured.length > maxMergedBytes) throw limitError('maxMergedBytes', maxMergedBytes, 'the merged file would be too large');
    return { copied, findings, measured };
  }

  /**
   * The numbers an input's new objects get (in the order its walk first reaches them, after every object kept
   * before), and the length of the merged file with them; one step per 4,096 objects numbered and per object
   * measured.
   */
  private *measure(copied: CopiedInput, work: Work): Generator<void, Measured, void> {
    const { chunk, order, pages } = copied;
    const { first } = chunk;
    const numbers = new Int32Array(chunk.count);
    let next = this.next;
    let steps = 0;
    for (const id of order) {
      if (id >= first && numbers[id - first] === 0) numbers[id - first] = next++;
      if ((++steps & (XREF_STEP - 1)) === 0) {
        work.checkpoint();
        yield;
      }
    }
    const numberOf = (id: number): number => {
      const n = id === ROOT ? 2 : id >= first ? numbers[id - first] : this.numbers[id];
      if (!(n > 0)) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'slot' });
      return n;
    };
    let body = 0;
    for (let k = 0; k < chunk.count; k += 1) {
      let length = chunk.bodyAt[k + 1] - chunk.bodyAt[k];
      for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) length += digits(numberOf(chunk.slots[s + 1])) + 4;
      const data = chunk.data[k];
      if (data !== undefined) length += 8 + data.length + 10;
      body += digits(numberOf(first + k)) + 7 + length + 8;
      work.checkpoint();
      yield;
    }
    let kids = 0;
    for (const id of pages) kids += digits(numberOf(id)) + 4;
    const { length } = layout(this.body + body, this.kids + kids, this.pageCount + pages.length, next - 1);
    return { numbers, next, body, kids, length };
  }

  /**
   * Writes the merged file. A finish that fails or is stopped leaves the merger as it was; after one that ends, the
   * merger takes no more calls. With `clock`, the call also ends within that time limit.
   */
  async finish(call?: CallOptions, clock?: Clock): Promise<Uint8Array> {
    if (this.finished) throw finishedError();
    if (this.busy) throw busyError();
    this.busy = true;
    try {
      const { limits, signal } = readCallOptions(call, this.limits);
      const work = callWork(limits, signal, clock);
      work.checkpoint();
      if (this.inputs.length === 0) throw new PdfToolsError('INVALID_ARGUMENT', 'nothing was added to the merger', { path: 'merger' });
      const bytes = await drive(this.write(work), work);
      // The length worked out as each input was added is the length written.
      if (bytes.length !== this.size) throw new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason: 'size' });
      work.abortpoint();
      this.finished = true;
      // What the file was written from is not needed any more.
      this.store = new Store();
      this.inputs.length = 0;
      this.numbers = new Int32Array(0);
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
    // `<</Type/Pages/Kids[` ... `]/Count n>>`: each kid `n 0 R`, one space between.
    let kids = 0;
    for (const input of this.inputs) {
      for (const id of input.pages) kids += digits(numberOf(id)) + 4;
      work.checkpoint();
      yield;
    }
    let body = 0;
    for (let n = 3; n <= last; n += 1) {
      const id = byNum[n];
      const chunk = store.chunks[store.chunkOf[id]];
      const k = id - chunk.first;
      let length = chunk.bodyAt[k + 1] - chunk.bodyAt[k];
      for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) length += digits(numberOf(chunk.slots[s + 1])) + 4;
      const data = chunk.data[k];
      if (data !== undefined) length += 8 + data.length + 10;
      body += digits(n) + 7 + length + 8;
      work.checkpoint();
      yield;
    }
    const { xrefAt, length } = layout(body, kids, pageCount, last);
    const entries = last + 1;
    const out = new Uint8Array(length);
    const offsets = new Float64Array(entries);

    // 3. The objects.
    let at = putText(out, 0, HEADER);
    offsets[1] = at;
    at = putText(out, at, `1 0 obj\n${CATALOG}\nendobj\n`);
    offsets[2] = at;
    at = putText(out, at, `2 0 obj\n${KIDS_OPEN}`);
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
    at = putText(out, at, KIDS_CLOSE);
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
