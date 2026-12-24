// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The only code that searches, slices or tests patterns on the text the XML check and the XMP reading read.
// Every operation names the end of what it may look at and charges what it touches to one counter; the counter
// drives the checkpoint (time limit, abort, a turn of the event loop) and ends the work past a budget in
// proportion to the length of the text, so no input can make the reading cost more than that.

/** Units of work allowed per character of the text, and on top of that: well above what documents need. */
export const WORK_PER_CHAR = 32;
export const WORK_BASE = 1 << 16;
/** Units between two checkpoints, and the most characters one step of the stepped searches looks at. */
export const STEP = 1 << 14;
/** What findFirst and spacesFirst give when the first step ended before the stretch did: go on with seek or blanks. */
export const MORE = -2;

/** Thrown when the work passes the budget: the reading ends, failing closed. */
export class OverBudget extends Error {}

export class Scan {
  /** The work charged so far. */
  count = 0;
  readonly text: string;
  /** The work allowed: past it every method throws OverBudget. */
  readonly budget: number;
  private readonly checkpoint: () => void;
  private next = STEP;

  constructor(text: string, checkpoint: () => void) {
    this.text = text;
    this.checkpoint = checkpoint;
    this.budget = WORK_PER_CHAR * text.length + WORK_BASE;
  }

  /** Charges `units` of work; past the budget the reading ends. */
  charge(units: number): void {
    this.count += units;
    if (this.count > this.budget) throw new OverBudget();
  }

  /** True, after the checkpoint, once STEP units have been charged since the last one: the caller then yields. */
  due(): boolean {
    if (this.count < this.next) return false;
    this.next = this.count + STEP;
    this.checkpoint();
    return true;
  }

  /** The checkpoint now, whatever has been charged, before a turn the caller gives in any case. */
  turn(): void {
    this.next = this.count + STEP;
    this.checkpoint();
  }

  /** The character code at `i`. */
  code(i: number): number {
    if ((this.count += 1) > this.budget) throw new OverBudget();
    return this.text.charCodeAt(i);
  }

  /** Whether `s` stands at `at`. */
  at(s: string, at: number): boolean {
    this.charge(s.length);
    return this.text.startsWith(s, at);
  }

  /** Where `needle` first starts at or after `from` and ends by `to`; -1 when nowhere there. */
  find(needle: string, from: number, to: number): number {
    const end = Math.min(to, this.text.length);
    if (end - from < needle.length) return -1;
    const k = this.text.slice(from, end).indexOf(needle);
    this.charge(k < 0 ? end - from : k + needle.length);
    return k < 0 ? -1 : from + k;
  }

  /** The text from `from` to `to`. */
  take(from: number, to: number): string {
    this.charge(Math.max(0, to - from));
    return this.text.slice(from, to);
  }

  /** The end of the run of characters from `at` for which `ok(code)` holds, reading at most `max` + 1 of them. */
  run(at: number, max: number, ok: (c: number) => boolean): number {
    const end = Math.min(this.text.length, at + max + 1);
    let i = at;
    while (i < end && ok(this.text.charCodeAt(i))) i += 1;
    this.charge(i - at + 1);
    return i;
  }

  /** The end of the run of XML white space from `at` (at most `max` + 1 characters read). */
  spaces(at: number, max: number): number {
    const t = this.text;
    const end = Math.min(t.length, at + max + 1);
    let i = at;
    for (; i < end; i += 1) {
      const c = t.charCodeAt(i);
      if (c !== 0x20 && c !== 0x0a && c !== 0x09 && c !== 0x0d) break;
    }
    this.charge(i - at + 1);
    return i;
  }

