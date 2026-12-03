// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A short, seeded mutation fuzz. Every mutated file ends in a result or a PdfToolsError, quickly; and an
// action written into a file is never missed: the result counts it, or the call fails.

import { inspect, PdfToolsError, type ActiveKind } from '../src/index.ts';
import { appendUpdate, doc, latin1, rawPdf } from './support/build.ts';
import { CASES, caseParts } from './support/kinds.ts';
import { GLITCHES, HEADER_FORMS } from './support/forms.ts';
import { ODDITIES } from './support/oddities.ts';
import { mismatchFile, streamFile, type StreamFileOptions } from './support/streams.ts';
import { hiddenFile, hiddenNameFile, reachesScript } from './support/hidden.ts';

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
  { kind: 'additionalActions', body: '<< /AA << /O << /S /URI /URI (u) >> >> >>' },
  { kind: 'javascript', body: '<< /S /J#61vaScript >>' },
];

function mutate(base: Uint8Array, r: () => number): { bytes: Uint8Array; injected?: ActiveKind; dangling?: boolean; glitch?: boolean; damage?: boolean; commented?: boolean } {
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
  if (pick < 0.82) {
    // odd syntax inside the object that holds an action (or the catalog), and sometimes a decoy catalog
    const t = Buffer.from(bytes).toString('latin1');
    const holders = ['/S /JavaScript', '/EF', '/Type /Catalog'].map((k) => t.indexOf(k)).filter((i) => i >= 0);
    if (holders.length === 0) return { bytes };
    const h = holders[Math.floor(r() * holders.length)];
    const open = t.lastIndexOf('<<', h);
    if (open < 0) return { bytes };
    const odd = ODDITIES[Math.floor(r() * ODDITIES.length)];
    const text = odd.swallowsNext ? `/Z 1 ${odd.text} /Z2 2` : odd.text;
    let out = t.slice(0, open + 2) + ` ${text} ` + t.slice(open + 2);
    if (r() < 0.5) {
      const i = out.indexOf('endobj') + 7;
      out = out.slice(0, i) + `${900 + Math.floor(r() * 50)} 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` + out.slice(i);
    }
    return { bytes: latin1(out), damage: true };
  }
  if (pick < 0.84) {
    // damage as uploads have it: a wrong startxref, bytes inserted after the first object, a cut tail, a mail
    // header before the file, garbage after it
    const t = Buffer.from(bytes).toString('latin1');
    const kind = Math.floor(r() * 5);
    let out = t;
    if (kind === 0) out = t.replace(/startxref\s+(\d+)/, (_, n: string) => `startxref\n${Math.max(0, Number(n) + Math.floor(r() * 41) - 20)}`);
    else if (kind === 1) {
      const i = t.indexOf('endobj') + 7;
      out = t.slice(0, i) + '%'.repeat(1 + Math.floor(r() * 30)) + '\n' + t.slice(i);
    } else if (kind === 2) out = t.slice(0, Math.max(10, t.length - 1 - Math.floor(r() * 200)));
    else if (kind === 3) out = 'From: a\nSubject: b\n\n' + t;
    else out = t + '\x00garbage\n';
    return { bytes: latin1(out), damage: true };
  }
  if (pick < 0.88) {
    // write a launch action into the file with an unusual header (every form, comments between the tokens
    // and over-long numbers included), or with syntax pdf-lib refuses
    const forms = HEADER_FORMS;
    const form = forms[Math.floor(r() * forms.length)];
    const num = 700 + Math.floor(r() * 100);
    const header = form.header.replace(/4/, String(num));
    const glitch = r() >= 0.5;
    const body = glitch ? GLITCHES[Math.floor(r() * GLITCHES.length)].body : '<< /S /Launch /F (a) >>';
    const object = latin1(`\n${header} ${body}\nendobj\n`);
    // A header with a comment between its tokens is parsed when read forwards; hidden in parsed data it counts
    // as unresolved instead.
    const commented = /\d\s*%/.test(header);
    return { bytes: new Uint8Array([...bytes.subarray(0, at), ...object, ...bytes.subarray(at)]), injected: 'launch', glitch, commented };
  }
  // write an action object into the file at a random place
  const inj = INJECTIONS[Math.floor(r() * INJECTIONS.length)];
  const num = 700 + Math.floor(r() * 100);
  const object = latin1(`\n${num} 0 obj\n${inj.body}\nendobj\n`);
  return { bytes: new Uint8Array([...bytes.subarray(0, at), ...object, ...bytes.subarray(at)]), injected: inj.kind };
}

