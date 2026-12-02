// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { defaultLimits, inspect, open } from '../src/index.ts';
import { doc } from './support/build.ts';
import { expectCode } from './support/tools.ts';

describe('arguments', () => {
  it('takes a Uint8Array or a Buffer', async () => {
    const bytes = doc();
    expect((await inspect(bytes)).pages).toBe(1);
    expect((await inspect(Buffer.from(bytes))).pages).toBe(1);
  });

  it('refuses anything else as the input', async () => {
    for (const value of [undefined, null, 'a string', 42, {}, [1, 2], new ArrayBuffer(4), new Uint16Array(4)]) {
      const error = await expectCode(inspect(value as unknown as Uint8Array), 'INVALID_ARGUMENT');
      expect(error.details.path).toBe('bytes');
    }
  });

  it('copies the input, so changing it during the call changes nothing', async () => {
    const bytes = doc();
    const pending = inspect(bytes);
    bytes.fill(0);
    expect((await pending).pages).toBe(1);
  });

  it('refuses options that are not valid', async () => {
    const bytes = doc();
    const cases: [unknown, string][] = [
      ['x', 'options'],
      [{ limits: 'x' }, 'options.limits'],
      [{ limits: { maxPages: -1 } }, 'options.limits.maxPages'],
      [{ limits: { maxPages: 1.5 } }, 'options.limits.maxPages'],
      [{ limits: { maxPages: Number.NaN } }, 'options.limits.maxPages'],
      [{ limits: { timeoutMs: 0 } }, 'options.limits.timeoutMs'],
      [{ limits: { maxPagez: 1 } }, 'options.limits.maxPagez'],
      [{ password: 42 }, 'options.password'],
      [{ signal: {} }, 'options.signal'],
      [{ pasword: 'x' }, 'options.pasword'],
    ];
    for (const [options, path] of cases) {
      const error = await expectCode(inspect(bytes, options as never), 'INVALID_ARGUMENT');
      expect(error.details.path).toBe(path);
    }
  });

  it('accepts undefined option fields', async () => {
    expect((await inspect(doc(), { limits: { maxPages: undefined }, password: undefined, signal: undefined })).pages).toBe(1);
  });

  it('exposes the default limits, frozen', () => {
    expect(defaultLimits).toEqual({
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
    expect(Object.isFrozen(defaultLimits)).toBe(true);
  });

  it('returns a fresh inspection each time, so changing one changes nothing', async () => {
    const pdf = await open(doc());
    const a = pdf.inspect();
    a.active.javascript = 99;
    a.pageSizes.length = 0;
    expect(pdf.inspect().active.javascript).toBe(0);
    expect(pdf.inspect().pageSizes).toHaveLength(1);
  });
});
