// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `structure.truncated` and `details.truncated`: whether the file ends where a PDF ends (`%%EOF`, then only white
// space, within the last 1,024 bytes). A hint that the file was cut off, not a proof.

import { inspect, open, PdfToolsError } from '../src/index.ts';
import type { PdfToolsErrorDetails } from '../src/index.ts';
import { appendUpdate, doc, latin1 } from './support/build.ts';

const WHITE_SPACE = [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20];

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** The file without the white space after its final `%%EOF`. */
const bare = (bytes: Uint8Array): Uint8Array => {
  let end = bytes.length;
  while (end > 0 && WHITE_SPACE.includes(bytes[end - 1])) end--;
  return bytes.subarray(0, end);
};

/** Whether `%%EOF` and the white space after it lie within the last 1,024 bytes: the rule, written out plainly. */
const endsAsPdf = (bytes: Uint8Array): boolean => {
  const tail = bytes.subarray(Math.max(0, bytes.length - 1024));
  return Buffer.from(bare(tail)).toString('latin1').endsWith('%%EOF');
};

/** The rejection of `promise`, which must be a `PdfToolsError`. */
async function rejection(promise: Promise<unknown>): Promise<PdfToolsError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PdfToolsError);
  return caught as PdfToolsError;
}

/** `details.truncated` is the literal `true` or absent, never `false` or another value. */
function expectTrueOrAbsent(details: PdfToolsErrorDetails): void {
  if ('truncated' in details) expect(details.truncated).toBe(true);
}

describe('structure.truncated on a file that is read', () => {
  it('is false for a whole file, with a cross-reference table or stream', async () => {
    expect((await inspect(doc())).structure.truncated).toBe(false);
    expect((await inspect(doc({ xref: 'stream' }))).structure.truncated).toBe(false);
    expect((await inspect(doc({ compressCore: true }))).structure.truncated).toBe(false);
  });

  it('is false with no white space after %%EOF', async () => {
    const bytes = bare(doc());
    expect(Buffer.from(bytes.subarray(-5)).toString('latin1')).toBe('%%EOF');
    expect((await inspect(bytes)).structure.truncated).toBe(false);
  });

  it.each(WHITE_SPACE)('is false with white space byte 0x%s after %%EOF', async (byte) => {
    const bytes = concat(bare(doc()), new Uint8Array([byte, byte, byte]));
    expect((await inspect(bytes)).structure.truncated).toBe(false);
  });

  it('is false with all six white space bytes mixed after %%EOF', async () => {
    const bytes = concat(bare(doc()), new Uint8Array([0x0d, 0x0a, 0x00, 0x09, 0x0c, 0x20, 0x0a]));
    expect((await inspect(bytes)).structure.truncated).toBe(false);
  });

  it('looks at the last 1,024 bytes only: %%EOF and the white space after it must fit in them', async () => {
    const withSpace = (n: number) => concat(bare(doc()), new Uint8Array(n).fill(0x20));
    // 5 bytes of %%EOF and 1,019 of white space fill the 1,024 exactly.
    expect((await inspect(withSpace(1019))).structure.truncated).toBe(false);
    expect((await inspect(withSpace(1020))).structure.truncated).toBe(true);
    expect((await inspect(withSpace(1023))).structure.truncated).toBe(true);
    expect((await inspect(withSpace(1024))).structure.truncated).toBe(true);
    expect((await inspect(withSpace(1025))).structure.truncated).toBe(true);
  });

  it('is true when %%EOF appears only earlier, in a comment', async () => {
    const whole = bare(doc());
    // The same file with its final %%EOF turned into a comment line that does not end the file.
    const cut = concat(whole.subarray(0, whole.length - 5), latin1('% %%EOF said above\n'));
    expect((await inspect(cut)).structure.truncated).toBe(true);
  });

  it('is true for a whole file with bytes after %%EOF (documented: junk after the end)', async () => {
    for (const junk of ['x', '\n<html>not found</html>\n', '\n%PDF-1.7\n']) {
      const bytes = concat(doc(), latin1(junk));
      expect((await inspect(bytes)).structure.truncated, JSON.stringify(junk)).toBe(true);
    }
  });

  it('is true for a file cut inside %%EOF', async () => {
    const whole = bare(doc());
    for (let keep = 1; keep <= 4; keep++) {
      const cut = whole.subarray(0, whole.length - 5 + keep);
      expect((await inspect(cut)).structure.truncated, `${keep} bytes of %%EOF`).toBe(true);
    }
  });

  it('is false for a file cut right after an earlier revision (documented: it reads as the older file)', async () => {
    const base = doc();
    const updated = appendUpdate(base, { objects: [{ num: 4, body: '<< /Producer (later) >>' }], trailer: '/Info 4 0 R' });
    expect((await inspect(updated)).structure.revisions).toBe(2);
    expect((await inspect(updated)).structure.truncated).toBe(false);
    const cut = updated.subarray(0, base.length);
    const result = await inspect(cut);
    expect(result.structure.revisions).toBe(1);
    expect(result.structure.truncated).toBe(false);
    // Cut inside the update instead: flagged.
    expect((await inspect(updated.subarray(0, base.length + 20))).structure.truncated).toBe(true);
  });

  it('changes nothing else that is read', async () => {
    const whole = doc();
    const cut = concat(whole, latin1('junk'));
    const a = await inspect(whole);
    const b = await inspect(cut);
    expect(b.structure.truncated).toBe(true);
    expect({ ...b, structure: { ...b.structure, truncated: false } }).toEqual(a);
  });
});

