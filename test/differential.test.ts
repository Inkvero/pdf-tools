// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The same files read by other readers: qpdf (page count, and every object as JSON, counted here by the
// same rules), Poppler's pdfinfo (page count) and pdf.js (page count, attachments, JavaScript actions).
// Skipped when a tool is missing; required in CI.

import { PDFDocument } from 'pdf-lib';
import { inspect, type ActiveCounts, type Inspection } from '../src/index.ts';
import { appendUpdate, doc, rawPdf } from './support/build.ts';
import { CASES, KINDS, caseParts, escaped, zero } from './support/kinds.ts';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reachesScript } from './support/hidden.ts';
import { hasTool, qpdfTransform, runOn, withTempDir } from './support/tools.ts';
import { HEADER_FORMS, INVALID_FORMS, inSequence, inStream } from './support/forms.ts';
import { PdfToolsError } from '../src/index.ts';

// ---- the corpus -------------------------------------------------------------------------------------------

async function corpus(): Promise<{ name: string; bytes: Uint8Array }[]> {
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const c of CASES) {
    files.push({ name: `${c.kind} plain`, bytes: doc(caseParts(c)) });
    files.push({ name: `${c.kind} in an object stream`, bytes: doc(caseParts(c, undefined, 'objectStream')) });
    files.push({ name: `${c.kind} escaped`, bytes: doc(caseParts(c, escaped)) });
  }
  const js = '<< /S /JavaScript /JS {{x}} >>';
  files.push({ name: 'open action', bytes: doc({ catalog: `/OpenAction ${js}` }) });
  files.push({ name: 'page AA', bytes: doc({ page: `/AA << /O ${js} >>` }) });
  files.push({ name: 'names tree', bytes: doc({ catalog: '/Names << /JavaScript << /Names [{{a}} 9 0 R] >> >>', objects: [{ num: 9, body: js }] }) });
  files.push({ name: 'catalog in an object stream', bytes: doc({ compressCore: true }) });
  files.push({ name: 'object stream without /Type', bytes: doc({ catalog: '/OpenAction 9 0 R', objectStreams: [{ num: 20, untyped: true, members: [{ num: 9, body: js }] }] }) });
  files.push({ name: 'xref stream with predictor', bytes: doc({ xref: 'stream', predictor: true }) });

  const d = await PDFDocument.create();
  for (let i = 0; i < 4; i += 1) d.addPage([300 + i, 400]);
  d.addJavaScript('a', 'app.alert(1)');
  await d.attach(new Uint8Array([1, 2, 3]), 'a.bin');
  files.push({ name: 'pdf-lib with object streams', bytes: await d.save() });
  files.push({ name: 'pdf-lib without object streams', bytes: await d.save({ useObjectStreams: false }) });

  if (hasTool('qpdf')) {
    const plainBytes = await d.save({ useObjectStreams: false });
    files.push({ name: 'qpdf object streams', bytes: qpdfTransform(plainBytes, ['--object-streams=generate']) });
    files.push({ name: 'qpdf linearised', bytes: qpdfTransform(plainBytes, ['--linearize']) });
    for (const c of CASES) files.push({ name: `${c.kind} rewritten by qpdf`, bytes: qpdfTransform(doc(caseParts(c)), ['--object-streams=generate']) });
  }
  return files;
}

