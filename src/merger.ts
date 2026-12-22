// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A merged file built one input at a time. Each input is opened with the same reading as `open()`, and what its pages
// reach is copied into written bytes with slots for its references (copy.ts); its buffer is let go when `add`
// returns. Objects equal to one kept already are kept once. Nothing is numbered before `finish`, which numbers the
// objects in a fixed walk and writes the file:
//
// - `%PDF-1.7`, the catalog (object 1), the page tree (object 2, every page in order as its kids), then the inputs'
//   objects in the order of their walks: an object is numbered where the first input that reaches it reaches it;
// - when the merged file claims PDF/A-2b (merge-pdfa.ts): then the objects of the first input's output intent that
//   no page reaches, in the order of its walk, and last the XMP packet; the catalog names both, and `/Lang` when
//   every input has the same one;
// - a classic cross-reference table, and a trailer with `/Size`, `/Root` and `/ID`, whose two halves are both the first
//   16 bytes of the SHA-256 of the file before its cross-reference table. No Info dictionary, no date, no randomness.
//
// Each input that allows the claim has its own output intent copied after its pages, kept but written only when it is
// the first input's: the decision, and so the objects written, are a function of the inputs present.
//
// The bookkeeping, so that an input can be taken out again: every input keeps the list of the objects its pages
// reach (each once, in walk order) and the list of those only its output intent reaches, and every kept object the
// number of lists that hold it. Since an object is numbered only by these lists, and equal objects are written alike
// whichever input kept one first, a merger without an input writes the same bytes as one that never had it.
//
// The exact length of the file is known at every step without numbering anything. The bytes of an object that do not
// depend on numbers are summed once; what does is the digits of the numbers: those of each object's own number, a
// sum over 3 to the last number, and those of each reference, which are the digits of its target's number. So each
// object written keeps how many references lead to it (from the objects written, and from the page tree for a page),
// each input how many objects are numbered where its walk reaches them and how many references lead to those, and
// the length is a sum over the inputs: the objects of an input whose numbers all have the same count of digits add
// that count for each reference to them, and the few inputs whose numbers pass a power of ten are walked. When an
// input is taken out, an object it numbered that another input reaches is numbered where the next input that
// reaches it reaches it: each object reached by several inputs keeps the list of them.
//
// Each input is checked against the form a merge accepts (mergeable.ts) as it is read and copied, and the limits of
// the merged file are checked before the work that would pass them: its pages before an input's pages are copied,
// its objects and bytes as they are copied (each object as it is kept, by what it adds at least) and again, exactly,
// before they are kept. For `merge`, whose inputs only come in, the objects and bytes are counted after each input
// without what a later input can take away (the PDF/A objects, `/Lang`), and the whole file is checked before it is
// written.

import { createHash } from 'node:crypto';
import { analyse, readPages, type PageNode, type Reading } from './document.ts';
import { copyInput, ROOT, type Chunk, type CopiedInput, type KeptIndex } from './copy.ts';
import { damaged, limitError, PdfToolsError, reported } from './errors.ts';
import { foldPdfa, NO_FACTS, readClaims, readLang, readPdfaFacts, startPdfa, XMP_DICT, XMP_PACKET, type PdfaFacts, type PdfaState } from './merge-pdfa.ts';
import { checkDocument, Findings, InputRules, PAGE_DROPS } from './mergeable.ts';
import { DEFAULT_MERGE_LIMITS, readArguments, readCallOptions, readLimits, type OptionsSnapshot } from './options.ts';
import type { Limits, MergeLimits, MergePdfaReason } from './types.ts';
import { drive, Work } from './work.ts';

export interface MergerOptions {
  /** Add a blank A4 portrait page after each input with an odd number of pages. */
  padToEven?: boolean;
  /** The limits each input is read under, and the time limit of each call. */
  limits?: Partial<Limits>;
  /** The limits of the merged file. */
  merge?: Partial<MergeLimits>;
  /** `'keep'` (default): claim PDF/A-2b when every input allows it; `'drop'`: never. */
  pdfa?: 'keep' | 'drop';
  /**
   * How `maxMergedObjects` and `maxMergedBytes` are checked. `'as-it-stands'` (default, `createMerger`): after each
   * add, on the merged file as it is then. `'finished'` (`merge`, whose inputs only come in): after each add, on what
   * no later add can take away, which is the file without its PDF/A objects and without `/Lang`; and on the whole
   * file when `finish` starts. Since that part of the file only grows, an add refused is one the finished file would
   * be refused for too, and a finished file within the limits is never refused.
   */
  mergedLimits?: 'as-it-stands' | 'finished';
}

/** What the merged file claims and carries, as the inputs present decide it. */
export interface Outcome {
  /** Whether it claims PDF/A-2b. */
  pdfa: boolean;
  /** Why it does not, and the input that decided it (null: none did), when it does not. */
  reason: MergePdfaReason | null;
  input: number | null;
  /** Whether it carries `/Lang` (every input has the same one). */
  lang: boolean;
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
  /** Every object its pages reach, by id, each once, in the order of its walk. */
  order: Int32Array;
  /** Its pages by id, in order, then the padding page if there is one. */
  pages: Int32Array;
  padded: boolean;
  /** Its output intent, copied when it allows the claim: the intent's id, and what it reaches beyond the pages. */
  intent: { root: number; order: Int32Array } | undefined;
  /** What it brings to the PDF/A decision (without the intent's value, which is the input's). */
  facts: PdfaFacts;
  lang: string | null;
  /** Its `/Lang` and its output condition as the merger shares them (see `Merger.texts`): each with its key. */
  texts: Shared[];
  /** The objects numbered where its walk reaches them (no input before it reaches them), and the references to them. */
  count: number;
  refs: number;
  /** The number of the first of them, as the length was last worked out. */
  base: number;
}

