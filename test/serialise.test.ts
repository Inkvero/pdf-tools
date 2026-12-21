// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The value serialiser: every value it writes is read back by this library's own parser as the same value, in the
// one written form (names with #xx escapes, strings as hex, numbers without exponents).

import { Lexer, pdfNumber } from '../src/lexer.ts';
import { DEFAULT_LIMITS } from '../src/options.ts';
import {
  ByteWriter,
  numberText,
  writeEntry,
  writeEntrySteps,
  writeHexString,
  writeHexStringSteps,
  writeStreamDict,
  writeStreamDictSteps,
  writeValue,
  writeValueSteps,
  type RefSteps,
  type RefWriter,
} from '../src/serialise.ts';
import { PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from '../src/values.ts';
import { Work } from '../src/work.ts';
import { expectCode } from './support/tools.ts';

const refText: RefWriter = (w, r) => w.text(`${r.num} ${r.gen} R`);

const written = (v: PdfValue): string => {
  const w = new ByteWriter(16);
  writeValue(w, v, refText);
  return Buffer.from(w.copy()).toString('latin1');
};

/** The value the library's parser reads from `text`, and whether it found anything odd or irregular in it. */
function readBack(text: string): { value: PdfValue; clean: boolean } {
  const r = new Lexer(new Uint8Array(Buffer.from(text, 'latin1')), new Work(DEFAULT_LIMITS, undefined)).valueAt(0);
  return { value: r.value, clean: !r.odd && !r.irregular && r.alternate === undefined };
}

const str = (bytes: Uint8Array): PdfString => new PdfString(() => bytes, undefined, bytes.length);
const bytesOf = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));

/** A plain model of a value, to compare readings. */
function model(v: PdfValue): unknown {
  if (v instanceof PdfName) return { name: v.name };
  if (v instanceof PdfString) return { string: Buffer.from(v.bytes()).toString('hex') };
  if (v instanceof PdfRef) return { ref: [v.num, v.gen] };
  if (Array.isArray(v)) return v.map(model);
  if (v instanceof PdfDict) return { dict: v.entries.map(([k, e]) => [k, model(e)]) };
  return v;
}

function expectRoundTrip(v: PdfValue, readAlike = true): string {
  const text = written(v);
  const back = readBack(text);
  if (readAlike) expect(back.clean, text).toBe(true);
  expect(model(back.value)).toEqual(model(v));
  return text;
}