describe('details.truncated on a refused file', () => {
  const headerOnly = latin1('%PDF-1.4\n%\xaa\xab\xac\xad\n');

  it('is true on DAMAGED for a file that does not end with %%EOF', async () => {
    const error = await rejection(inspect(headerOnly));
    expect(error.code).toBe('DAMAGED');
    expect(error.details.truncated).toBe(true);
    // The other details are as before.
    const { truncated, ...rest } = error.details;
    expect(truncated).toBe(true);
    expect(rest.reason).toBeTypeOf('string');
  });

  it('is absent on DAMAGED for a file that ends with %%EOF', async () => {
    const error = await rejection(inspect(concat(headerOnly, latin1('%%EOF\n'))));
    expect(error.code).toBe('DAMAGED');
    expect('truncated' in error.details).toBe(false);
  });

  it('is the same from open() and inspect()', async () => {
    for (const bytes of [headerOnly, concat(headerOnly, latin1('%%EOF\n'))]) {
      const a = await rejection(open(bytes));
      const b = await rejection(inspect(bytes));
      expect(b.code).toBe(a.code);
      expect(b.message).toBe(a.message);
      expect(b.details).toEqual(a.details);
    }
  });

  it('is never on errors other than DAMAGED, also for files that do not end with %%EOF', async () => {
    const cut = doc().subarray(0, 200);
    const cases: [string, Promise<unknown>][] = [
      ['NOT_PDF', inspect(latin1('%PD'))],
      ['NOT_PDF', open(latin1('hello'))],
      ['LIMIT_EXCEEDED', inspect(cut, { limits: { maxBytes: 100 } })],
      ['LIMIT_EXCEEDED', inspect(doc().subarray(0, doc().length - 3), { limits: { maxPages: 0 } })],
      ['ABORTED', inspect(cut, { signal: AbortSignal.abort() })],
      ['INVALID_ARGUMENT', inspect(cut, { limits: { maxPages: -1 } })],
      ['ENCRYPTED', inspect(bare(doc({ encrypt: { user: 'u', owner: 'o' } })).subarray(0, -1))],
      ['WRONG_PASSWORD', inspect(bare(doc({ encrypt: { user: 'u', owner: 'o' } })).subarray(0, -1), { password: 'x' })],
    ];
    for (const [code, promise] of cases) {
      const error = await rejection(promise);
      expect(error.code, code).toBe(code);
      expect('truncated' in error.details, code).toBe(false);
    }
  });

  it('is only ever the literal true or absent, on every cut of a file, from open() and inspect()', async () => {
    const files = [
      doc(),
      doc({ xref: 'stream' }),
      doc({ compressCore: true }),
      doc({ encrypt: { user: '', owner: 'o' } }),
      appendUpdate(doc(), { objects: [{ num: 4, body: '<< /Producer (later) >>' }], trailer: '/Info 4 0 R' }),
    ];
    let refused = 0;
    let flagged = 0;
    for (const file of files) {
      for (let length = 0; length <= file.length; length++) {
        const bytes = file.subarray(0, length);
        const expected = !endsAsPdf(bytes);
        for (const call of [open, inspect] as const) {
          let caught: unknown;
          let value: unknown;
          try {
            value = await call(bytes);
          } catch (error) {
            caught = error;
          }
          if (caught === undefined) {
            const result = call === open ? (value as Awaited<ReturnType<typeof open>>).inspect() : (value as Awaited<ReturnType<typeof inspect>>);
            expect(result.structure.truncated, `read at ${length}`).toBe(expected);
            continue;
          }
          expect(caught).toBeInstanceOf(PdfToolsError);
          const error = caught as PdfToolsError;
          refused++;
          expectTrueOrAbsent(error.details);
          const has = 'truncated' in error.details;
          expect(has, `${error.code} at ${length}`).toBe(error.code === 'DAMAGED' && expected);
          if (has) flagged++;
        }
      }
    }
    // The sweep reached both kinds of refusal.
    expect(refused).toBeGreaterThan(0);
    expect(flagged).toBeGreaterThan(0);
  });
});