// ---- counting qpdf's JSON by the same rules ----------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function countFromQpdf(json: { qpdf: [unknown, Record<string, Json>] }): ActiveCounts {
  const objects = json.qpdf[1];
  const valueOf = (entry: Json): Json => {
    const e = entry as { value?: Json; stream?: { dict: Json } };
    return e && typeof e === 'object' && 'stream' in e ? (e.stream!.dict as Json) : (e.value as Json);
  };
  const isRef = (v: Json): v is string => typeof v === 'string' && /^\d+ \d+ R$/.test(v);
  const resolve = (v: Json): Json => {
    for (let i = 0; i < 32 && isRef(v); i += 1) {
      const entry = objects[`obj:${v}`];
      if (entry === undefined) return null;
      v = valueOf(entry);
    }
    return v;
  };
  /** A link address by the four rules: a string (qpdf writes `u:` text or `b:` hex), directly or through one reference. */
  const ordinaryAddress = (value: Json | undefined): boolean => {
    let v: Json = value ?? null;
    if (isRef(v)) v = valueOf(objects[`obj:${v}`] ?? null);
    if (typeof v !== 'string' || /^\d+ \d+ R$/.test(v)) return false;
    const b = v.startsWith('b:') ? Buffer.from(v.slice(2), 'hex') : v.startsWith('u:') ? Buffer.from(v.slice(2), 'utf8') : null;
    return b !== null && b.length <= 2048 && b.every((c) => c >= 0x21 && c <= 0x7e) && /^(https?:\/\/|mailto:)/i.test(b.toString('latin1'));
  };
  const counts = zero();
  const ACTIVE = ['/JavaScript', '/Launch', '/URI', '/SubmitForm', '/ImportData', '/GoToR', '/GoToE', '/Sound', '/Movie', '/Rendition', '/RichMediaExecute', '/GoTo3DView'];
  /** An action counts when its type is active, it has a script, or its /Next chain holds one that is. */
  const activeAction = (v: Json, depth: number): boolean => {
    const a = resolve(v);
    if (depth > 32 || !a || typeof a !== 'object') return false;
    if (Array.isArray(a)) return a.some((x) => activeAction(x, depth + 1));
    const t = resolve(a['/S'] ?? null);
    return (typeof t === 'string' && ACTIVE.includes(t)) || '/JS' in a || ('/Next' in a && activeAction(a['/Next'], depth + 1));
  };
  const files = new Set<string>();
  let anonymous = 0;
  const visit = (v: Json, self: string): void => {
    if (Array.isArray(v)) return v.forEach((x) => visit(x, self));
    if (!v || typeof v !== 'object') return;
    const d = v as Record<string, Json>;
    const s = resolve(d['/S'] ?? null);
    const sub = resolve(d['/Subtype'] ?? null);
    const type = resolve(d['/Type'] ?? null);
    if (s === '/JavaScript' || '/JS' in d) counts.javascript += 1;
    if (s === '/Launch') counts.launch += 1;
    if (s === '/URI') {
      counts.uri += 1;
      if (!ordinaryAddress(d['/URI'])) counts.uriOther += 1;
    }
    if (s === '/SubmitForm') counts.submitForm += 1;
    if (s === '/ImportData') counts.importData += 1;
    if (s === '/GoToR') counts.goToRemote += 1;
    if (s === '/GoToE') counts.goToEmbedded += 1;
    if (s === '/Sound' || s === '/Movie' || s === '/Rendition' || sub === '/Sound' || sub === '/Movie' || sub === '/Screen') counts.media += 1;
    if (sub === '/RichMedia' || s === '/RichMediaExecute') counts.richMedia += 1;
    if (sub === '/3D' || sub === '/U3D' || sub === '/PRC' || s === '/GoTo3DView' || '/OnInstantiate' in d) counts.threeD += 1;
    if ('/XFA' in d) counts.xfa += 1;
    if ('/OpenAction' in d && activeAction(d['/OpenAction'], 0)) counts.openAction += 1;
    if ('/AA' in d) {
      const aa = resolve(d['/AA']);
      if (aa && typeof aa === 'object' && !Array.isArray(aa) && Object.values(aa).some((x) => activeAction(x, 0))) counts.additionalActions += 1;
    }
    if (type === '/EmbeddedFile') files.add(self);
    if ('/EF' in d) {
      const ef = resolve(d['/EF']);
      if (ef && typeof ef === 'object' && !Array.isArray(ef)) {
        for (const f of Object.values(ef)) files.add(isRef(f) ? f : `anonymous ${(anonymous += 1)}`);
      } else files.add(`anonymous ${(anonymous += 1)}`);
    }
    for (const x of Object.values(d)) visit(x, self);
  };
  for (const [key, entry] of Object.entries(objects)) {
    if (!key.startsWith('obj:') || key === 'obj:trailer') continue;
    visit(valueOf(entry), key.slice(4));
  }
  counts.embeddedFile = files.size;
  return counts;
}

// ---- the tests ----------------------------------------------------------------------------------------------

const results = new Map<string, Inspection>();
let files: { name: string; bytes: Uint8Array }[] = [];

beforeAll(async () => {
  files = await corpus();
  for (const f of files) results.set(f.name, await inspect(f.bytes));
});

