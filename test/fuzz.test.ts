// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A short, seeded mutation fuzz. Every mutated file ends in a result or a PdfToolsError, quickly; and an
// action written into a file is never missed: the result counts it, or the call fails.

import { inspect, PdfToolsError, type ActiveKind } from '../src/index.ts';
import { appendUpdate, doc, latin1 } from './support/build.ts';
import { CASES, caseParts } from './support/kinds.ts';
import { GLITCHES, HEADER_FORMS } from './support/forms.ts';
import { streamFile, type StreamFileOptions } from './support/streams.ts';

/** mulberry32: a small seeded generator, so a failure can be replayed from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = Number(process.env.FUZZ_SEED ?? 20261202);
const CASES_TO_RUN = Number(process.env.FUZZ_CASES ?? 3000);
const BUDGET_MS = 15_000;

const bases: Uint8Array[] = [
  doc(),
  doc({ xref: 'stream', predictor: true }),
  doc({ compressCore: true }),
  doc({ objectStreams: [{ num: 20, plain: true, members: [{ num: 9, body: '<< /Title (x) /Kids [1 2 3] >>' }, { num: 10, body: '[/A /B (c) <0d0a>]' }] }] }),
  appendUpdate(doc(caseParts(CASES[0])), { objects: [{ num: 9, body: '<< >>' }] }),
  doc({ ...caseParts(CASES[10]), encrypt: { user: '', owner: 'o' } }),
];

/** Actions that can be written into a file, with the kind each one is counted as. */
const INJECTIONS: { kind: ActiveKind; body: string }[] = [
  { kind: 'javascript', body: '<< /S /JavaScript /JS (x) >>' },
  { kind: 'launch', body: '<< /S /Launch /F (a) >>' },
  { kind: 'uri', body: '<< /S /URI /URI (u) >>' },
  { kind: 'submitForm', body: '<< /S /SubmitForm /F (f) >>' },
  { kind: 'goToRemote', body: '<< /S /GoToR /F (r) /D [0 /Fit] >>' },
  { kind: 'xfa', body: '<< /XFA [] >>' },
  { kind: 'additionalActions', body: '<< /AA << >> >>' },
  { kind: 'javascript', body: '<< /S /J#61vaScript >>' },
];