describe('the value serialiser', () => {
  it('writes the bytes of a name outside ! to ~, and # and the delimiters, as #xx', () => {
    expect(written(new PdfName('Type'))).toBe('/Type');
    expect(written(new PdfName('A B'))).toBe('/A#20B');
    expect(written(new PdfName('50%#off'))).toBe('/50#25#23off');
    expect(written(new PdfName('()<>[]{}/'))).toBe('/#28#29#3C#3E#5B#5D#7B#7D#2F');
    expect(written(new PdfName('Caf\xe9'))).toBe('/Caf#E9');
    expect(written(new PdfName(''))).toBe('/');
    // Every byte but NUL (which no name may hold), in a name of its own, reads back as written. (A name that holds a
    // vertical tab, however it is written, is one the parser notes as read otherwise by readers that take that byte
    // for white space: only its value is compared.)
    for (let c = 1; c < 256; c += 1) expectRoundTrip(new PdfName(`N${String.fromCharCode(c)}x`), c !== 0x0b);
    let all = '';
    for (let c = 1; c < 128; c += 1) if (c !== 0x0b) all += String.fromCharCode(c);
    expectRoundTrip(new PdfName(all));
  });

  it('writes strings as hex strings, any bytes', () => {
    expect(written(str(bytesOf('Invoice (copy)')))).toBe('<496E766F6963652028636F707929>');
    expect(written(str(new Uint8Array(0)))).toBe('<>');
    const every = Uint8Array.from({ length: 256 }, (_, i) => i);
    expectRoundTrip(str(every));
    expectRoundTrip(str(bytesOf('\\) unbalanced ( and \r\n line ends')));
  });

  it('writes numbers in digits without an exponent, read back as the same value', () => {
    const cases: [number, string][] = [
      [0, '0'],
      [-0, '0'],
      [42, '42'],
      [-17, '-17'],
      [2147483647, '2147483647'],
      [-2147483648, '-2147483648'],
      [0.5, '0.5'],
      [-0.25, '-0.25'],
      [595.28, '595.28'],
      [0.1, '0.1'],
      [1e-7, '0.0000001'],
      [-1.5e-7, '-0.00000015'],
      [1e21, '1000000000000000000000'],
      [3.403e38, `3403${'0'.repeat(35)}`],
      [-3.403e38, `-3403${'0'.repeat(35)}`],
      [1.175e-38, `0.${'0'.repeat(37)}1175`],
    ];
    for (const [n, text] of cases) {
      expect(numberText(n)).toBe(text);
      expect(written(n)).toBe(text);
      // (-0 is written 0: the same number.)
      expect(Number(text) === n, text).toBe(true);
    }
  });

  let seed = 2026;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed / 2 ** 32;
  };
  /** A decimal text of `digits` significant digits times 10 to `exponent`. */
  const decimal = (digits: number, exponent: number): number => Number(`${next() < 0.5 ? '-' : ''}${(1 + next() * 8.999).toFixed(digits - 1)}e${exponent}`);

  it('reads back numbers as producers write them as the same value: up to 15 significant digits and 22 places', () => {
    for (let i = 0; i < 20_000; i += 1) {
      const places = Math.floor(next() * 7);
      const short = Math.round((next() * 65534 - 32767) * 10 ** places) / 10 ** places;
      const digits = 1 + Math.floor(next() * 15);
      // Between 1e-7 and 1e15, with at most 22 places.
      const exponent = Math.max(Math.floor(next() * 23) - 7, digits - 23);
      for (const n of [short, decimal(digits, exponent)]) {
        const text = numberText(n);
        expect(text).not.toMatch(/[eE+]/);
        expect(pdfNumber(bytesOf(text), 0).value === n, text).toBe(true);
        expect(Number(text)).toBe(n);
      }
    }
  });

  it('writes every real within the PDF/A-2 range without an exponent, read back within a relative 1e-15', () => {
    for (let i = 0; i < 20_000; i += 1) {
      const n = decimal(1 + Math.floor(next() * 17), Math.floor(next() * 77) - 38);
      if (n === 0 || Math.abs(n) < 1.175e-38 || Math.abs(n) > 3.403e38) continue;
      const text = numberText(n);
      expect(text).not.toMatch(/[eE+]/);
      // Exact for a reader that rounds correctly; for one that reads as pdf.js does, as close as its arithmetic allows.
      expect(Number(text)).toBe(n);
      expect(Math.abs(pdfNumber(bytesOf(text), 0).value - n) / Math.abs(n)).toBeLessThan(1e-15);
    }
  });

  it('refuses a number that is not one', () => {
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let caught: unknown;
      try {
        numberText(n);
      } catch (error) {
        caught = error;
      }
      expect((caught as { code?: string }).code).toBe('DAMAGED');
    }
  });

  it('writes arrays and dictionaries with a space only where two tokens would run together', () => {
    const page = new PdfDict([
      ['Type', new PdfName('Page')],
      ['MediaBox', [0, 0, 595.28, 841.89]],
      ['Rotate', 90],
      ['Contents', new PdfRef(12, 0)],
      ['Resources', new PdfDict([['Font', new PdfDict([['F1', new PdfRef(7, 0)]])]])],
      ['Annots', []],
      ['Title', str(bytesOf('Order 1001'))],
      ['Hidden', false],
      ['Missing', null],
    ]);
    const text = expectRoundTrip(page);
    expect(text).toBe('<</Type/Page/MediaBox[0 0 595.28 841.89]/Rotate 90/Contents 12 0 R/Resources<</Font<</F1 7 0 R>>>>/Annots[]/Title<4F726465722031303031>/Hidden false/Missing null>>');
    expectRoundTrip([[1, [2, [3]]], new PdfName('A'), new PdfName('B'), str(bytesOf('x')), true, new PdfRef(3, 2), new PdfDict([])]);
    // A key written twice is kept twice, in order (the reader decides which it reads).
    const twice = new PdfDict([['N', 1], ['N', 2]]);
    expect(written(twice)).toBe('<</N 1/N 2>>');
  });

  it('writes a stream dictionary with /Length as the length of its data, last', () => {
    const dict = new PdfDict([['Length', new PdfRef(9, 0)], ['Filter', new PdfName('FlateDecode')], ['DecodeParms', new PdfRef(8, 0)]]);
    const w = new ByteWriter();
    writeStreamDict(w, dict, 1234, refText);
    const text = Buffer.from(w.copy()).toString('latin1');
    expect(text).toBe('<</Filter/FlateDecode/DecodeParms 8 0 R/Length 1234>>');
    const data = bytesOf('BT /F1 12 Tf (Hello) Tj ET');
    const r = new Lexer(bytesOf(`<</Length ${data.length}>>\nstream\n${Buffer.from(data).toString('latin1')}\nendstream`), new Work(DEFAULT_LIMITS, undefined)).valueAt(0);
    expect((r.value as PdfDict).stream!.data).toEqual(data);
  });

  it('refuses what is not a value: a word, or a stream inside another object', async () => {
    const nested = new PdfDict([]);
    nested.stream = { data: new Uint8Array(1), declaredLength: 1, source: new Uint8Array(1), start: 0 };
    for (const v of [new PdfKeyword('foo'), [nested], new PdfDict([['K', nested]])]) {
      await expectCode(Promise.resolve().then(() => written(v)), 'DAMAGED');
      await expectCode(Promise.resolve().then(() => writtenInSteps(v, 0).text), 'DAMAGED');
    }
  });

  it('writes the same bytes in steps, with the same references in the same order, and a step where it is due', () => {
    const many = Array.from({ length: 2500 }, (_, k) => new PdfRef(10 + k, 0));
    const values: PdfValue[] = [
      new PdfDict([
        ['Type', new PdfName('Page')],
        ['Resources', new PdfDict([['XObject', new PdfDict([['Im1', new PdfRef(5, 0)]])], ['Rows', many]])],
        ['Annots', [new PdfRef(3, 0), new PdfDict([['P', new PdfRef(4, 0)]]), [[new PdfRef(6, 0)], 7]]],
        ['Missing', null],
      ]),
      [[1, [2, [3]]], new PdfName('A'), str(bytesOf('x')), true, new PdfRef(3, 2), new PdfDict([])],
      many,
      new PdfRef(1, 0),
      12.5,
    ];
    for (const v of values) {
      const once = writtenWith((w, ref) => writeValue(w, v, ref));
      // A step due after every 1,000 references, as the copy asks for one; and after every value.
      for (const every of [1000, 0]) {
        const steps = writtenInSteps(v, every);
        expect(steps.text).toBe(once.text);
        expect(steps.refs).toEqual(once.refs);
        expect(steps.steps).toBe(every === 0 ? steps.chances : Math.floor(once.refs.length / every));
      }
    }
    const dict = new PdfDict([['Length', new PdfRef(9, 0)], ['Filter', new PdfName('FlateDecode')], ['Rows', many]]);
    const once = writtenWith((w, ref) => writeStreamDict(w, dict, 1234, ref));
    const steps = writtenWith(function* (w, ref, due) {
      yield* writeStreamDictSteps(w, dict, 1234, ref, due);
    }, 1000);
    expect(steps.text).toBe(once.text);
    expect(steps.refs).toEqual(once.refs);
    expect(steps.steps).toBe(2);
    const entry = writtenWith((w, ref) => writeEntry(w, 'Rows', many, ref));
    const entrySteps = writtenWith(function* (w, ref, due) {
      yield* writeEntrySteps(w, 'Rows', many, ref, due);
    }, 1000);
    expect(entrySteps.text).toBe(entry.text);
    expect(entrySteps.refs).toEqual(entry.refs);
  });

  it('runs the steps a reference comes with where the reference is met: in an array, as an entry and in a stream dictionary', () => {
    const log: string[] = [];
    // Each reference: two steps of its own, then its text.
    const ref: RefSteps = (out, r) =>
      (function* (): Generator<void, void, void> {
        log.push(`start ${r.num}`);
        yield;
        yield;
        log.push(`end ${r.num}`);
        out.text(`${r.num} 0 R`);
      })();
    const run = (steps: Generator<void, void, void>): number => {
      let n = 0;
      while (!steps.next().done) n += 1;
      return n;
    };
    const w = new ByteWriter(16);
    const v = new PdfDict([['Rows', [new PdfRef(1, 0), new PdfRef(2, 0), 3]], ['Logo', new PdfRef(3, 0)]]);
    expect(run(writeValueSteps(w, v, ref, () => false))).toBe(6);
    expect(Buffer.from(w.copy()).toString('latin1')).toBe('<</Rows[1 0 R 2 0 R 3]/Logo 3 0 R>>');
    expect(log).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
    const s = new ByteWriter(16);
    expect(run(writeStreamDictSteps(s, new PdfDict([['Length', 5], ['Rows', [new PdfRef(4, 0)]]]), 5, ref, () => false))).toBe(2);
    expect(Buffer.from(s.copy()).toString('latin1')).toBe('<</Rows[4 0 R]/Length 5>>');
    const one = new ByteWriter(16);
    expect(run(writeValueSteps(one, new PdfRef(6, 0), ref, () => false))).toBe(2);
    expect(Buffer.from(one.copy()).toString('latin1')).toBe('6 0 R');
  });
});