/** A text an input holds, as the merger shares it: the string, and its SHA-256. */
interface Shared {
  key: string;
  value: string;
}

const grow = (a: Int32Array<ArrayBuffer>, n: number): Int32Array<ArrayBuffer> => {
  if (n <= a.length) return a;
  const next = new Int32Array(Math.max(n, a.length * 2));
  next.set(a);
  return next;
};

const internal = (reason: string): PdfToolsError => new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason });

/** Characters of a text hashed between two steps. */
const TEXT_STEP = 1 << 20;

/** The SHA-256 (hex) of text `s`, one byte per character, in steps of TEXT_STEP characters with a checkpoint between two. */
export function* textDigest(s: string, work: Work): Generator<void, string, void> {
  const hash = createHash('sha256');
  for (let at = 0; at < s.length; at += TEXT_STEP) {
    if (at > 0) {
      work.checkpoint();
      yield;
    }
    hash.update(s.slice(at, at + TEXT_STEP), 'latin1');
  }
  return hash.digest('hex');
}

/** Whether the merged file, as `state` decides, claims PDF/A-2b and so carries the first input's output intent `intent`. */
const carriesIntent = (state: PdfaState, intent: Input['intent']): intent is NonNullable<Input['intent']> => state.broken === undefined && state.count > 0 && intent !== undefined;

/**
 * The bytes object `k` of `chunk` takes in the merged file besides the digits of numbers: `n 0 obj`'s ` 0 obj` and
 * its line end, its bytes, ` 0 R` after each reference (and `2`, the page tree's number, for one to the page tree),
 * its stream data with `stream` and `endstream`, and `endobj` with its line ends.
 */
function fixedLength(chunk: Chunk, k: number): number {
  let length = 15 + chunk.bodyAt[k + 1] - chunk.bodyAt[k];
  for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) length += chunk.slots[s + 1] === ROOT ? 5 : 4;
  const data = chunk.data[k];
  if (data !== undefined) length += 18 + data.length;
  return length;
}

/** The objects kept, by id: one chunk per input that added any. */
class Store implements KeptIndex {
  count = 0;
  readonly chunks: (Chunk | undefined)[] = [];
  /** Per chunk: how many of its objects are still kept. */
  readonly alive: number[] = [];
  /** Per id: the chunk that holds it. */
  chunkOf = new Int32Array(1024);
  /** Per id: how many lists of the inputs present hold it (their pages' and their output intent's). */
  owners = new Int32Array(1024);
  /** Per id: how many inputs present have pages that reach it; the merged file writes it among the pages' objects when there are any. */
  pageOwners = new Int32Array(1024);
  /** Per id, while pages reach it: the input whose walk numbers it, and how many references lead to it (from the page tree for a page). */
  home = new Int32Array(1024);
  refs = new Int32Array(1024);
  /**
   * Per id, as the length was last worked out: the number of an object numbered by an input whose numbers pass a
   * power of ten (only those are written), so that a reference to it costs one lookup.
   */
  numbers = new Int32Array(1024);
  /** Content key to id. */
  index = new Map<string, number>();
  /** While `takeOut` lets objects go: the keys they leave in `index`, each with its id (`dropKeys` takes them out). */
  private dropping: (string | number)[] | undefined;
  /**
   * For each object the pages of two inputs or more reach: the ids of those inputs, in order, from `head` on (some
   * may be of inputs taken out since, until the list is tidied).
   */
  readonly reachers = new Map<number, { ids: number[]; head: number }>();

  find(key: string): number | undefined {
    return this.index.get(key);
  }

  chunk(id: number): Chunk {
    const chunk = this.chunks[this.chunkOf[id]];
    if (chunk === undefined) throw internal('released');
    return chunk;
  }

  /** Takes in an input's objects; no step can fail or be stopped. */
  commit(copied: CopiedInput): void {
    const { chunk } = copied;
    if (chunk.first !== this.count) throw internal('commit');
    const end = this.count + chunk.count;
    this.chunkOf = grow(this.chunkOf, end);
    this.owners = grow(this.owners, end);
    this.pageOwners = grow(this.pageOwners, end);
    this.home = grow(this.home, end);
    this.refs = grow(this.refs, end);
    this.home.fill(-1, this.count, end);
    const c = this.chunks.length;
    this.chunks.push(chunk);
    this.alive.push(chunk.count);
    for (let k = 0; k < chunk.count; k += 1) {
      this.chunkOf[chunk.first + k] = c;
      const key = chunk.keys[k];
      if (key !== undefined) this.index.set(key, chunk.first + k);
    }
    this.count = end;
    for (const id of copied.order) this.owners[id] += 1;
    if (copied.intent) for (const id of copied.intent.order) this.owners[id] += 1;
  }

  /**
   * One list less holds object `id`; when none does, the object is let go (its stream data, its key, and its chunk with
   * the last of them). Between `startDropping` and `dropKeys`, the key is taken out of the index by `dropKeys`.
   */
  release(id: number): void {
    this.owners[id] -= 1;
    if (this.owners[id] > 0) return;
    const c = this.chunkOf[id];
    const chunk = this.chunks[c];
    if (chunk === undefined) throw internal('released');
    const k = id - chunk.first;
    chunk.data[k] = undefined;
    const key = chunk.keys[k];
    if (key !== undefined) {
      if (this.dropping !== undefined) this.dropping.push(key, id);
      else if (this.index.get(key) === id) this.index.delete(key);
    }
    chunk.keys[k] = undefined;
    this.alive[c] -= 1;
    if (this.alive[c] === 0) this.chunks[c] = undefined;
  }