function mutate(base: Uint8Array, r: () => number): { bytes: Uint8Array; injected?: ActiveKind; dangling?: boolean } {
  const bytes = base.slice();
  const at = Math.floor(r() * bytes.length);
  const pick = r();
  if (pick < 0.25) {
    // flip a few bytes
    const n = 1 + Math.floor(r() * 8);
    for (let i = 0; i < n; i += 1) bytes[Math.floor(r() * bytes.length)] = Math.floor(r() * 256);
    return { bytes };
  }
  if (pick < 0.4) {
    // cut out a range
    const len = Math.floor(r() * 64);
    return { bytes: new Uint8Array([...bytes.subarray(0, at), ...bytes.subarray(at + len)]) };
  }
  if (pick < 0.5) {
    // repeat a range
    const len = Math.floor(r() * 200);
    return { bytes: new Uint8Array([...bytes.subarray(0, at + len), ...bytes.subarray(at, at + len), ...bytes.subarray(at + len)]) };
  }
  if (pick < 0.6) {
    // truncate
    return { bytes: bytes.subarray(0, at) };
  }
  if (pick < 0.7) {
    // insert PDF tokens
    const tokens = ['<<', '>>', '[', ']', '(', ')', '/S', '/JS', '0 R', '1 0 obj', 'endobj', 'stream\n', 'endstream', 'xref', 'trailer', 'startxref', '%%EOF', '#', '\\', '99999999999', '-1'];
    const t = Array.from({ length: 1 + Math.floor(r() * 6) }, () => tokens[Math.floor(r() * tokens.length)]).join(' ');
    return { bytes: new Uint8Array([...bytes.subarray(0, at), ...latin1(` ${t} `), ...bytes.subarray(at)]) };
  }
  if (pick < 0.75) {
    // an object stream typed wrongly or not at all, its /N given directly or by reference, holding a launch
    // action; nothing points at it and its data is not compressed
    const type = ['', '/Type /XRef /W [1 1 1] /Size 0', '/Type /Foo', '/Type /ObjStm'][Math.floor(r() * 4)];
    const num = 800 + Math.floor(r() * 50);
    const indirect = r() < 0.5;
    const data = `${num + 100} 0 << /S /Launch /F (a) >>\n`;
    const first = String(num + 100).length + 3;
    const blob = `\n${indirect ? `${num + 50} 0 obj ${first} endobj\n` : ''}${num} 0 obj\n<< ${type} /N 1 /First ${indirect ? `${num + 50} 0 R` : first} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
    return { bytes: new Uint8Array([...bytes.subarray(0, at), ...latin1(blob), ...bytes.subarray(at)]), injected: 'launch' };
  }
  if (pick < 0.8) {
    // a reference from the catalog to an object that does not exist
    const t = Buffer.from(bytes).toString('latin1');
    const i = t.indexOf('/Type /Catalog');
    if (i < 0) return { bytes };
    return { bytes: latin1(t.slice(0, i) + '/OpenAction 999999 0 R ' + t.slice(i)), dangling: true };
  }
  if (pick < 0.88) {
    // write a launch action into the file with an unusual header (not one with a comment between its
    // tokens, which only a cross-reference entry can lead to), or with syntax pdf-lib refuses
    const forms = HEADER_FORMS.filter((f) => !/\d %/.test(f.header));
    const form = forms[Math.floor(r() * forms.length)];
    const num = 700 + Math.floor(r() * 100);
    const header = form.header.replace(/4/, String(num));
    const body = r() < 0.5 ? '<< /S /Launch /F (a) >>' : GLITCHES[Math.floor(r() * GLITCHES.length)].body;
    const object = latin1(`\n${header} ${body}\nendobj\n`);
    return { bytes: new Uint8Array([...bytes.subarray(0, at), ...object, ...bytes.subarray(at)]), injected: 'launch' };
  }
  // write an action object into the file at a random place
  const inj = INJECTIONS[Math.floor(r() * INJECTIONS.length)];
  const num = 700 + Math.floor(r() * 100);
  const object = latin1(`\n${num} 0 obj\n${inj.body}\nendobj\n`);
  return { bytes: new Uint8Array([...bytes.subarray(0, at), ...object, ...bytes.subarray(at)]), injected: inj.kind };
}

describe('mutation fuzz', () => {
  it(`never hangs, throws only PdfToolsError, and never misses a written-in action (seed ${SEED})`, async () => {
    const r = rng(SEED);
    const started = performance.now();
    let run = 0;
    let injected = 0;
    let errors = 0;
    const codes = new Map<string, number>();
    for (; run < CASES_TO_RUN && performance.now() - started < BUDGET_MS; run += 1) {
      const base = bases[run % bases.length];
      const m = mutate(base, r);
      const t0 = performance.now();
      try {
        const result = await inspect(m.bytes, { limits: { timeoutMs: 2_000 } });
        if (m.dangling) throw new Error(`case ${run}: a reference to a missing object was reported clean`);
        if (m.injected) {
          injected += 1;
          expect(result.active[m.injected], `case ${run}: ${m.injected} written in but not counted`).toBeGreaterThanOrEqual(1);
        }
      } catch (error) {
        if (!(error instanceof PdfToolsError)) throw new Error(`case ${run} (seed ${SEED}) threw ${String(error)}`);
        if (m.dangling) expect(error.code, `case ${run}`).not.toBe('LIMIT_EXCEEDED');
        expect(error.code, `case ${run}`).not.toBe('INTERNAL');
        errors += 1;
        codes.set(error.code, (codes.get(error.code) ?? 0) + 1);
      }
      expect(performance.now() - t0, `case ${run} took too long`).toBeLessThan(2_500);
    }
    expect(run).toBeGreaterThanOrEqual(Math.min(CASES_TO_RUN, 1000));
    expect(injected).toBeGreaterThan(50);
    expect(errors).toBeLessThan(run);
  });
});

describe('loosely written object and cross-reference streams, seeded', () => {
  it(`every combination is counted or refused, never reported clean (seed ${SEED})`, async () => {
    const r = rng(SEED + 1);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const started = performance.now();
    let run = 0;
    for (; run < 600 && performance.now() - started < BUDGET_MS; run += 1) {
      const o: StreamFileOptions = {
        objStmType: pick(['/Type /ObjStm', '', '/Type /XRef', '/Type /Foo']),
        objStmExtra: pick(['', '/W [1 1 1] /Size 0', '/W [1 0 0] /Index []']),
        structural: pick(['direct', 'indirect'] as const),
        compress: r() < 0.5,
        indirectLength: r() < 0.3,
        xrefTyped: r() < 0.5,
        pointsIn: r() < 0.5,
        catalog: pick(['/OpenAction 5 0 R', '']),
      };
      let bytes = streamFile(o);
      const mutated = r() < 0.3;
      if (mutated) bytes = mutate(bytes, r).bytes;
      try {
        const result = await inspect(bytes, { limits: { timeoutMs: 2_000 } });
        if (!mutated) expect(result.active.javascript, `${run}: ${JSON.stringify(o)}`).toBe(1);
      } catch (error) {
        if (!(error instanceof PdfToolsError)) throw new Error(`case ${run} threw ${String(error)}`);
        expect(error.code, `${run}: ${JSON.stringify(o)}`).not.toBe('INTERNAL');
      }
    }
    expect(run).toBeGreaterThanOrEqual(300);
  });
});