describe.skipIf(!hasTool('qpdf'))('against qpdf', () => {
  it('page counts agree with qpdf --show-npages', () => {
    for (const f of files) {
      const n = Number(runOn('qpdf', (p) => ['--show-npages', p], f.bytes).trim());
      expect(results.get(f.name)!.pages, f.name).toBe(n);
    }
  });

  it('active-content counts agree with the objects qpdf --json lists', () => {
    let compared = 0;
    for (const f of files) {
      const json = JSON.parse(runOn('qpdf', (p) => ['--json=2', '--json-key=qpdf', p], f.bytes));
      expect(results.get(f.name)!.active, f.name).toEqual(countFromQpdf(json));
      compared += 1;
    }
    expect(compared).toBeGreaterThan(50);
  });

  it('counts at least what qpdf sees when an update replaces objects', async () => {
    for (const c of CASES) {
      const base = doc(caseParts(c));
      const updated = appendUpdate(base, { objects: [{ num: 9, body: c.kind === 'openAction' ? '<< /Type /Catalog /Pages 2 0 R >>' : '<< >>' }], trailer: c.kind === 'openAction' ? '/Root 9 0 R' : '' });
      const json = JSON.parse(runOn('qpdf', (p) => ['--json=2', '--json-key=qpdf', p], updated));
      const theirs = countFromQpdf(json);
      const ours = await inspect(updated);
      for (const k of KINDS) expect(ours.active[k], `${c.kind}: ${k}`).toBeGreaterThanOrEqual(theirs[k]);
      // qpdf shows only the objects in force; the replaced action is counted here only.
      if (c.kind !== 'embeddedFile') expect(ours.active[c.kind], c.kind).toBeGreaterThan(theirs[c.kind]);
    }
  });
});

describe.skipIf(!hasTool('pdfinfo'))('against pdfinfo', () => {
  it('page counts agree', () => {
    for (const f of files) {
      const out = runOn('pdfinfo', (p) => [p], f.bytes);
      const n = Number(/^Pages:\s+(\d+)/m.exec(out)![1]);
      expect(results.get(f.name)!.pages, f.name).toBe(n);
    }
  });
});

describe('against pdf.js (legacy build, in Node)', () => {
  it('page counts agree, and what pdf.js finds as attachments or scripts is counted', async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    let attachments = 0;
    let scripts = 0;
    for (const f of files) {
      const task = pdfjs.getDocument({ data: f.bytes.slice(), verbosity: 0, stopAtErrors: false });
      try {
        const d = await task.promise;
        const ours = results.get(f.name)!;
        expect(ours.pages, f.name).toBe(d.numPages);
        const found = await d.getAttachments();
        if (found && found.size > 0) {
          attachments += 1;
          expect(ours.active.embeddedFile, f.name).toBeGreaterThan(0);
        }
        if (await d.hasJSActions()) {
          scripts += 1;
          expect(ours.active.javascript, f.name).toBeGreaterThan(0);
        }
      } finally {
        await task.destroy();
      }
    }
    expect(attachments).toBeGreaterThan(0);
    expect(scripts).toBeGreaterThan(0);
  });
});

// ---- object headers written unusually ---------------------------------------------------------------------

describe('object headers written unusually, against qpdf and pdf.js', () => {
  const uri = '<< /S /URI /URI (https://example.invalid/) >>';
  const cases = [
    ...HEADER_FORMS.flatMap((f) => [
      { name: `${f.name}, in sequence`, valid: true, bytes: inSequence(f.header, uri, f.marker) },
      { name: `${f.name}, in stream data`, valid: true, bytes: inStream(f.header, uri, f.marker) },
    ]),
    ...INVALID_FORMS.flatMap((h) => [
      { name: `${h}, in sequence`, valid: false, bytes: inSequence(h, uri) },
      { name: `${h}, in stream data`, valid: false, bytes: inStream(h, uri) },
    ]),
  ];

  it('counts the action wherever qpdf or pdf.js reads it, or refuses the file', async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const seen: string[] = [];
    for (const c of cases) {
      let theirs = false;
      if (hasTool('qpdf')) {
        try {
          theirs ||= runOn('qpdf', (p) => ['--json=2', '--json-key=qpdf', p], c.bytes).includes('"/URI"');
        } catch {
          // qpdf could not read it at all
        }
      }
      const task = pdfjs.getDocument({ data: c.bytes.slice(), verbosity: 0, stopAtErrors: false });
      try {
        const page = await (await task.promise).getPage(1);
        theirs ||= (await page.getAnnotations()).some((a: { url?: string }) => a.url === 'https://example.invalid/');
      } catch {
        // pdf.js could not read it
      } finally {
        await task.destroy();
      }
      let ours: number | 'DAMAGED';
      try {
        ours = (await inspect(c.bytes)).active.uri;
      } catch (error) {
        expect(error, c.name).toBeInstanceOf(PdfToolsError);
        expect((error as PdfToolsError).code, c.name).toBe('DAMAGED');
        ours = 'DAMAGED';
      }
      expect(ours, c.name).not.toBe(0);
      if (c.valid) expect(ours, c.name).toBe(1);
      if (theirs) seen.push(c.name);
    }
    // The other readers do read some of these forms: the test would be empty otherwise.
    expect(seen.length).toBeGreaterThan(5);
  });
});

