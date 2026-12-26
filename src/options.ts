// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { limitError, PdfToolsError } from './errors.ts';
import { stampText } from './font/font.ts';
import type { ImageLimits, Limits, MergeLimits, StampLimits, StampPosition } from './types.ts';

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxBytes: 20_000_000,
  maxPages: 2_000,
  maxObjects: 250_000,
  maxValues: 2_000_000,
  maxObjectValues: 100_000,
  maxSections: 10_000,
  maxInflateBytes: 100_000_000,
  maxStreamBytes: 20_000_000,
  maxDepth: 64,
  timeoutMs: 10_000,
});

/** Everything a call takes from its arguments, each read once. Nothing in it is the caller's, except the signal. */
export interface OptionsSnapshot {
  bytes: Uint8Array;
  limits: Limits;
  signal: AbortSignal | undefined;
  password: string | undefined;
}

const invalid = (path: string, message: string): PdfToolsError =>
  new PdfToolsError('INVALID_ARGUMENT', `${path}: ${message}`, { path });

/** Runs `get`; whatever it throws that is not a `PdfToolsError` (a getter, a proxy trap) is `INVALID_ARGUMENT` at `path`. */
function read<T>(path: string, get: () => T): T {
  try {
    return get();
  } catch (error) {
    if (error instanceof PdfToolsError) throw error;
    throw invalid(path, 'cannot be read');
  }
}

/** A plain object: not an array, with `Object.prototype` or no prototype. */
const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

// The built-in accessors of typed arrays, taken once, so that an object cannot override them with its own
// properties: they read the internal slots, and refuse anything that is not a typed array.
const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const builtIn = (name: string | symbol): PropertyDescriptor => Object.getOwnPropertyDescriptor(TypedArrayPrototype, name)!;
const kindOf = builtIn(Symbol.toStringTag).get! as (this: unknown) => string | undefined;
const lengthOf = builtIn('byteLength').get! as (this: unknown) => number;
const copyInto = builtIn('set').value as (this: Uint8Array, source: unknown) => void;

/**
 * A private copy of the input (a `Uint8Array`, a `Buffer` or another subclass), after its length is checked
 * against `maxBytes`. The length is read with the built-in accessor, so an own `byteLength` cannot hide bytes.
 */
function copyBytes(value: unknown, maxBytes: number): Uint8Array {
  let kind: string | undefined;
  try {
    kind = kindOf.call(value);
  } catch {
    kind = undefined;
  }
  if (kind !== 'Uint8Array') throw invalid('bytes', 'must be a Uint8Array');
  const length = lengthOf.call(value);
  if (length > maxBytes) {
    throw new PdfToolsError('LIMIT_EXCEEDED', `the input is larger than ${maxBytes} bytes (limit maxBytes)`, { limit: 'maxBytes', value: maxBytes });
  }
  const copy = new Uint8Array(length);
  try {
    copyInto.call(copy, value);
  } catch {
    throw invalid('bytes', 'cannot be read');
  }
  return copy;
}

/** Whether a signal is aborted. A signal whose `aborted` cannot be read counts as aborted. */
export function isAborted(signal: { aborted?: unknown }): boolean {
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function readSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  const shaped = read('options.signal', () => {
    const signal = value as { addEventListener?: unknown } | null;
    return typeof signal === 'object' && signal !== null && typeof signal.addEventListener === 'function';
  });
  if (!shaped) throw invalid('options.signal', 'must be an AbortSignal');
  let aborted: unknown;
  try {
    aborted = (value as { aborted?: unknown }).aborted;
  } catch {
    aborted = true;
  }
  if (aborted === true) throw new PdfToolsError('ABORTED', 'the call was aborted');
  if (aborted !== false) throw invalid('options.signal', 'must be an AbortSignal');
  return value as AbortSignal;
}

export const DEFAULT_MERGE_LIMITS: Readonly<MergeLimits> = Object.freeze({
  maxInputs: 2_000,
  maxMergedPages: 20_000,
  maxMergedObjects: 2_000_000,
  maxMergedBytes: 500_000_000,
});

