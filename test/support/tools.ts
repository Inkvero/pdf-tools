// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// External tools that the differential tests compare against (qpdf, Poppler's pdfinfo). When one is missing
// the tests that need it are skipped; in CI (the `CI` environment variable is set) a missing tool fails them.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { PdfToolsError, type PdfToolsErrorCode } from '../../src/index.ts';

const found = new Map<string, boolean>();

export function hasTool(name: 'qpdf' | 'pdfinfo' | 'gs'): boolean {
  let ok = found.get(name);
  if (ok === undefined) {
    ok = spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0 || spawnSync(name, ['-v'], { stdio: 'ignore' }).status === 0;
    found.set(name, ok);
  }
  if (!ok && process.env.CI) throw new Error(`${name} is required in CI but is not installed`);
  return ok;
}

const cacheRoot = join(import.meta.dirname, '..', '..', 'node_modules', '.cache', 'pdf-tools-test');

/** Runs `fn` with a fresh directory under node_modules/.cache, removed afterwards. */
export function withTempDir<T>(fn: (dir: string) => T): T {
  mkdirSync(cacheRoot, { recursive: true });
  const dir = mkdtempSync(join(cacheRoot, 'run-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs qpdf on `input` with `args` (the input and output paths are appended) and returns the output file. */
export function qpdfTransform(input: Uint8Array, args: string[]): Uint8Array {
  return withTempDir((dir) => {
    const a = join(dir, 'in.pdf');
    const b = join(dir, 'out.pdf');
    writeFileSync(a, input);
    // Exit status 3 means warnings: the output is still written.
    const r = spawnSync('qpdf', [...args, a, b], { encoding: 'utf8' });
    if (r.status !== 0 && r.status !== 3) throw new Error(`qpdf failed: ${r.stderr}`);
    return new Uint8Array(readFileSync(b));
  });
}

/** Runs a tool on `input` (as a file) and returns its standard output; exit status 3 (qpdf warnings) is accepted. */
export function runOn(tool: string, args: (file: string) => string[], input: Uint8Array): string {
  return withTempDir((dir) => {
    const a = join(dir, 'in.pdf');
    writeFileSync(a, input);
    try {
      return execFileSync(tool, args(a), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
    } catch (error) {
      const e = error as { status?: number; stdout?: string };
      if (e.status === 3 && typeof e.stdout === 'string') return e.stdout;
      throw error;
    }
  });
}

/** Expects `promise` to reject with a `PdfToolsError` of `code`, and returns the error. */
export async function expectCode(promise: Promise<unknown>, code: PdfToolsErrorCode): Promise<PdfToolsError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(PdfToolsError);
  expect((caught as PdfToolsError).code).toBe(code);
  return caught as PdfToolsError;
}