// ---- odd syntax ---------------------------------------------------------------------------------------------

describe('odd syntax, against pdf.js and qpdf', () => {
  it('where either reader sees the open action script, it is counted (or the file counts as unresolved)', async () => {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const { ODDITIES } = await import('./support/oddities.ts');
    let seenByPdfjs = 0;
    for (const odd of ODDITIES) {
      for (const where of ['before', 'between']) {
        const text = where === 'before' ? odd.text : `/Z 1 ${odd.text} /Z2 2`;
        if (where === 'before' && odd.swallowsNext) continue;
        const bytes = doc({ catalog: `${text} /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>` });
        let theirs = false;
        const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, stopAtErrors: false });
        try {
          const d = await task.promise;
          if (await d.hasJSActions()) {
            theirs = true;
            seenByPdfjs += 1;
          }
        } catch {
          // pdf.js could not open it
        } finally {
          await task.destroy();
        }
        if (hasTool('qpdf')) {
          try {
            theirs ||= runOn('qpdf', (p) => ['--json=2', '--json-key=qpdf', p], bytes).includes('"/JavaScript"');
          } catch {
            // qpdf could not read it
          }
        }
        let ours = 0;
        try {
          const r = await inspect(bytes);
          ours = r.active.javascript + r.active.unresolved;
        } catch (error) {
          expect(error, odd.name).toBeInstanceOf(PdfToolsError);
          ours = 1;
        }
        if (theirs) expect(ours, `${odd.name} (${where})`).toBeGreaterThan(0);
      }
    }
    expect(seenByPdfjs).toBeGreaterThan(10);
  });
});

describe('a page whose header has no space before obj, against pdf.js and pdfinfo', () => {
  it('page counts agree', async () => {
    const body =
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >> endobj\n' +
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n5 0obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj\n';
    const bytes = rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 5: '5 0obj' });
    const ours = (await inspect(bytes)).pages;
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
    expect(ours).toBe((await task.promise).numPages);
    await task.destroy();
    if (hasTool('pdfinfo')) expect(ours).toBe(Number(/^Pages:\s+(\d+)/m.exec(runOn('pdfinfo', (p) => [p], bytes))![1]));
  });
});

describe('headers with comments between their tokens, hidden in stream data, against qpdf', () => {
  it.skipIf(!hasTool('qpdf'))('where qpdf rebuilds to the hidden object and sees its script, it is counted or unresolved', async () => {
    let seen = 0;
    for (const header of ['7 0 %9\nobj', '7 0 %-\nobj', '7 0 %.\nobj', `7 0 ${'%c\n'.repeat(9)}obj`, '7 %a\n0 %b\nobj']) {
      const hidden = `${header} <</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/AA<</O<</S/JavaScript/JS(app.alert\\(1\\))>>>> >> endobj`;
      const body =
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>\nendobj\n' +
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n' +
        `6 0 obj\n<< /Length ${hidden.length + 2} >>\nstream\n\n${hidden}\n\nendstream\nendobj\n`;
      const t = Buffer.from(rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 6: '6 0 obj' })).toString('latin1');
      const bytes = new Uint8Array(Buffer.from(t.replace(/startxref\s+\d+/, 'startxref\n5'), 'latin1'));
      let theirs = false;
      try {
        theirs = runOn('qpdf', (p) => ['--json=2', '--json-key=qpdf', p], bytes).includes('"/JavaScript"');
      } catch {
        // qpdf could not read it
      }
      const r = await inspect(bytes);
      if (theirs) {
        seen += 1;
        expect(r.active.javascript + r.active.unresolved, header).toBeGreaterThan(0);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});

describe('hidden pages behind odd header lines, against Ghostscript, qpdf, Poppler and pdf.js', () => {
  it.skipIf(!hasTool('gs'))('whenever any reader reaches the hidden page, it is flagged', async () => {
    const { hiddenFile } = await import('./support/hidden.ts');
    const latin1Text = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    let reached = 0;
    const unreached: string[] = [];
    const prefixes = ['', '(%) ', '(abc\n%) ', '[(%)] ', '(\\%) '];
    const headers = ['7 %c\n0 obj', '7\n%c\n0\nobj', '+7 %c\n0 obj', '7 0 obj', `7 ${'%c\n'.repeat(12)}0 obj`, '%c 7 0 obj', '%c 7 0 %d obj', '7 0 %d obj'];
    for (const prefix of prefixes) {
      for (const header of headers) {
        for (const where of ['eof', 'stream'] as const) {
          const bytes = hiddenFile({ header, prefix, where, xref: 'none' });
          const readers: string[] = [];
          // Ghostscript: rewrite with pdfwrite, then look at what it wrote.
          try {
            const out = withTempDir((dir) => {
              const a = join(dir, 'in.pdf');
              const b = join(dir, 'out.pdf');
              writeFileSync(a, bytes);
              spawnSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', `-sOutputFile=${b}`, a], { stdio: 'ignore', timeout: 30_000 });
              return new Uint8Array(readFileSync(b));
            });
            const g = await inspect(out);
            if (g.active.javascript > 0) readers.push('gs');
          } catch {
            // Ghostscript wrote nothing readable
          }
          if (hasTool('qpdf')) {
            try {
              // qpdf writes only what it reaches from the catalog.
              const out = qpdfTransform(bytes, ['--qdf', '--object-streams=disable']);
              if (latin1Text(out).includes('/JavaScript')) readers.push('qpdf');
            } catch {
              // qpdf could not read it
            }
          }
          if (hasTool('pdfinfo')) {
            if (runOn('pdfinfo', (p) => ['-js', p], bytes).includes('reached.invalid')) readers.push('poppler');
          }
          const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, stopAtErrors: false });
          try {
            if (await reachesScript(await task.promise)) readers.push('pdf.js');
          } catch {
            // pdf.js could not open it
          } finally {
            await task.destroy();
          }
          const r = await inspect(bytes);
          if (readers.length > 0) {
            reached += 1;
            if (header.endsWith('%d obj')) unreached.push(`${JSON.stringify(prefix + header)} ${where}: ${readers.join(',') || 'none'}`);
            expect(r.active.javascript + r.active.unresolved, `${JSON.stringify(prefix + header)} ${where}: ${readers.join(',')}`).toBeGreaterThan(0);
          }
        }
      }
    }
    expect(reached).toBeGreaterThan(5);
    // An obj after a % on its own line, with no whitespace-only gap to the numbers: no reader takes it.
    expect(unreached).toEqual([]);
  });
});