/** Reads `options.limits`: each key one of `known`'s, each value a whole number (`timeoutMs` at least 1, others at least 0). */
function readLimitValues(value: unknown, known: readonly Readonly<object>[], set: (key: string, limit: number) => void): void {
  if (value === undefined) return;
  const keys = read('options.limits', () => (isPlain(value) ? Object.keys(value) : undefined));
  if (keys === undefined) throw invalid('options.limits', 'must be a plain object');
  for (const key of keys) {
    if (!known.some((k) => Object.hasOwn(k, key))) throw invalid(`options.limits.${key}`, 'unknown limit');
    const limit = read(`options.limits.${key}`, () => (value as Record<string, unknown>)[key]);
    if (limit === undefined) continue;
    const least = key === 'timeoutMs' ? 1 : 0;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < least) {
      throw invalid(`options.limits.${key}`, `must be a whole number of at least ${least}`);
    }
    set(key, limit);
  }
}

export function readLimits(value: unknown): Limits {
  const limits: Limits = { ...DEFAULT_LIMITS };
  readLimitValues(value, [DEFAULT_LIMITS], (key, limit) => {
    limits[key as keyof Limits] = limit;
  });
  return limits;
}

/** `options.limits` of `merge`: the limits of each input and those of the merged file. */
export function readMergeLimits(value: unknown): { limits: Limits; merge: MergeLimits } {
  const limits: Limits = { ...DEFAULT_LIMITS };
  const merge: MergeLimits = { ...DEFAULT_MERGE_LIMITS };
  readLimitValues(value, [DEFAULT_LIMITS, DEFAULT_MERGE_LIMITS], (key, limit) => {
    if (Object.hasOwn(DEFAULT_LIMITS, key)) limits[key as keyof Limits] = limit;
    else merge[key as keyof MergeLimits] = limit;
  });
  return { limits, merge };
}

/** What one call of a longer piece of work takes: its abort signal and its time limit. */
export interface CallSnapshot {
  limits: Limits;
  signal: AbortSignal | undefined;
}

const CALL_KEYS = ['signal', 'timeoutMs'];

/** Reads and checks the options of one call (`signal`, `timeoutMs`); `limits` with the call's time limit in force. */
export function readCallOptions(options: unknown, limits: Limits): CallSnapshot {
  const o = readOptions(options, CALL_KEYS);
  if (o === undefined) return { limits, signal: undefined };
  const t = read('options.timeoutMs', () => o.timeoutMs);
  if (t !== undefined && (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 1)) throw invalid('options.timeoutMs', 'must be a whole number of at least 1');
  const signal = readSignal(read('options.signal', () => o.signal));
  return { limits: t === undefined ? limits : { ...limits, timeoutMs: t }, signal };
}

const OPTION_KEYS = ['limits', 'signal', 'password'];

/** The options as a record, after its keys are checked against `known`; undefined for no options. */
function readOptions(options: unknown, known: string[]): Record<string, unknown> | undefined {
  if (options === undefined) return undefined;
  const keys = read('options', () => (isPlain(options) ? Object.keys(options) : undefined));
  if (keys === undefined) throw invalid('options', 'must be a plain object');
  for (const key of keys) if (!known.includes(key)) throw invalid(`options.${key}`, 'unknown option');
  return options as Record<string, unknown>;
}

/** Reads and checks the arguments of `open` and `inspect`, and copies the input. */
export function readArguments(bytes: unknown, options: unknown): OptionsSnapshot {
  let limits: Limits = { ...DEFAULT_LIMITS };
  let signal: AbortSignal | undefined;
  let password: string | undefined;
  const o = readOptions(options, OPTION_KEYS);
  if (o !== undefined) {
    limits = readLimits(read('options.limits', () => o.limits));
    signal = readSignal(read('options.signal', () => o.signal));
    const p = read('options.password', () => o.password);
    if (p !== undefined && typeof p !== 'string') throw invalid('options.password', 'must be a string');
    password = p;
  }
  return { bytes: copyBytes(bytes, limits.maxBytes), limits, signal, password };
}

/** What `readPageImage` takes from its arguments: no password (an encrypted file is refused, not opened). */
export interface PageImageSnapshot {
  bytes: Uint8Array;
  limits: Limits;
  signal: AbortSignal | undefined;
  pageIndex: number;
}