describe('long strings, decoded and written in steps', () => {
  const STEP = 64 * 1024;
  /** Long strings as the parser reads them: literal ones with an escape at and across a step's end, plain ones, and hex ones. */
  const written: string[] = [];
  for (const at of [STEP - 2, STEP - 1, STEP, STEP + 1, 2 * STEP - 1]) {
    for (const escape of ['\\n', '\\101', '\\5', '\\\\', '\\(', '\\\r\n', '\\\n', '\\q']) written.push(`(${'a'.repeat(at)}${escape}${'Example Shop '.repeat(6_000)})`);
  }
  written.push(`(${'Thank you for your order. '.repeat(10_000)})`);
  written.push(`(${'b'.repeat(3 * STEP)}\\)`);
  written.push(`<${'4F 6b\n'.repeat(30_000)}7>`);
  written.push(`<${'ab'.repeat(STEP)}c>`);
  written.push(`<${'0123456789abcdef'.repeat(20_000)}>`);
  const parsed = (s: string): PdfString => readBack(s).value as PdfString;

  it('decode to the bytes a decoding at once gives, with a step after every 64 KB read', () => {
    for (const s of written) {
      const string = parsed(s);
      const steps = string.bytesSteps();
      let n = 0;
      let step = steps.next();
      for (; !step.done; step = steps.next()) n += 1;
      expect(Buffer.from(step.value).equals(Buffer.from(string.bytes())), s.slice(-24)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(Math.floor((s.length - 2) / STEP));
    }
    // A string the parser did not read gives its bytes at once.
    const bytes = bytesOf('Example Shop');
    const own = str(bytes).bytesSteps().next();
    expect(own.done && own.value).toBe(bytes);
  });

  it('are written as writeValue writes them, alone, in an array and in a dictionary, with steps inside each', () => {
    for (const s of written) {
      const string = parsed(s);
      for (const v of [string, [1, string, new PdfName('Note')], new PdfDict([['Note', string]])]) {
        const once = writtenWith((w, ref) => writeValue(w, v, ref));
        const steps = writtenInSteps(v, 0);
        expect(steps.text === once.text, s.slice(-24)).toBe(true);
        expect(steps.steps).toBeGreaterThan(1);
      }
      const entry = writtenWith((w, ref) => writeEntry(w, 'Note', string, ref));
      const entrySteps = writtenWith(function* (w, ref, due) {
        yield* writeEntrySteps(w, 'Note', string, ref, due);
      }, 0);
      expect(entrySteps.text === entry.text).toBe(true);
    }
  });

  it('writes the hex string writeHexString writes, with a chance to give a step after every 32 KB of the string', () => {
    for (const length of [0, 1, 32 * 1024 - 1, 32 * 1024, 32 * 1024 + 1, 100_000]) {
      const bytes = new Uint8Array(length).map((_, i) => (i * 7 + 3) & 0xff);
      const once = new ByteWriter(16);
      writeHexString(once, bytes);
      const w = new ByteWriter(16);
      let chances = 0;
      const steps = writeHexStringSteps(w, bytes, () => {
        chances += 1;
        return true;
      });
      while (!steps.next().done);
      expect(Buffer.from(w.copy()).equals(Buffer.from(once.copy())), `${length} bytes`).toBe(true);
      expect(chances).toBe(Math.ceil(length / (32 * 1024)));
    }
  });
});

/**
 * What `write` writes (run to the end), the references it was given in order, how many steps it gave, and how many
 * times it asked whether one was due. With `every`, a step is due after every `every` references (0: whenever asked).
 */
function writtenWith(
  write: (w: ByteWriter, ref: RefSteps, due: () => boolean) => Generator<void, void, void> | void,
  every = 0,
): { text: string; refs: string[]; steps: number; chances: number } {
  const w = new ByteWriter(16);
  const refs: string[] = [];
  let since = 0;
  let chances = 0;
  const ref: RefSteps = (out, r) => {
    refs.push(`${r.num} ${r.gen}`);
    since += 1;
    refText(out, r);
    return undefined;
  };
  const due = (): boolean => {
    chances += 1;
    if (since < every) return false;
    since = 0;
    return true;
  };
  let steps = 0;
  const run = write(w, ref, due);
  if (run !== undefined) while (!run.next().done) steps += 1;
  return { text: Buffer.from(w.copy()).toString('latin1'), refs, steps, chances };
}

/** As `writtenWith`, for `writeValueSteps` of `v`. */
function writtenInSteps(v: PdfValue, every: number): { text: string; refs: string[]; steps: number; chances: number } {
  return writtenWith(function* (w, ref, due) {
    yield* writeValueSteps(w, v, ref, due);
  }, every);
}