describe('which object a header defines, with digits in comments, against qpdf, Ghostscript and pdf.js', () => {
  it.skipIf(!hasTool('qpdf') && !hasTool('gs'))('whenever a reader takes the hidden /Launch, it is flagged', async () => {
    const { hiddenNameFile, reachesLaunch } = await import('./support/hidden.ts');
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const latin1Text = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
    const headers = ['9 %c 8\n0 obj', '9 %8\n0 obj', '9\n%c 8\n0 obj', '9\x00%8\n0 obj', '9 %c\n%d 8\n0 obj', '9 0 %7\nobj', '9 %8 1\n0 obj', '9 0 obj'];
    let reached = 0;
    for (const header of headers) {
      for (const where of ['stream', 'eof', 'junk'] as const) {
        for (const decoy of ['before', 'after', 'none'] as const) {
          const bytes = hiddenNameFile({ header, where, decoy });
          const readers: string[] = [];
          if (hasTool('qpdf')) {
            try {
              if (runOn('qpdf', (p) => ['--show-object=9', p], bytes).includes('/Launch')) readers.push('qpdf');
            } catch {
              // qpdf could not read it
            }
          }
          if (hasTool('gs')) {
            try {
              const out = withTempDir((dir) => {
                const a = join(dir, 'in.pdf');
                const b = join(dir, 'out.pdf');
                writeFileSync(a, bytes);
                spawnSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', `-sOutputFile=${b}`, a], { stdio: 'ignore', timeout: 30_000 });
                return new Uint8Array(readFileSync(b));
              });
              if (hasTool('qpdf') ? latin1Text(qpdfTransform(out, ['--qdf', '--object-streams=disable'])).includes('/Launch') : (await inspect(out)).active.launch > 0) readers.push('gs');
            } catch {
              // Ghostscript wrote nothing readable
            }
          }
          const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, stopAtErrors: false });
          try {
            if (await reachesLaunch(await task.promise)) readers.push('pdf.js');
          } catch {
            // pdf.js could not open it
          } finally {
            await task.destroy();
          }
          if (readers.length === 0) continue;
          reached += 1;
          const r = await inspect(bytes);
          expect(r.active.launch + r.active.unresolved, `${JSON.stringify(header)} ${where} decoy ${decoy}: ${readers.join(',')}`).toBeGreaterThan(0);
        }
      }
    }
    expect(reached).toBeGreaterThan(5);
  });
});