const baseline = new Map<Uint8Array, Record<string, number>>();

describe('mutation fuzz', () => {
  beforeAll(async () => {
    for (const b of bases) baseline.set(b, (await inspect(b)).active);
  });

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
        if (m.dangling) expect(result.active.unresolved, `case ${run}: a reference to a missing object was reported clean`).toBeGreaterThanOrEqual(1);
        if (m.injected) {
          injected += 1;
          // An object with syntax pdf-lib refuses is kept as undecodable: nothing refers to it, so it may
          // be read as nothing, but the file is then marked repaired.
          const seen =
            result.active[m.injected] + (m.glitch ? result.active.unresolved + (result.structure.repaired ? 1 : 0) : 0) + (m.commented ? result.active.unresolved : 0);
          expect(seen, `case ${run}: ${m.injected} written in but not counted`).toBeGreaterThanOrEqual(1);
        }
        if (m.damage) {
          // Damage must not hide what the undamaged file has: its counts stay, or something counts as unresolved.
          const before = baseline.get(base)!;
          const kept = Object.entries(before).every(([k, n]) => result.active[k as ActiveKind] >= n);
          expect(kept || result.active.unresolved > 0, `case ${run}: damage lost active content`).toBe(true);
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

describe('object stream members whose header number differs from their entry, with a decoy, seeded', () => {
  it(`the member is counted under the entry number, or the file refused (seed ${SEED})`, async () => {
    const r = rng(SEED + 2);
    const cases: { member: string; user: string; kind: ActiveKind }[] = [
      { member: '/Launch', user: '/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 5 5] /A << /S 7 0 R /F (a) >> >>]', kind: 'launch' },
      { member: '/Screen', user: '/Annots [<< /Type /Annot /Subtype 7 0 R /Rect [0 0 5 5] >>]', kind: 'media' },
      { member: '<< /S /JavaScript /JS (x) >>', user: '/AA << /O 7 0 R >>', kind: 'javascript' },
      { member: '<< /S /URI /URI (u) >>', user: '/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 5 5] /A 7 0 R >>]', kind: 'uri' },
    ];
    for (let run = 0; run < 300; run += 1) {
      const c = cases[Math.floor(r() * cases.length)];
      let bytes = mismatchFile(c.member, c.user);
      const mutated = r() < 0.3;
      if (mutated) bytes = mutate(bytes, r).bytes;
      try {
        const result = await inspect(bytes, { limits: { timeoutMs: 2_000 } });
        if (!mutated) expect(result.active[c.kind], `${run}`).toBeGreaterThanOrEqual(1);
      } catch (error) {
        if (!(error instanceof PdfToolsError)) throw new Error(`case ${run} threw ${String(error)}`);
        expect(error.code).not.toBe('INTERNAL');
      }
    }
  });
});

describe('stream token soup in the catalog, against pdf.js, seeded', () => {
  it(`where pdf.js sees the open action script, it is counted or unresolved (seed ${SEED})`, async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const r = rng(SEED + 3);
    const ws = ['\x20', '\x09', '\x0d', '\x0a', '\x00', '\x0c'];
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    let seen = 0;
    const started = performance.now();
    for (let run = 0; run < 400 && performance.now() - started < BUDGET_MS; run += 1) {
      const lengthValue = Math.floor(r() * 40);
      const parts: string[] = [];
      for (let k = 0, n = 1 + Math.floor(r() * 6); k < n; k += 1) {
        parts.push(
          pick([
            () => `/X << /Length ${pick([String(lengthValue), '9 0 R', String(lengthValue + 3)])} >> stream${pick(['\n', '\r\n', ' \n', ''])}`,
            () => `endstream${pick(ws)}`,
            () => `${pick(['endsteam', 'endstrea'])}${pick(ws)}`,
            () => pick(['>>', 'endobj', '[', ']', '<<', '/K (v)', '%c\r']),
            () => `/Y [ << /Length 9 0 R >> stream${pick(ws)}`,
          ])(),
        );
      }
      const body =
        `1 0 obj\n<< /Type /Catalog /Pages 2 0 R ${parts.join(' ')} /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>\nendobj\n` +
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n' +
        `9 0 obj ${lengthValue} endobj\n`;
      const bytes = rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 9: '9 0 obj' });
      let theirs = false;
      const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, stopAtErrors: false });
      try {
        theirs = await (await task.promise).hasJSActions();
      } catch {
        // pdf.js could not open it
      } finally {
        await task.destroy();
      }
      let ours = 0;
      try {
        const result = await inspect(bytes, { limits: { timeoutMs: 2_000 } });
        ours = result.active.javascript + result.active.unresolved;
      } catch (error) {
        if (!(error instanceof PdfToolsError)) throw new Error(`case ${run} threw ${String(error)}`);
        expect(error.code).not.toBe('INTERNAL');
        ours = 1;
      }
      if (theirs) {
        seen += 1;
        expect(ours, `case ${run}: ${JSON.stringify(parts)}`).toBeGreaterThan(0);
      }
    }
    expect(seen).toBeGreaterThan(20);
  });
});