  /** From here on, the keys of the objects let go are kept for `dropKeys`. */
  startDropping(): void {
    this.dropping = [];
  }

  /**
   * Takes the keys of the objects let go since `startDropping` out of the index, as `release` would one by one: one by
   * one when they are fewer than the objects the inputs present hold, else by a new index of the keys of those objects.
   * Either way the work is bounded by the keys taken out (at most two lookups for each), and the index then maps the
   * same keys to the same ids.
   */
  dropKeys(present: readonly Input[]): void {
    const dropped = this.dropping;
    if (dropped === undefined) throw internal('dropping');
    this.dropping = undefined;
    const keys = dropped.length / 2;
    let held = 0;
    for (const input of present) held += input.order.length + (input.intent === undefined ? 0 : input.intent.order.length);
    if (held >= keys) {
      for (let i = 0; i < dropped.length; i += 2) {
        const key = dropped[i] as string;
        if (this.index.get(key) === dropped[i + 1]) this.index.delete(key);
      }
      return;
    }
    // (Every object an input present holds is in its lists, and every object the index leads to is held by one.)
    const index = new Map<string, number>();
    const keep = (ids: Int32Array): void => {
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        const chunk = this.chunks[this.chunkOf[id]];
        if (chunk === undefined) throw internal('released');
        const key = chunk.keys[id - chunk.first];
        if (key !== undefined && this.index.get(key) === id) index.set(key, id);
      }
    };
    for (const input of present) {
      keep(input.order);
      if (input.intent !== undefined) keep(input.intent.order);
    }
    this.index = index;
  }
}

const HEADER = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';

/**
 * The catalog before `/Lang`: the page tree; when the file claims PDF/A, the XMP packet (`xmp`) and the output intent
 * (`intent`). The catalog is this, then `/Lang` when given (in hex, see `putHexSteps`), then `>>`.
 */
function catalogHead(xmp: number | undefined, intent: number | undefined): string {
  const pdfa = xmp === undefined || intent === undefined ? '' : `/Metadata ${xmp} 0 R/OutputIntents[${intent} 0 R]`;
  return `<</Type/Catalog/Pages 2 0 R${pdfa}`;
}

/** The length of the catalog that begins with `head`, with `/Lang<…>` when `lang` (bytes, one character each) is given. */
const catalogLength = (head: string, lang: string | null): number => head.length + (lang === null ? 0 : '/Lang<'.length + 2 * lang.length + '>'.length) + '>>'.length;

/** The catalog without the PDF/A entries and without `/Lang`: the shortest a merged file has. */
const BARE_CATALOG = catalogHead(undefined, undefined);

/** Bytes of the catalog's `/Lang` written between two steps. */
const LANG_STEP = 64 * 1024;

/** The hex digits, in upper case, as bytes. */
const HEX_DIGITS = new TextEncoder().encode('0123456789ABCDEF');

/**
 * Writes the hex digits (upper case) of `s`, bytes given one character each, at `at`, in parts of LANG_STEP bytes,
 * each followed by a checkpoint and a step; returns the offset after them.
 */
function* putHexSteps(out: Uint8Array, at: number, s: string, work: Work): Generator<void, number, void> {
  let o = at;
  for (let i = 0; i < s.length; ) {
    const end = Math.min(s.length, i + LANG_STEP / 2);
    for (; i < end; i += 1) {
      const b = s.charCodeAt(i) & 0xff;
      out[o++] = HEX_DIGITS[b >> 4];
      out[o++] = HEX_DIGITS[b & 15];
    }
    work.checkpoint();
    yield;
  }
  return o;
}

/** The XMP packet's object, between `n 0 obj` and `endobj`. */
const XMP_LENGTH = XMP_DICT.length + 8 + XMP_PACKET.length + 10;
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

/** The digits of the numbers 1 to `m`, all together. */
function digitsUpTo(m: number): number {
  let total = 0;
  for (let d = 1, low = 1; low <= m; d += 1, low *= 10) total += d * (Math.min(m, low * 10 - 1) - low + 1);
  return total;
}

/** Runs `steps` to the end at once, with no turn and no clock: for work bounded by a few inputs. */
function atOnce<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** What one more input changes, worked out before it is kept. */
interface Change {
  /** The input, with the objects numbered where its walk reaches them and the references to them. */
  input: Input;
  chunk: Chunk;
  /** Which of its new objects its pages reach (1), by their place in its chunk; the others are its output intent's. */
  paged: Uint8Array;
  /** The references to its new objects, by their place in its chunk. */
  freshRefs: Int32Array;
  /** Objects kept before that no page reached, which its pages reach: numbered where its walk reaches them. */
  joining: Set<number>;
  /** New references to objects kept before. */
  refDelta: Map<number, number>;
  /** New references to objects that inputs before it number, by input. */
  inputDelta: Map<Input, number>;
  /** Bytes of the objects that join the pages' objects, besides the digits of numbers. */
  fixed: number;
}

/** The objects and the exact length of a merged file. */
interface Extent {
  objects: number;
  length: number;
}

