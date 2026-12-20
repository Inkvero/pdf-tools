// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { PdfToolsError } from './errors.ts';
import type { Limits } from './types.ts';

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

export function readLimits(value: unknown): Limits {
  const limits: Limits = { ...DEFAULT_LIMITS };
  if (value === undefined) return limits;
  const keys = read('options.limits', () => (isPlain(value) ? Object.keys(value) : undefined));
  if (keys === undefined) throw invalid('options.limits', 'must be a plain object');
  for (const key of keys) {
    if (!Object.hasOwn(DEFAULT_LIMITS, key)) throw invalid(`options.limits.${key}`, 'unknown limit');
    const limit = read(`options.limits.${key}`, () => (value as Record<string, unknown>)[key]);
    if (limit === undefined) continue;
    const least = key === 'timeoutMs' ? 1 : 0;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < least) {
      throw invalid(`options.limits.${key}`, `must be a whole number of at least ${least}`);
    }
    limits[key as keyof Limits] = limit;
  }
  return limits;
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