describe('headers with comments between their tokens written into parsed data, seeded', () => {
  it(`never a clean report (seed ${SEED})`, async () => {
    const r = rng(SEED + 4);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const chars = ['0', '9', '-', '+', '.', 'a', ' ', '%', '(', ')', 'obj', '\t'];
    for (let run = 0; run < 400; run += 1) {
      const comment = () => `%${Array.from({ length: Math.floor(r() * 6) }, () => pick(chars)).join('')}${pick(['\n', '\r', '\r\n'])}`;
      const gap = () => Array.from({ length: 1 + Math.floor(r() * 4) }, () => (r() < 0.6 ? comment() : pick([' ', '\n', '\t']))).join('');
      const header = r() < 0.5 ? `7 0 ${gap()}obj` : `7 ${gap()}0 ${gap()}obj`;
      if (!header.includes('%')) continue;
      const hidden = `${header} <</S/Launch/F(a)>> endobj`;
      const holder = r() < 0.5 ? `6 0 obj\n<< /Length ${hidden.length + 2} >>\nstream\n\n${hidden}\n\nendstream\nendobj\n` : `6 0 obj\n(${hidden.replace(/[()\\]/g, (c) => `\\${c}`)})\nendobj\n`;
      const body = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n' + holder;
      const bytes = rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 6: '6 0 obj' });
      try {
        const result = await inspect(bytes, { limits: { timeoutMs: 2_000 } });
        expect(result.active.launch + result.active.unresolved, `${run}: ${JSON.stringify(header)}`).toBeGreaterThan(0);
      } catch (error) {
        // A header-like run of numbers in the comments that is not a valid object number: refused, also fine.
        if (!(error instanceof PdfToolsError) || error.code !== 'DAMAGED') throw error;
      }
    }
  });
});

describe('hidden headers with random separators, comments and prefixes, seeded (superset)', () => {
  it(`never a clean zero (seed ${SEED})`, async () => {
    const r = rng(SEED + 5);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const ws = ['\x00', '\t', '\n', '\x0b', '\x0c', '\r', ' '];
    const junkChars = ['0', '7', '-', '+', '.', '%', '(', ')', 'obj', 'a', '<', '>', '/', '\\', ' '];
    const comment = () => `%${Array.from({ length: Math.floor(r() * 8) }, () => pick(junkChars)).join('')}${pick(['\n', '\r'])}`;
    const sep = () => Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(ws)).join('');
    const gap = () => {
      let s = sep();
      const lines = r() < 0.5 ? 0 : Math.floor(r() * 60);
      for (let i = 0; i < lines; i += 1) s += comment() + (r() < 0.5 ? sep() : '');
      return s;
    };
    const prefixes = ['', '(%) ', '(a%b) ', '/n#25 ', '[(%)] ', '\x9c\x01\xff%', '(abc\n%) ', '<25> ', '%%EOF\n'];
    const started = performance.now();
    let run = 0;
    for (; run < 600 && performance.now() - started < BUDGET_MS; run += 1) {
      const header = r() < 0.5 ? `7${gap()}0${gap()}obj` : `7 0${gap()}obj`;
      const o = { header, prefix: pick(prefixes), where: pick(['junk', 'stream', 'string', 'hex', 'eof'] as const), decoy: r() < 0.5, xref: pick(['none', 'wrong'] as const) };
      try {
        const result = await inspect(hiddenFile(o), { limits: { timeoutMs: 2_000 } });
        expect(result.active.javascript + result.active.unresolved, `${run}: ${JSON.stringify(o)}`).toBeGreaterThan(0);
      } catch (error) {
        if (!(error instanceof PdfToolsError) || error.code === 'INTERNAL') throw error;
      }
    }
    expect(run).toBeGreaterThan(200);
  });
});