/**
 * The merged file's extent, and that of the part of it no later input can take away: the file without the PDF/A
 * objects (the output intent's objects no page reaches, the XMP packet, the catalog's entries for them) and without
 * `/Lang`. Its objects are numbered before the PDF/A objects, so leaving those out changes no number in it.
 */
interface Extents extends Extent {
  kept: Extent;
}

/** What an add works out before it is kept: the change, the PDF/A decision with it, and the merged file's extents. */
interface Measured extends Extents {
  change: Change;
  pdfa: PdfaState;
}

/** What the merged file writes after the pages' objects, as it stands: its catalog, and the PDF/A objects. */
interface Tail {
  /** The catalog before `/Lang` (`catalogHead`), and the `/Lang` it carries. */
  catalog: string;
  lang: string | null;
  /** The output intent's objects no page reaches, by id, with their numbers, in order. */
  intent: Map<number, number>;
  /** The XMP packet's number, when the file claims PDF/A. */
  xmp: number | undefined;
  /** Objects, and bytes of them. */
  count: number;
  body: number;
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

/** Throws `LIMIT_EXCEEDED` when `extent` passes `maxMergedObjects`, or else `maxMergedBytes`. */
function checkExtent(extent: Extent, limits: MergeLimits): void {
  if (extent.objects > limits.maxMergedObjects) throw limitError('maxMergedObjects', limits.maxMergedObjects, 'the merged file would have too many objects');
  if (extent.length > limits.maxMergedBytes) throw limitError('maxMergedBytes', limits.maxMergedBytes, 'the merged file would be too large');
}

export class Merger {
  private readonly limits: Limits;
  private readonly mergeLimits: MergeLimits;
  private readonly padToEven: boolean;
  private store = new Store();
  private readonly inputs: Input[] = [];
  private readonly byId = new Map<number, Input>();
  /**
   * The `/Lang` values and output conditions the inputs present hold, by their SHA-256: one string for each value, and
   * how many times inputs hold it. Equal values are then the same string, so the fold over the inputs that `remove`
   * makes compares them at once, however long they are.
   */
  private readonly texts = new Map<string, { value: string; held: number }>();
  private nextId = 0;
  private busy = false;
  private finished = false;
  private readonly pdfaOption: 'keep' | 'drop';
  private pdfa: PdfaState;
  // ---- the merged file as it is now ----
  /** The bytes of the pages' objects besides the digits of numbers. */
  private fixed = 0;
  /** The pages' objects (numbered from 3 on). */
  private written = 0;
  private pageCount = 0;
  /** Its exact length, and its objects. */
  private length = 0;
  private objects = 0;
  /** The exact length of the part of it no add takes away: without its PDF/A objects and without `/Lang`. */
  private keptLength = 0;
  private readonly mergedLimits: 'as-it-stands' | 'finished';

  constructor(options: MergerOptions = {}) {
    this.limits = readLimits(options.limits);
    this.mergeLimits = { ...DEFAULT_MERGE_LIMITS, ...options.merge };
    this.padToEven = options.padToEven === true;
    this.pdfaOption = options.pdfa ?? 'keep';
    this.pdfa = startPdfa(this.pdfaOption);
    this.mergedLimits = options.mergedLimits ?? 'as-it-stands';
  }

  /** What the merged file claims and carries with the inputs present. */
  get outcome(): Outcome {
    const { broken, lang } = this.pdfa;
    return { pdfa: broken === undefined && this.pdfa.count > 0, reason: broken?.reason ?? null, input: broken?.input ?? null, lang: lang !== null };
  }

  /** The pages the merged file has now, padding included; after a finish that ended, those of the file it wrote. */
  get pages(): number {
    return this.pageCount;
  }

  /** The exact length `finish` would give now (0 with no input); after a finish that ended, that of the file it wrote. */
  get size(): number {
    return this.length;
  }

  /**
   * The length of object `id` between `n 0 obj` and `endobj`, its references numbered by `numberOf`; `pending` is a
   * chunk not yet in the store.
   */
  private objectLength(id: number, numberOf: (id: number) => number, pending?: Chunk): number {
    const chunk = pending !== undefined && id >= pending.first ? pending : this.store.chunk(id);
    const k = id - chunk.first;
    let length = chunk.bodyAt[k + 1] - chunk.bodyAt[k];
    for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) length += digits(numberOf(chunk.slots[s + 1])) + 4;
    const data = chunk.data[k];
    if (data !== undefined) length += 8 + data.length + 10;
    return length;
  }

  /**
   * What is written after the pages' objects, numbered from `next`: with the claim, the objects of the first input's
   * output intent (`intent`) that are not among the pages' objects (`paged`), then the XMP packet. `pageNumber` gives
   * the number of one of the pages' objects, in one lookup. The objects of `intent` are in the store or in `pending`.
   * One step per 4,096 objects of the intent looked at, and per object measured.
   */
  private *tail(state: PdfaState, intent: Input['intent'], paged: (id: number) => boolean, pageNumber: (id: number) => number, next: number, pending?: Chunk): Generator<void, Tail, void> {
    const lang = state.lang;
    if (!carriesIntent(state, intent)) return { catalog: catalogHead(undefined, undefined), lang, intent: new Map(), xmp: undefined, count: 0, body: 0 };
    const extra = new Map<number, number>();
    let n = next;
    let steps = 0;
    for (const id of intent.order) {
      if (!paged(id) && !extra.has(id)) extra.set(id, n++);
      if ((++steps & (XREF_STEP - 1)) === 0) yield;
    }
    // (An object of `extra` is not among the pages' objects.)
    const numberOf = (id: number): number => {
      const v = id === ROOT ? 2 : paged(id) ? pageNumber(id) : (extra.get(id) ?? 0);
      if (!(v > 0)) throw internal('slot');
      return v;
    };
    let body = 0;
    for (const [id, num] of extra) {
      body += digits(num) + 7 + this.objectLength(id, numberOf, pending) + 8;
      yield;
    }
    const xmp = n++;
    body += digits(xmp) + 7 + XMP_LENGTH + 8;
    return { catalog: catalogHead(xmp, numberOf(intent.root)), lang, intent: extra, xmp, count: n - next, body };
  }