  /** The end of the run of ASCII name characters (letters, digits, `_`, `.`, `-`, `:`) from `at` (at most `max` + 1 read). */
  nameEnd(at: number, max: number): number {
    const t = this.text;
    const end = Math.min(t.length, at + max + 1);
    let i = at;
    for (; i < end; i += 1) {
      const c = t.charCodeAt(i);
      if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x3a) || c === 0x5f || c === 0x2e || c === 0x2d)) break;
    }
    this.charge(i - at + 1);
    return i;
  }

  /** The end of the run of characters content needs no look at (not `&`, `<`, `>`, `]`) from `at` (at most `max` + 1 read). */
  plainEnd(at: number, max: number): number {
    const t = this.text;
    const end = Math.min(t.length, at + max + 1);
    let i = at;
    for (; i < end; i += 1) {
      const c = t.charCodeAt(i);
      if (c === 0x26 || c === 0x3c || c === 0x3e || c === 0x5d) break;
    }
    this.charge(i - at + 1);
    return i;
  }

  // ---- the same over input-sized stretches, in steps of at most STEP characters, the checkpoint between two steps
  // when it is due: no single step looks at more than STEP characters, however long the stretch ----

  /**
   * find over the first step of the stretch only, in one call: where `needle` starts, -1 when it is nowhere in the
   * stretch, or MORE when the stretch goes on past the step (then seek(needle, from + STEP, to) goes on). The common
   * case, a short stretch, so costs one search and no generator.
   */
  findFirst(needle: string, from: number, to: number): number {
    const end = Math.min(to, this.text.length);
    const stop = Math.min(end, from + STEP + needle.length - 1);
    const found = this.find(needle, from, stop);
    return found >= 0 || stop >= end ? found : MORE;
  }

  /** spaces over the first step only: the end of the run, or MORE when it fills the step (then blanks(at + STEP, to)). */
  spacesFirst(at: number, to: number): number {
    const t = this.text;
    const limit = Math.min(to, at + STEP);
    const stop = Math.min(t.length, limit);
    let i = at;
    for (; i < stop; i += 1) {
      const c = t.charCodeAt(i);
      if (c !== 0x20 && c !== 0x0a && c !== 0x09 && c !== 0x0d) break;
    }
    this.charge(i - at + 1);
    return i < limit || limit >= to ? i : MORE;
  }

  /** Where `needle` first starts at or after `from` and ends by `to` (as find), searched in steps; -1 when nowhere. */
  *seek(needle: string, from: number, to: number): Generator<void, number, void> {
    const end = Math.min(to, this.text.length);
    for (let k = from; k < end; k += STEP) {
      // Each step reaches needle.length - 1 characters into the next, so a needle across the edge is found.
      const found = this.find(needle, k, Math.min(end, k + STEP + needle.length - 1));
      if (found >= 0) return found;
      if (this.due()) yield;
    }
    return -1;
  }

  /** The end of the run of XML white space from `at`, reading no further than `to` (as spaces), in steps. */
  *blanks(at: number, to: number): Generator<void, number, void> {
    let i = at;
    for (;;) {
      const limit = Math.min(to, i + STEP);
      const end = this.spaces(i, limit - i - 1);
      if (end < limit || limit >= to) return end;
      i = end;
      if (this.due()) yield;
    }
  }

  /** The text from `from` to `to` (as take), its length charged in steps. */
  *taking(from: number, to: number): Generator<void, string, void> {
    for (let k = from; k < to; k += STEP) {
      this.charge(Math.min(STEP, to - k));
      if (this.due()) yield;
    }
    return this.text.slice(from, Math.max(from, to));
  }

  // ---- short strings already taken from the text, or capped: each operation charges their length ----

  /** Where `needle` first stands in `s`; -1 when nowhere. */
  index(s: string, needle: string): number {
    this.charge(s.length);
    return s.indexOf(needle);
  }

  /** A part of `s`. */
  part(s: string, from: number, to = s.length): string {
    this.charge(Math.max(0, to - from));
    return s.slice(from, to);
  }

  /** The match of `re` on `s`, which must be at most `cap` characters (null when longer: no pattern runs on it). */
  match(re: RegExp, s: string, cap: number): RegExpExecArray | null {
    if (s.length > cap) return null;
    this.charge(s.length);
    re.lastIndex = 0;
    return re.exec(s);
  }

  /** Whether `re` matches `s`, which must be at most `cap` characters (false when longer: no pattern runs on it). */
  fits(re: RegExp, s: string, cap: number): boolean {
    if (s.length > cap) return false;
    this.charge(s.length);
    re.lastIndex = 0;
    return re.test(s);
  }
}
