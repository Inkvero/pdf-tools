// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The parsed values this library works on, produced by its parser (lexer.ts). Nothing is kept in a global
// pool, so nothing stays in memory from one file to the next.

export class PdfName {
  /** The name with every `#xx` escape decoded, as a string of byte values (Latin-1). */
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

/**
 * Decodes a string's bytes: at once, or (given `true`) in steps, as a generator that gives a step after each part it
 * reads (see lexer.ts). A decoder without steps may give the bytes at once either way.
 */
export type StringDecoder = (steps?: true) => Uint8Array | Generator<void, Uint8Array, void>;

/** A literal or hex string; its bytes are decoded only when they are needed (metadata). */
export class PdfString {
  private readonly decode: StringDecoder;
  private readonly check: (() => boolean) | undefined;
  /** How many bytes it is written in, between its delimiters: at least as many as it decodes to. */
  readonly written: number;
  constructor(decode: StringDecoder, irregular?: () => boolean, written = 0) {
    this.decode = decode;
    this.check = irregular;
    this.written = written;
  }
  /** The decoded bytes. They may be a view of the file's own bytes: read them, never change them. */
  bytes(): Uint8Array {
    return this.decode() as Uint8Array;
  }
  /** The bytes `bytes()` gives, decoded in steps: for a string written in many bytes, a step after every 64 KB read. */
  *bytesSteps(): Generator<void, Uint8Array, void> {
    const decoded = this.decode(true);
    return decoded instanceof Uint8Array ? decoded : yield* decoded;
  }
  /** Whether it is written outside its written form, which readers may decode differently (see lexer.ts). */
  irregular(): boolean {
    return this.check?.() ?? false;
  }
}

/** A word that is not a name, number or keyword of the syntax (`foo`, `{`): pdf.js keeps it as a value. */
export class PdfKeyword {
  readonly word: string;
  constructor(word: string) {
    this.word = word;
  }
}

export class PdfRef {
  readonly num: number;
  readonly gen: number;
  constructor(num: number, gen: number) {
    this.num = num;
    this.gen = gen;
  }
}

export class PdfDict {
  /** Every entry in file order, repeated keys included. */
  readonly entries: [string, PdfValue][];
  /**
   * For a stream: its data (still encoded), the `/Length` the dictionary declares if it is a number, and
   * where the data starts in the buffer it was read from.
   */
  stream: { data: Uint8Array; declaredLength: number | undefined; source: Uint8Array; start: number } | undefined;
  /**
   * The keys whose value is a number written in the dictionary itself in any form but a whole number in digits
   * with an optional sign (`90.0`, `8.`, `.5`): readers that want an integer there read such a value differently.
   * Undefined when there is none.
   */
  reals: string[] | undefined;
  constructor(entries: [string, PdfValue][]) {
    this.entries = entries;
    this.stream = undefined;
    this.reals = undefined;
  }
  /** The last value of `key` (what a reader that keeps one value per key ends up with). */
  get(key: string): PdfValue | undefined {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) if (this.entries[i][0] === key) return this.entries[i][1];
    return undefined;
  }
  /** Every value of `key`. */
  all(key: string): PdfValue[] {
    const out: PdfValue[] = [];
    for (const [k, v] of this.entries) if (k === key) out.push(v);
    return out;
  }
  has(key: string): boolean {
    for (const [k] of this.entries) if (k === key) return true;
    return false;
  }
}

export type PdfValue = null | boolean | number | PdfName | PdfString | PdfRef | PdfKeyword | PdfValue[] | PdfDict;

/**
 * For an array read from a file: the indexes of its members that are numbers written in any form but a whole number
 * in digits (as `PdfDict.reals` for a dictionary's keys). Kept beside the array, which is a plain one.
 */
const arrayReals = new WeakMap<readonly PdfValue[], number[]>();

/** The indexes of `a`'s members written as reals (see `arrayReals`); undefined when there is none. */
export const realsOf = (a: readonly PdfValue[]): readonly number[] | undefined => arrayReals.get(a);

/** Notes that `a[index]` is a number written as a real. */
export function markReal(a: readonly PdfValue[], index: number): void {
  const r = arrayReals.get(a);
  if (r) r.push(index);
  else arrayReals.set(a, [index]);
}

/** `to`, a copy of `from` member for member or entry for entry, given `from`'s notes of numbers written as reals. */
export function withReals<T extends PdfValue[] | PdfDict>(from: T, to: T): T {
  if (from instanceof PdfDict) {
    if (from.reals) (to as PdfDict).reals = from.reals;
  } else {
    const r = arrayReals.get(from);
    if (r) arrayReals.set(to as PdfValue[], r);
  }
  return to;
}

export const isName = (v: PdfValue | undefined, name?: string): v is PdfName => v instanceof PdfName && (name === undefined || v.name === name);