  /** The extents of the merged file as it is, at once (`lengthSteps`). */
  private lengthOf(): Extents {
    return atOnce(this.lengthSteps());
  }

  /**
   * The extents of the merged file: as it is, or with `change` (one more input) and the PDF/A decision `pdfa` with
   * it. A sum over the inputs, and a walk over those whose numbers pass a power of ten (at most one per power) and
   * over the PDF/A objects: each reference costs one lookup. One step per 4,096 objects walked, and as `tail` says.
   */
  private *lengthSteps(change?: Change, pdfa: PdfaState = this.pdfa): Generator<void, Extents, void> {
    const { store } = this;
    const added = change?.input;
    const first = change === undefined ? Number.MAX_SAFE_INTEGER : change.chunk.first;
    if (this.inputs.length === 0 && added === undefined) return { objects: 0, length: 0, kept: { objects: 0, length: 0 } };
    const firstInput = this.inputs.length > 0 ? this.inputs[0] : added!;
    // With the claim, the output intent's references to the pages' objects need their numbers: those of the inputs
    // walked are noted on the way.
    const noting = carriesIntent(pdfa, firstInput.intent);
    if (noting) store.numbers = grow(store.numbers, change === undefined ? store.count : first + change.chunk.count);
    const { numbers } = store;
    const refsOf = (id: number): number => (id >= first ? change!.freshRefs[id - first] : store.refs[id] + (change?.refDelta.get(id) ?? 0));
    const numbersHere = (input: Input, id: number): boolean =>
      input === added ? id >= first || change!.joining.has(id) : store.pageOwners[id] > 0 && store.home[id] === input.id;
    const paged = (id: number): boolean => (id >= first ? change!.paged[id - first] === 1 : store.pageOwners[id] > 0 || (change?.joining.has(id) ?? false));
    const homeOf = (id: number): Input => {
      if (added !== undefined && (id >= first || change!.joining.has(id))) return added;
      const home = this.byId.get(store.home[id]);
      if (home === undefined) throw internal('home');
      return home;
    };
    // The digits of every reference to the pages' objects.
    let refDigits = 0;
    let number = 3;
    const walked = new Set<Input>();
    /** Whether `input`'s numbers, from `number` on, pass a power of ten; if not, the digits of the references to them. */
    const spans = (input: Input, refs: number): boolean => {
      input.base = number;
      const { count } = input;
      if (count === 0) return false;
      const d = digits(number);
      if (d === digits(number + count - 1)) {
        refDigits += d * refs;
        number += count;
        return false;
      }
      return true;
    };
    /** The digits of each reference to `input`'s objects, from their numbers (noted when `noting`). */
    const walk = function* (input: Input): Generator<void, void, void> {
      walked.add(input);
      let n = number;
      let steps = 0;
      for (const id of input.order) {
        if (numbersHere(input, id)) {
          if (noting) numbers[id] = n;
          refDigits += refsOf(id) * digits(n++);
        }
        if ((++steps & (XREF_STEP - 1)) === 0) yield;
      }
      if (n !== number + input.count) throw internal('count');
      number = n;
    };
    for (const input of this.inputs) if (spans(input, input.refs)) yield* walk(input);
    if (change !== undefined) {
      for (const [input, d] of change.inputDelta) if (!walked.has(input)) refDigits += digits(input.base) * d;
      if (spans(change.input, change.input.refs)) yield* walk(change.input);
    }
    const lastPage = number - 1;
    // Only the length is worked out here, so a number with as many digits does: the numbers of an input that does not
    // pass a power of ten all have as many as its first.
    const pageNumber = (id: number): number => {
      const home = homeOf(id);
      return walked.has(home) ? numbers[id] : home.base;
    };
    const tail = yield* this.tail(pdfa, firstInput.intent, paged, pageNumber, lastPage + 1, change?.chunk);
    const pages = this.pageCount + (added?.pages.length ?? 0);
    const pagesBody = KIDS_OPEN.length + 4 * pages + Math.max(0, pages - 1) + KIDS_CLOSE.length + digits(pages) + '>>'.length;
    // The pages' objects, numbered 3 to lastPage.
    const body = this.fixed + (change?.fixed ?? 0) + digitsUpTo(lastPage) - digitsUpTo(2) + refDigits;
    /** The length of a file with a catalog of `catalog` bytes, `bytes` of objects after the page tree, and `objects` objects. */
    const lengthWith = (catalog: number, bytes: number, objects: number): number => {
      const xrefAt = HEADER.length + (digits(1) + 7 + catalog + 8) + (digits(2) + 7 + pagesBody + 8) + bytes;
      const entries = objects + 1;
      return xrefAt + `xref\n0 ${entries}\n`.length + 20 * entries + trailerText(entries, '0'.repeat(32), xrefAt).length;
    };
    const objects = lastPage + tail.count;
    return {
      objects,
      length: lengthWith(catalogLength(tail.catalog, tail.lang), body + tail.body, objects),
      kept: { objects: lastPage, length: lengthWith(catalogLength(BARE_CATALOG, null), body, lastPage) },
    };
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
      this.commit(copied, measured);
      const { input } = measured.change;
      return { id: input.id, pages: input.pages.length - (input.padded ? 1 : 0), padded: input.padded, findings };
    } catch (error) {
      throw reported(error);
    } finally {
      this.busy = false;
    }
  }

  private *read(snapshot: OptionsSnapshot, work: Work): Generator<void, { copied: CopiedInput; findings: Findings; measured: Measured }, void> {
    const reading: Partial<Reading> = {};
    const analysis = yield* analyse(snapshot, work, reading);
    const { reader, catalog } = reading;
    if (reader === undefined || catalog === undefined) throw internal('reading');
    const leaves: PageNode[] = [];
    const { regular } = yield* readPages(reader, catalog, 0, leaves, true);
    const { findings, inherited } = yield* checkDocument(reader, analysis, catalog, leaves, regular, work);
    const { maxMergedPages, maxMergedObjects, maxMergedBytes } = this.mergeLimits;
    const padded = this.padToEven && leaves.length % 2 === 1;
    if (this.pageCount + leaves.length + (padded ? 1 : 0) > maxMergedPages) throw limitError('maxMergedPages', maxMergedPages, 'the merged file would have too many pages');
    // What the input brings to the PDF/A decision, and the claims besides PDF/A it makes.
    findings.claims = yield* readClaims(analysis, work);
    const texts: Shared[] = [];
    const lang = yield* this.shared(readLang(reader, catalog), texts, work);
    // (The /Lang is decoded at once: a step of its own, apart from the profile's decoding.)
    work.checkpoint();
    yield;
    let facts = this.pdfaOption === 'keep' ? yield* readPdfaFacts(reader, analysis, catalog, work) : NO_FACTS;
    if (facts.condition !== null) facts = { ...facts, condition: yield* this.shared(facts.condition, texts, work) };
    // What the copy of the output intent finds is noted apart, and kept only when the intent is.
    const intentFindings = new Findings();
    const copied = yield* copyInput(reader, work, catalog, leaves, this.store, {
      padToEven: this.padToEven,
      pageDrops: PAGE_DROPS,
      rules: new InputRules(reader, leaves, findings),
      objects: { room: maxMergedObjects - (2 + this.written), limit: maxMergedObjects },
      // What the pages' new objects add only adds to the part of the file no add takes away, which is part of the
      // file as it stands: so the room for them is what that part leaves now.
      bytes: { room: maxMergedBytes - this.keptLength, limit: maxMergedBytes },
      inherited,
      intent: facts.breaks === undefined && facts.intent !== undefined ? { value: facts.intent, rules: new InputRules(reader, leaves, intentFindings) } : undefined,
    });
    if (copied.intent !== undefined) findings.absorb(intentFindings);
    // (The intent's value is the input's: only the copy needs it.) An intent outside the accepted form lets the input
    // merge as it would without the claim.
    const breaks = facts.breaks ?? (copied.intentRefused ? 'bad-output-intent' : copied.intent === undefined ? 'no-output-intent' : undefined);
    facts = { ...facts, intent: undefined, breaks };
    // A lookup on the way that found an object only by repairing the file.
    if (reader.repaired) throw damaged('repaired file');
    const measured = yield* this.measure(copied, facts, lang, texts, work);
    checkExtent(this.mergedLimits === 'finished' ? measured.kept : measured, this.mergeLimits);
    // A time limit that passed during the last step, or an abort, ends the add here, when the work ends.
    work.checkpoint();
    return { copied, findings, measured };
  }

  /**
   * What the input changes: the objects its pages reach that join the pages' objects (its new ones, and those kept
   * before for an output intent only), the references they add, and with them the PDF/A decision and the merged
   * file's objects and length. One step per 4,096 objects and references, and as `lengthSteps` says.
   */
  private *measure(copied: CopiedInput, facts: PdfaFacts, lang: string | null, texts: Shared[], work: Work): Generator<void, Measured, void> {
    const { store } = this;
    const { chunk, order, pages } = copied;
    const { first } = chunk;
    const paged = new Uint8Array(chunk.count);
    const freshRefs = new Int32Array(chunk.count);
    const joining = new Set<number>();
    const refDelta = new Map<number, number>();
    let fixed = 0;
    let count = 0;
    const refer = (id: number): void => {
      if (id >= first) freshRefs[id - first] += 1;
      else refDelta.set(id, (refDelta.get(id) ?? 0) + 1);
    };
    /** Object `k` of `c` joins the pages' objects; returns how many references it holds. */
    const join = (c: Chunk, k: number): number => {
      fixed += fixedLength(c, k);
      for (let s = c.slotAt[k]; s < c.slotAt[k + 1]; s += 2) if (c.slots[s + 1] !== ROOT) refer(c.slots[s + 1]);
      count += 1;
      return (c.slotAt[k + 1] - c.slotAt[k]) / 2;
    };
    let steps = 0;
    for (const id of order) {
      steps += 1;
      if (id >= first) {
        paged[id - first] = 1;
        steps += join(chunk, id - first);
      } else if (store.pageOwners[id] === 0) {
        joining.add(id);
        steps += join(store.chunk(id), id - store.chunk(id).first);
      }
      if (steps >= XREF_STEP) {
        steps = 0;
        work.checkpoint();
        yield;
      }
    }
    // Each page is a kid of the page tree.
    for (const id of pages) refer(id);
    let refs = 0;
    const inputDelta = new Map<Input, number>();
    for (const id of order) if (id >= first) refs += freshRefs[id - first];
    for (const [id, d] of refDelta) {
      if ((++steps & (XREF_STEP - 1)) === 0) yield;
      if (joining.has(id)) {
        refs += d;
        continue;
      }
      const home = this.byId.get(store.home[id]);
      if (home === undefined) throw internal('home');
      inputDelta.set(home, (inputDelta.get(home) ?? 0) + d);
    }
    work.checkpoint();
    yield;
    const input: Input = { id: this.nextId, order, pages, padded: copied.padded, intent: copied.intent, facts, lang, texts, count, refs, base: 0 };
    const change: Change = { input, chunk, paged, freshRefs, joining, refDelta, inputDelta, fixed };
    const pdfa = foldPdfa(this.pdfa, facts, lang);
    return { change, pdfa, ...(yield* this.lengthSteps(change, pdfa)) };
  }

  /** Takes in an input whose change is measured; no step can fail or be stopped. */
  private commit(copied: CopiedInput, measured: Measured): void {
    const { store } = this;
    const { change } = measured;
    const { input, chunk, freshRefs, joining, refDelta, inputDelta } = change;
    store.commit(copied);
    for (const id of input.order) {
      const before = store.pageOwners[id];
      store.pageOwners[id] = before + 1;
      if (id >= chunk.first || joining.has(id)) store.home[id] = input.id;
      else if (before === 1) store.reachers.set(id, { ids: [store.home[id], input.id], head: 0 });
      else store.reachers.get(id)!.ids.push(input.id);
    }
    store.refs.set(freshRefs, chunk.first);
    for (const [id, d] of refDelta) store.refs[id] += d;
    for (const [home, d] of inputDelta) home.refs += d;
    this.fixed += change.fixed;
    this.written += input.count;
    this.pageCount += input.pages.length;
    this.inputs.push(input);
    this.byId.set(input.id, input);
    for (const t of input.texts) {
      const held = this.texts.get(t.key);
      if (held === undefined) this.texts.set(t.key, { value: t.value, held: 1 });
      else held.held += 1;
    }
    this.nextId += 1;
    this.pdfa = measured.pdfa;
    this.length = measured.length;
    this.objects = measured.objects;
    this.keptLength = measured.kept.length;
  }

  /**
   * `s`, or the string the inputs present hold already for the same value (found by its SHA-256, worked out in steps,
   * and then compared), so that equal values are one string; added to `texts` with its key. Null stays null.
   */
  private *shared(s: string | null, texts: Shared[], work: Work): Generator<void, string | null, void> {
    if (s === null) return null;
    const key = yield* textDigest(s, work);
    const held = this.texts.get(key);
    // (Another value with the same digest would be held apart: not shared, and not counted.)
    if (held !== undefined && held.value !== s) return s;
    const value = held?.value ?? s;
    texts.push({ key, value });
    return value;
  }

  /**
   * Takes an input out: its pages, and every object no other input present uses, are gone; what it shares with the
   * inputs after it is numbered where the first of them reaches it, as in a merger that never had it. Synchronous,
   * in steps bounded by the input's own objects. An unknown id, or one taken out already, is `INVALID_ARGUMENT`.
   */
  remove(id: number): void {
    if (this.finished) throw finishedError();
    if (this.busy) throw busyError();
    const input = typeof id === 'number' ? this.byId.get(id) : undefined;
    if (input === undefined) throw new PdfToolsError('INVALID_ARGUMENT', 'the merger holds no input with this id', { path: 'id' });
    try {
      this.takeOut(input);
    } catch (error) {
      throw reported(error);
    }
  }

  private takeOut(input: Input): void {
    const { store } = this;
    this.byId.delete(input.id);
    this.inputs.splice(this.inputs.indexOf(input), 1);
    for (const t of input.texts) {
      const held = this.texts.get(t.key);
      if (held === undefined) throw internal('texts');
      held.held -= 1;
      if (held.held === 0) this.texts.delete(t.key);
    }
    this.pageCount -= input.pages.length;
    this.written -= input.count;
    // What leaves the pages' objects, and what another input now numbers. (The order lists each object once, so each
    // is looked at once its count is down.)
    const leaving: number[] = [];
    const moving: number[] = [];
    const { order } = input;
    for (let i = 0; i < order.length; i += 1) {
      const t = order[i];
      store.pageOwners[t] -= 1;
      if (store.pageOwners[t] === 0) {
        leaving.push(t);
      } else if (store.home[t] === input.id) {
        moving.push(t);
      } else {
        // Another input numbers it, and still does; the list of those that reach it is tidied.
        const list = store.reachers.get(t);
        if (list === undefined) throw internal('reachers');
        if (store.pageOwners[t] === 1) store.reachers.delete(t);
        else if (list.ids.length - list.head > 2 * store.pageOwners[t] + 8) store.reachers.set(t, { ids: list.ids.slice(list.head).filter((i) => this.byId.has(i)), head: 0 });
      }
    }
    // An object that leaves takes its references with it. (Those to objects that leave too are not counted down: their
    // counts are set to 0.)
    for (let i = 0; i < leaving.length; i += 1) {
      const t = leaving[i];
      const chunk = store.chunk(t);
      const k = t - chunk.first;
      this.fixed -= fixedLength(chunk, k);
      for (let s = chunk.slotAt[k]; s < chunk.slotAt[k + 1]; s += 2) {
        const u = chunk.slots[s + 1];
        if (u === ROOT || store.pageOwners[u] === 0) continue;
        store.refs[u] -= 1;
        if (store.home[u] === input.id) continue;
        const home = this.byId.get(store.home[u]);
        if (home === undefined) throw internal('home');
        home.refs -= 1;
      }
      store.refs[t] = 0;
      store.home[t] = -1;
      store.reachers.delete(t);
    }
    // An object another input reaches is numbered where the first of them reaches it.
    for (const t of moving) {
      const list = store.reachers.get(t);
      if (list === undefined) throw internal('reachers');
      while (list.head < list.ids.length && !this.byId.has(list.ids[list.head])) list.head += 1;
      const home = this.byId.get(list.ids[list.head]);
      if (home === undefined) throw internal('reachers');
      store.home[t] = home.id;
      home.count += 1;
      home.refs += store.refs[t];
      this.written += 1;
      if (store.pageOwners[t] === 1) store.reachers.delete(t);
    }
    // Objects no list holds any more are let go, and their keys taken out of the index.
    store.startDropping();
    for (const t of input.order) store.release(t);
    if (input.intent) for (const t of input.intent.order) store.release(t);
    store.dropKeys(this.inputs);
    // The decision and the length, from the inputs that remain.
    let pdfa = startPdfa(this.pdfaOption);
    for (const remaining of this.inputs) pdfa = foldPdfa(pdfa, remaining.facts, remaining.lang);
    this.pdfa = pdfa;
    const extents = this.lengthOf();
    this.length = extents.length;
    this.objects = extents.objects;
    this.keptLength = extents.kept.length;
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
      if (this.inputs.length === 0) throw new PdfToolsError('INVALID_ARGUMENT', 'the merger holds no input', { path: 'merger' });
      // The whole file, PDF/A objects and /Lang included, when the adds counted only what no later add takes away.
      if (this.mergedLimits === 'finished') checkExtent({ objects: this.objects, length: this.length }, this.mergeLimits);
      const bytes = await drive(this.write(work), work);
      // The length worked out as inputs were added and taken out is the length written.
      if (bytes.length !== this.length) throw internal('size');
      work.abortpoint();
      this.finished = true;
      // What the file was written from is not needed any more.
      this.store = new Store();
      this.inputs.length = 0;
      this.byId.clear();
      return bytes;
    } catch (error) {
      throw reported(error);
    } finally {
      this.busy = false;
    }
  }

  /**
   * The merged file, in steps: per 4,096 objects numbered, per object measured, per 64 KB of the catalog's `/Lang`
   * written, per object written, per 4,096 table entries and per 64 KB hashed, each with a checkpoint of `work`.
   */
  private *write(work: Work): Generator<void, Uint8Array, void> {
    const { store } = this;
    // 1. Numbers: 1 the catalog, 2 the page tree, then each input's objects in the order of its walk.
    const num = new Int32Array(store.count);
    // (Numbers run to the objects kept, plus the catalog, the page tree and the XMP packet.)
    const byNum = new Int32Array(store.count + 4);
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
    // With the claim: the first input's output intent, what of it no page reaches, then the XMP packet.
    const tail = yield* this.tail(this.pdfa, this.inputs[0].intent, (id) => num[id] !== 0, (id) => num[id], next);
    for (const [id, n] of tail.intent) {
      num[id] = n;
      byNum[n] = id;
    }
    next += tail.count;
    const last = next - 1;
    const numberOf = (id: number): number => {
      const n = id === ROOT ? 2 : num[id];
      if (n === 0) throw internal('slot');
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
      body += digits(n) + 7 + (n === tail.xmp ? XMP_LENGTH : this.objectLength(byNum[n], numberOf)) + 8;
      work.checkpoint();
      yield;
    }
    const pagesBody = KIDS_OPEN.length + kids + Math.max(0, pageCount - 1) + KIDS_CLOSE.length + digits(pageCount) + '>>'.length;
    const xrefAt = HEADER.length + (digits(1) + 7 + catalogLength(tail.catalog, tail.lang) + 8) + (digits(2) + 7 + pagesBody + 8) + body;
    const entries = last + 1;
    const length = xrefAt + `xref\n0 ${entries}\n`.length + 20 * entries + trailerText(entries, '0'.repeat(32), xrefAt).length;
    const out = new Uint8Array(length);
    const offsets = new Float64Array(entries);

    // 3. The objects. The catalog's `/Lang` is written in steps, from its bytes.
    let at = putText(out, 0, HEADER);
    offsets[1] = at;
    at = putText(out, at, `1 0 obj\n${tail.catalog}`);
    if (tail.lang !== null) {
      at = putText(out, at, '/Lang<');
      at = yield* putHexSteps(out, at, tail.lang, work);
      at = putText(out, at, '>');
    }
    at = putText(out, at, '>>\nendobj\n');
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
      if (n === tail.xmp) {
        at = putInt(out, at, n);
        at = putText(out, at, ` 0 obj\n${XMP_DICT}\nstream\n`);
        out.set(XMP_PACKET, at);
        at += XMP_PACKET.length;
        at = putText(out, at, '\nendstream\nendobj\n');
        continue;
      }
      const id = byNum[n];
      const chunk = store.chunk(id);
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
    if (at !== xrefAt) throw internal('length');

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
    if (at !== out.length) throw internal('length');
    return out;
  }
}
