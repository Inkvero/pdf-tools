// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A stamped file is the input followed by an incremental update: its first input.length bytes are the input, byte for
// byte, on every input stamp() accepts, so the original stays recoverable from any stamped file. Checked here on every
// input the stamp tests build (section kinds, updates, repairs, contents, boxes, signatures, bytes after %%EOF), on
// those inputs with other endings, on files with many pages, and on seeded mutations of them.

import { PdfToolsError, stamp } from '../src/index.ts';
import { latin1 } from './support/build.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { SOUND_REPAIR_KINDS } from './support/repair-kinds.ts';
import { shop } from './support/shop.ts';
import { STAMP_CASES, stampCase } from './support/stamp-cases.ts';
import { ACCEPTED } from './support/updates.ts';

const cat = (...parts: (Uint8Array | string)[]): Uint8Array => new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === 'string' ? latin1(p) : p))));

/** Whether `out` begins with `input`, byte for byte. */
const beginsWith = (out: Uint8Array, input: Uint8Array): boolean => out.length >= input.length && Buffer.compare(out.subarray(0, input.length), input) === 0;

interface Tally {
  stamped: number;
  refused: number;
  failures: string[];
}

/** Stamps `input`; a stamped file must begin with it. A refusal is a PdfToolsError; anything else is thrown. */
async function check(name: string, input: Uint8Array, tally: Tally): Promise<void> {
  const copy = input.slice();
  let bytes: Uint8Array;
  try {
    ({ bytes } = await stamp(input, { text: 'Received 2026-12-26, opened by the accounts office' }));
  } catch (e) {
    if (!(e instanceof PdfToolsError)) throw e;
    tally.refused += 1;
    return;
  }
  tally.stamped += 1;
  // The input itself is left as it was, and the output begins with it.
  if (Buffer.compare(input, copy) !== 0) tally.failures.push(`${name}: the input was changed`);
  if (!beginsWith(bytes, copy)) tally.failures.push(`${name}: the output does not begin with the input (${copy.length} bytes in, ${bytes.length} out)`);
  else if (bytes.length === copy.length) tally.failures.push(`${name}: nothing was appended`);
}

const fresh = (): Tally => ({ stamped: 0, refused: 0, failures: [] });

/** The named inputs: every stamp case, every repair kind read soundly, every accepted update shape, PDF/A, many pages. */
function named(): [string, Uint8Array][] {
  const out: [string, Uint8Array][] = [];
  for (const name of STAMP_CASES) out.push([`case ${name}`, stampCase(name)]);
  for (const [name, make] of Object.entries(SOUND_REPAIR_KINDS)) out.push([`repair ${name}`, make()]);
  for (const c of ACCEPTED) out.push([`update ${c.name}`, c.bytes()]);
  for (const space of ['rgb', 'gray', 'cmyk'] as const) out.push([`pdfa ${space}`, pdfaInvoice({ title: `Append ${space}`, space })]);
  for (const pages of [1, 40, 400]) {
    out.push([`shop ${pages} pages, table`, shop({ pages })]);
    out.push([`shop ${pages} pages, xref stream`, shop({ pages, xref: 'stream' })]);
  }
  return out;
}

/** Endings put in place of the input's own: none at all, CR LF, bytes after %%EOF, a second %%EOF, a partial file. */
const ENDINGS: [string, (b: Uint8Array) => Uint8Array][] = [
  ['no final EOL', (b) => (b.at(-1) === 0x0a ? b.subarray(0, -1) : b)],
  ['no final EOL and no %%EOF', (b) => { const t = Buffer.from(b).toString('latin1'); const i = t.lastIndexOf('%%EOF'); return i < 0 ? b : b.subarray(0, i); }],
  ['CR LF end', (b) => cat(b.at(-1) === 0x0a ? b.subarray(0, -1) : b, '\r\n')],
  ['spaces after %%EOF', (b) => cat(b, '   \n\n')],
  ['NUL bytes after %%EOF', (b) => cat(b, new Uint8Array(4096))],
  ['text after %%EOF', (b) => cat(b, 'Downloaded from the supplier portal\n')],
  ['binary after %%EOF', (b) => cat(b, new Uint8Array(Array.from({ length: 300 }, (_, i) => (i * 73 + 11) % 256)))],
  ['a second %%EOF', (b) => cat(b, '%%EOF\n')],
  ['a partial copy after %%EOF', (b) => cat(b, b.subarray(0, Math.min(500, b.length)))],
];

/** A small seeded generator, so that a failure names an input that can be built again. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One mutation of `b`: bytes changed, a run cut out, a run repeated, or the file cut short. */
function mutate(b: Uint8Array, r: () => number): Uint8Array {
  const at = Math.floor(r() * b.length);
  const len = 1 + Math.floor(r() * 16);
  switch (Math.floor(r() * 4)) {
    case 0: {
      const c = b.slice();
      for (let i = 0; i < len && at + i < c.length; i += 1) c[at + i] = Math.floor(r() * 256);
      return c;
    }
    case 1:
      return cat(b.subarray(0, at), b.subarray(Math.min(b.length, at + len)));
    case 2:
      return cat(b.subarray(0, at + len), b.subarray(at));
    default:
      return b.subarray(0, Math.max(1, at));
  }
}

test('every named input that is stamped begins the stamped file unchanged', async () => {
  const tally = fresh();
  for (const [name, input] of named()) await check(name, input, tally);
  expect(tally.failures).toEqual([]);
  // The stamp cases, the sound repairs and the accepted updates are stamped nearly all; the count keeps the check honest.
  expect(tally.stamped).toBeGreaterThan(80);
});

test('the same inputs with other endings: no final EOL, CR LF, bytes after %%EOF', async () => {
  const tally = fresh();
  for (const [name, input] of named()) {
    for (const [ending, change] of ENDINGS) await check(`${name}, ${ending}`, change(input), tally);
  }
  expect(tally.failures).toEqual([]);
  expect(tally.stamped).toBeGreaterThan(600);
});

test('seeded mutations of the stamp cases: every one that is stamped begins with its input', async () => {
  const tally = fresh();
  const bases = STAMP_CASES.map((name) => [name, stampCase(name)] as const);
  const r = rng(0x5eed);
  for (let i = 0; i < 3000; i += 1) {
    const [name, base] = bases[i % bases.length];
    let input = mutate(base, r);
    if (r() < 0.3) input = mutate(input, r);
    await check(`mutation ${i} of ${name}`, input, tally);
  }
  expect(tally.failures).toEqual([]);
  // Most mutations are refused (a damaged section is not updated); some hundreds are still stamped.
  expect(tally.stamped).toBeGreaterThan(120);
});