describe('glued headers (N+Gobj) with prefixes and single-byte mutations, against pdf.js, seeded', () => {
  it(`where pdf.js reaches the hidden page, it is flagged (seed ${SEED})`, async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const r = rng(SEED + 6);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    let reached = 0;
    for (let run = 0; run < 200; run += 1) {
      const header = pick(['7+0obj', '7+0 obj', '+7+0obj', '7.0+0obj', '7 0obj', '7-0obj', '7 0 obj', '7 0 obj']);
      const o = { header, prefix: pick(['(100%) ', '(%) ', '', '[1 2] ']), where: pick(['stream', 'eof', 'junk'] as const), decoy: r() < 0.5, xref: 'none' as const };
      let bytes = hiddenFile(o);
      let mutation = '';
      if (r() < 0.5) {
        bytes = bytes.slice();
        const at = Math.floor(r() * bytes.length);
        const to = Math.floor(r() * 256);
        mutation = ` byte ${at} ${bytes[at]}->${to}`;
        bytes[at] = to;
      }
      let theirs = false;
      const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, stopAtErrors: false });
      try {
        theirs = await reachesScript(await task.promise);
      } catch {
        // pdf.js could not open it
      } finally {
        await task.destroy();
      }
      let ours = 0;
      try {
        const result = await inspect(bytes, { limits: { timeoutMs: 2_000 } });
        ours = result.active.javascript + result.active.unresolved;
      } catch (error) {
        if (!(error instanceof PdfToolsError) || error.code === 'INTERNAL') throw error;
        ours = 1;
      }
      if (theirs) {
        reached += 1;
        expect(ours, `${run}: ${JSON.stringify(o)}${mutation}`).toBeGreaterThan(0);
      }
    }
    expect(reached).toBeGreaterThan(0);
  });
});

describe('hidden names behind headers with digits in comments, seeded (superset)', () => {
  it(`never a clean zero (seed ${SEED})`, async () => {
    const r = rng(SEED + 7);
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
    const ws = ['\x00', '\t', '\n', '\x0b', '\x0c', '\r', ' '];
    const junkChars = ['0', '7', '8', '12', '-3', '+4', '.5', '%', '(', ')', 'obj', 'a', ' '];
    const comment = () => `%${Array.from({ length: Math.floor(r() * 6) }, () => pick(junkChars)).join('')}${pick(['\n', '\r'])}`;
    const gap = () => {
      let s = pick(ws);
      const lines = r() < 0.3 ? 0 : 1 + Math.floor(r() * 6);
      for (let i = 0; i < lines; i += 1) s += comment() + (r() < 0.5 ? pick(ws) : '');
      return s;
    };
    const prefixes = ['', '(%) ', 'x\n', 'endobj\n', '[(%)] ', '\x9c\x01%'];
    const started = performance.now();
    let run = 0;
    for (; run < 600 && performance.now() - started < BUDGET_MS; run += 1) {
      const header = `9${gap()}0${gap()}obj`;
      const o = { header, prefix: pick(prefixes), where: pick(['junk', 'stream', 'string', 'eof'] as const), decoy: pick(['before', 'after'] as const), xref: pick(['none', 'wrong'] as const) };
      try {
        const result = await inspect(hiddenNameFile(o), { limits: { timeoutMs: 2_000 } });
        expect(result.active.launch + result.active.unresolved, `${run}: ${JSON.stringify(o)}`).toBeGreaterThan(0);
      } catch (error) {
        if (!(error instanceof PdfToolsError) || error.code === 'INTERNAL') throw error;
      }
    }
    expect(run).toBeGreaterThan(200);
  });
});