const PAGE_IMAGE_KEYS = ['limits', 'signal', 'pageIndex'];

/**
 * Reads and checks the arguments of `readPageImage`, and copies the input. The page index is checked before the
 * signal and the input are looked at.
 */
export function readPageImageArguments(bytes: unknown, options: unknown): PageImageSnapshot {
  let limits: Limits = { ...DEFAULT_LIMITS };
  let signal: AbortSignal | undefined;
  let pageIndex = 0;
  const o = readOptions(options, PAGE_IMAGE_KEYS);
  if (o !== undefined) {
    limits = readLimits(read('options.limits', () => o.limits));
    const p = read('options.pageIndex', () => o.pageIndex);
    if (p !== undefined) {
      if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 0) throw invalid('options.pageIndex', 'must be a whole number of at least 0');
      // (Adding 0 turns -0 into 0.)
      pageIndex = p + 0;
    }
    signal = readSignal(read('options.signal', () => o.signal));
  }
  return { bytes: copyBytes(bytes, limits.maxBytes), limits, signal, pageIndex };
}

/**
 * What `merge` takes from its arguments, each read once. The inputs are checked to be `Uint8Array`s but not copied
 * here: each is copied, and checked against `maxBytes`, when its turn comes.
 */
export interface MergeSnapshot {
  inputs: Uint8Array[];
  limits: Limits;
  merge: MergeLimits;
  padToEven: boolean;
  pdfa: 'keep' | 'drop';
  signal: AbortSignal | undefined;
  timeoutMs: number | undefined;
}

const MERGE_KEYS = ['padToEven', 'pdfa', 'limits', 'signal', 'timeoutMs'];
const MERGER_KEYS = ['padToEven', 'pdfa', 'limits'];

/** The options of `createMerger`, each read once: those of `merge` without the call's signal and time limit. */
export type MergerSnapshot = Omit<MergeSnapshot, 'inputs' | 'signal' | 'timeoutMs'>;

/** Reads and checks the options of `merge` (with `keys` MERGE_KEYS) or of `createMerger` (MERGER_KEYS). */
function readMergeOptions(options: unknown, keys: string[]): Omit<MergeSnapshot, 'inputs'> {
  let limits: Limits = { ...DEFAULT_LIMITS };
  let merge: MergeLimits = { ...DEFAULT_MERGE_LIMITS };
  let padToEven = false;
  let pdfa: 'keep' | 'drop' = 'keep';
  let signal: AbortSignal | undefined;
  let timeoutMs: number | undefined;
  const o = readOptions(options, keys);
  if (o !== undefined) {
    const pad = read('options.padToEven', () => o.padToEven);
    if (pad !== undefined && typeof pad !== 'boolean') throw invalid('options.padToEven', 'must be a boolean');
    padToEven = pad === true;
    const claim = read('options.pdfa', () => o.pdfa);
    if (claim !== undefined && claim !== 'keep' && claim !== 'drop') throw invalid('options.pdfa', "must be 'keep' or 'drop'");
    if (claim !== undefined) pdfa = claim;
    ({ limits, merge } = readMergeLimits(read('options.limits', () => o.limits)));
    if (keys.includes('timeoutMs')) {
      const t = read('options.timeoutMs', () => o.timeoutMs);
      if (t !== undefined && (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 1)) throw invalid('options.timeoutMs', 'must be a whole number of at least 1');
      timeoutMs = t;
      signal = readSignal(read('options.signal', () => o.signal));
    }
  }
  return { limits, merge, padToEven, pdfa, signal, timeoutMs };
}

/** Reads and checks the options of `createMerger`. */
export function readMergerOptions(options: unknown): MergerSnapshot {
  const { limits, merge, padToEven, pdfa } = readMergeOptions(options, MERGER_KEYS);
  return { limits, merge, padToEven, pdfa };
}

/**
 * Reads and checks the arguments of `merge`: the options first, then the inputs (an array of at least one and at
 * most `maxInputs`, each a `Uint8Array`).
 */
