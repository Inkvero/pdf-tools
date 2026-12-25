// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { limitError, PdfToolsError } from './errors.ts';
import { isAborted } from './options.ts';
import type { Limits } from './types.ts';

/**
 * The budget of one call: the limits, the counters that are checked against them, the time limit and the
 * abort signal. Every loop over the file calls `checkpoint` (through the counters or directly), so no step
 * runs long unchecked.
 */
/** How many dictionary keys one call shares, and the longest it shares (see Work.keyName). */
const KEY_NAMES = 4096;
const KEY_NAME_LENGTH = 32;

export class Work {
  readonly limits: Limits;
  private readonly signal: AbortSignal | undefined;
  private readonly started: number;
  private objects = 0;
  private values = 0;
  private inflated = 0;
  private entries = 0;
  private objWords = 0;
  private readonly sectionWords = { xref: 0, trailer: 0, startxref: 0 };
  private streamEnds = 0;
  private sections = 0;
  /** The strings of dictionary keys, shared by every dictionary read in this call (see keyName). */
  private readonly keyNames = new Map<string, string>();

  /**
   * One string for every occurrence of a dictionary key, so that a key written in many dictionaries is held once: the
   * first `KEY_NAMES` distinct keys of at most `KEY_NAME_LENGTH` characters are kept for the call; any other key is
   * given back as it is. Nothing is kept from one call to the next.
   */
  keyName(key: string): string {
    if (key.length > KEY_NAME_LENGTH) return key;
    const had = this.keyNames.get(key);
    if (had !== undefined) return had;
    if (this.keyNames.size < KEY_NAMES) this.keyNames.set(key, key);
    return key;
  }

  /** `started`: when the time limit started to run (`performance.now()`), for work that goes on from an earlier step; now by default. */
  constructor(limits: Limits, signal: AbortSignal | undefined, started = performance.now()) {
    this.limits = limits;
    this.signal = signal;
    this.started = started;
  }

  /** Throws `ABORTED` when the signal is aborted and `TIMEOUT` when the time limit has passed. */
  checkpoint(): void {
    this.abortpoint();
    if (performance.now() - this.started > this.limits.timeoutMs) {
      const value = this.limits.timeoutMs;
      throw new PdfToolsError('TIMEOUT', `the call took longer than ${value} ms (limit timeoutMs)`, { limit: 'timeoutMs', value });
    }
  }

  /** Throws `ABORTED` when the signal is aborted; the time limit is not looked at. */
  abortpoint(): void {
    if (this.signal && isAborted(this.signal)) throw new PdfToolsError('ABORTED', 'the call was aborted');
  }

  /** One more object definition read, or tried. */
  object(): void {
    this.objects += 1;
    if (this.objects > this.limits.maxObjects) throw limitError('maxObjects', this.limits.maxObjects, 'too many objects');
    if ((this.objects & 255) === 0) this.checkpoint();
  }

  /** `n` more object definitions announced (an object stream's /N), before any of them is read. */
  announce(n: number): void {
    if (this.objects + n > this.limits.maxObjects) throw limitError('maxObjects', this.limits.maxObjects, 'too many objects');
  }

  /** `n` more cross-reference entries, in all tables and streams together; they count against maxObjects. */
  xrefEntries(n: number): void {
    this.entries += n;
    if (this.entries > this.limits.maxObjects) throw limitError('maxObjects', this.limits.maxObjects, 'too many cross-reference entries');
    this.checkpoint();
  }

  /**
   * One more `obj` keyword looked at by the scan for object headers; they count against maxObjects on their
   * own (not added to the definitions or to the entries), so that the scan's work and memory are bounded.
   */
  objKeyword(): void {
    this.objWords += 1;
    if (this.objWords > this.limits.maxObjects) throw limitError('maxObjects', this.limits.maxObjects, 'too many obj keywords');
  }

  /**
   * One more `xref`, `trailer` or `startxref` kept by the scan as a keyword; each word counts against maxSections
   * on its own (not added to the sections), so that the scan's work and memory for them are bounded.
   */
  sectionKeyword(word: 'xref' | 'trailer' | 'startxref'): void {
    const n = (this.sectionWords[word] += 1);
    if (n > this.limits.maxSections) throw limitError('maxSections', this.limits.maxSections, `too many ${word} keywords`);
  }

  /**
   * One more end of stream data kept by the scan (`endstream`, `endsteam` or `endstrea`, all in one count); they
   * count against maxObjects on their own (not added to the definitions, the entries or the `obj` keywords).
   */
  streamEnd(): void {
    this.streamEnds += 1;
    if (this.streamEnds > this.limits.maxObjects) throw limitError('maxObjects', this.limits.maxObjects, 'too many endstream keywords');
  }

  /** One more cross-reference section (a table or a stream). */
  section(): void {
    this.sections += 1;
    if (this.sections > this.limits.maxSections) throw limitError('maxSections', this.limits.maxSections, 'too many cross-reference sections');
    if ((this.sections & 255) === 0) this.checkpoint();
  }

  /** Throws `LIMIT_EXCEEDED` (maxValues) when `n` more values would pass the limit; nothing is counted. */
  reserveValues(n: number): void {
    if (this.values + n > this.limits.maxValues) throw limitError('maxValues', this.limits.maxValues, 'too many values');
  }

  /** One more value parsed. */
  value(): void {
    this.values += 1;
    if (this.values > this.limits.maxValues) throw limitError('maxValues', this.limits.maxValues, 'too many values');
    if ((this.values & 1023) === 0) this.checkpoint();
  }

  /** The most bytes the next decompression may produce, and the limit that bounds it. */
  inflateRoom(): { room: number; limit: 'maxStreamBytes' | 'maxInflateBytes' } {
    const total = this.limits.maxInflateBytes - this.inflated;
    return total < this.limits.maxStreamBytes ? { room: Math.max(0, total), limit: 'maxInflateBytes' } : { room: this.limits.maxStreamBytes, limit: 'maxStreamBytes' };
  }

  /** `n` more bytes produced by decompression. */
  inflate(n: number): void {
    if (n > this.limits.maxStreamBytes) throw limitError('maxStreamBytes', this.limits.maxStreamBytes, 'a stream decompresses to too many bytes');
    this.inflated += n;
    if (this.inflated > this.limits.maxInflateBytes) throw limitError('maxInflateBytes', this.limits.maxInflateBytes, 'the streams decompress to too many bytes');
    this.checkpoint();
  }
}

/** A macrotask, so that timers, I/O and the abort signal's events run before the work continues. */
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Time the work runs between two turns given to the event loop. */
const SLICE_MS = 8;

/**
 * Runs a generator to the end and returns its result. It yields between small steps; after each slice of
 * `SLICE_MS` it gives the event loop a turn (so an abort can arrive) and checks the budget. When the work is
 * done it gives one more turn and checks the abort, so an abort that came due during the last step is seen
 * and the call never returns after it. The time limit bounds the work: it is not checked after that last
 * turn, so work done within the limit is not turned into a timeout by the turn.
 */
export async function drive<T>(steps: Generator<void, T, void>, work: Work): Promise<T> {
  let slice = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) {
      await nextTurn();
      work.abortpoint();
      return step.value;
    }
    if (performance.now() - slice > SLICE_MS) {
      await nextTurn();
      work.checkpoint();
      slice = performance.now();
    }
  }
}