export function readMergeArguments(inputs: unknown, options: unknown): MergeSnapshot {
  const { limits, merge, padToEven, pdfa, signal, timeoutMs } = readMergeOptions(options, MERGE_KEYS);
  const list = read('inputs', () => (Array.isArray(inputs) ? Array.from(inputs as unknown[]) : undefined));
  if (list === undefined) throw invalid('inputs', 'must be an array of Uint8Array');
  if (list.length === 0) throw invalid('inputs', 'must hold at least one input');
  if (list.length > merge.maxInputs) throw limitError('maxInputs', merge.maxInputs, `more than ${merge.maxInputs} inputs`);
  list.forEach((input, i) => {
    let kind: string | undefined;
    try {
      kind = kindOf.call(input);
    } catch {
      kind = undefined;
    }
    if (kind !== 'Uint8Array') throw invalid(`inputs[${i}]`, 'must be a Uint8Array');
  });
  return { inputs: list as Uint8Array[], limits, merge, padToEven, pdfa, signal, timeoutMs };
}

// ---- stamp ----

export const DEFAULT_STAMP_LIMITS: Readonly<Limits & StampLimits> = Object.freeze({ ...DEFAULT_LIMITS, maxPages: 10_000, maxAddedBytes: 5_000_000, maxReachedStreams: 10_000, maxResourceDepth: 32 });

const STAMP_KEYS = ['text', 'position', 'size', 'color', 'margin', 'missingGlyph', 'limits', 'signal', 'timeoutMs'];
const POSITIONS: readonly StampPosition[] = ['bottom-left', 'bottom-center', 'bottom-right', 'top-left', 'top-center', 'top-right'];
/** The most characters (code points) a stamp text may have, after `stampText`. */
export const MAX_STAMP_TEXT = 500;

/** Everything `stamp` takes from its arguments, each read once. */
export interface StampSnapshot {
  bytes: Uint8Array;
  limits: Limits & StampLimits;
  signal: AbortSignal | undefined;
  /** The text after `stampText` (NFC, soft hyphens removed). */
  text: string;
  position: StampPosition;
  size: number;
  color: readonly [number, number, number];
  margin: number | undefined;
  missingGlyph: 'refuse' | 'replace';
}

const numberIn = (path: string, v: unknown, least: number, most: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < least || v > most) throw invalid(path, `must be a number from ${least} to ${most}`);
  return v;
};

/** Reads and checks the arguments of `stamp`: the options first, then the input (copied). */
export function readStampArguments(bytes: unknown, options: unknown): StampSnapshot {
  const o = read('options', () => (isPlain(options) ? options : undefined));
  if (o === undefined) throw invalid('options', 'must be a plain object with a text');
  readOptions(o, STAMP_KEYS);
  const raw = read('options.text', () => o.text);
  if (typeof raw !== 'string') throw invalid('options.text', 'must be a string');
  const text = stampText(raw);
  // Code points, counted without iterating more than the cap allows.
  let count = 0;
  for (let i = 0; i < text.length && count <= MAX_STAMP_TEXT; i += text.codePointAt(i)! > 0xffff ? 2 : 1) count += 1;
  if (count === 0 || count > MAX_STAMP_TEXT) throw invalid('options.text', `must have 1 to ${MAX_STAMP_TEXT} characters`);
  if (text.trim() === '') throw invalid('options.text', 'must not be only white space');
  const position = read('options.position', () => o.position) ?? 'bottom-left';
  if (!POSITIONS.includes(position as StampPosition)) throw invalid('options.position', `must be one of ${POSITIONS.join(', ')}`);
  const sizeIn = read('options.size', () => o.size);
  const size = sizeIn === undefined ? 7 : numberIn('options.size', sizeIn, 4, 24);
  const colorIn = read('options.color', () => {
    const v = o.color;
    return Array.isArray(v) ? Array.from(v as unknown[]) : v;
  });
  let color: readonly [number, number, number] = [0.35, 0.35, 0.35];
  if (colorIn !== undefined) {
    if (!Array.isArray(colorIn) || colorIn.length !== 3) throw invalid('options.color', 'must be an array of three numbers from 0 to 1');
    color = Object.freeze(colorIn.map((c) => numberIn('options.color', c, 0, 1))) as unknown as readonly [number, number, number];
  }
  const marginIn = read('options.margin', () => o.margin);
  const margin = marginIn === undefined ? undefined : numberIn('options.margin', marginIn, 0, 144);
  const missing = read('options.missingGlyph', () => o.missingGlyph) ?? 'refuse';
  if (missing !== 'refuse' && missing !== 'replace') throw invalid('options.missingGlyph', "must be 'refuse' or 'replace'");
  const limits: Limits & StampLimits = { ...DEFAULT_STAMP_LIMITS };
  readLimitValues(read('options.limits', () => o.limits), [DEFAULT_STAMP_LIMITS], (key, limit) => {
    limits[key as keyof (Limits & StampLimits)] = limit;
  });
  const t = read('options.timeoutMs', () => o.timeoutMs);
  if (t !== undefined && (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 1)) throw invalid('options.timeoutMs', 'must be a whole number of at least 1');
  if (t !== undefined) limits.timeoutMs = t;
  const signal = readSignal(read('options.signal', () => o.signal));
  return { bytes: copyBytes(bytes, limits.maxBytes), limits, signal, text, position: position as StampPosition, size, color, margin, missingGlyph: missing as 'refuse' | 'replace' };
}

// ---- imageToPdf ----

export const DEFAULT_IMAGE_LIMITS: Readonly<ImageLimits> = Object.freeze({
  maxBytes: 50_000_000,
  maxPixels: 100_000_000,
  maxWidth: 20_000,
  maxHeight: 20_000,
  maxDecodedBytes: 400_000_000,
  timeoutMs: 30_000,
});

const IMAGE_KEYS = ['page', 'margin', 'limits', 'signal', 'timeoutMs'];
/** A4 portrait in points, as other tools write it. */
export const A4: readonly [number, number] = Object.freeze([595.28, 841.89]) as unknown as readonly [number, number];
/** The margin of `imageToPdf` when none is given, in points. */
export const DEFAULT_IMAGE_MARGIN = 36;

/** Everything `imageToPdf` takes from its arguments, each read once. */
export interface ImageSnapshot {
  bytes: Uint8Array;
  limits: ImageLimits;
  signal: AbortSignal | undefined;
  page: readonly [number, number];
  margin: number;
}

/** Reads and checks the arguments of `imageToPdf`: the options first, then the input (copied). */
export function readImageArguments(bytes: unknown, options: unknown): ImageSnapshot {
  const o = readOptions(options, IMAGE_KEYS) ?? {};
  const pageIn = read('options.page', () => {
    const v = o.page;
    return Array.isArray(v) ? Array.from(v as unknown[]) : v;
  });
  let page: readonly [number, number] = A4;
  if (pageIn !== undefined && pageIn !== 'A4') {
    if (!Array.isArray(pageIn) || pageIn.length !== 2) throw invalid('options.page', "must be 'A4' or [width, height] in points");
    page = Object.freeze([numberIn('options.page[0]', pageIn[0], 72, 14_400), numberIn('options.page[1]', pageIn[1], 72, 14_400)]) as unknown as readonly [number, number];
  }
  const marginIn = read('options.margin', () => o.margin);
  const margin = marginIn === undefined ? DEFAULT_IMAGE_MARGIN : numberIn('options.margin', marginIn, 0, 144);
  // The margins must leave room on the page: twice the margin below both the width and the height.
  if (2 * margin >= Math.min(page[0], page[1])) throw invalid('options.margin', 'must leave room on the page: twice the margin must be less than its width and its height');
  const limits: ImageLimits = { ...DEFAULT_IMAGE_LIMITS };
  readLimitValues(read('options.limits', () => o.limits), [DEFAULT_IMAGE_LIMITS], (key, limit) => {
    limits[key as keyof ImageLimits] = limit;
  });
  const t = read('options.timeoutMs', () => o.timeoutMs);
  if (t !== undefined && (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 1)) throw invalid('options.timeoutMs', 'must be a whole number of at least 1');
  if (t !== undefined) limits.timeoutMs = t;
  const signal = readSignal(read('options.signal', () => o.signal));
  return { bytes: copyBytes(bytes, limits.maxBytes), limits, signal, page, margin };
}
