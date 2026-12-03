// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Odd syntax that a reader tolerates must not hide an action: the reviewer's files, then a matrix of
// oddities in every position that holds or leads to an action.

import { inspect, PdfToolsError } from '../src/index.ts';
import { buildPdf, doc, rawPdf, type PdfObject } from './support/build.ts';
import { ODDITIES } from './support/oddities.ts';
import { expectActive } from './support/kinds.ts';
import type { ActiveKind } from '../src/index.ts';

/** Never a clean zero: the kind counts, something counts as unresolved, or the file is refused. */
async function notMissed(bytes: Uint8Array, kind: ActiveKind, label: string): Promise<void> {
  try {
    const r = await inspect(bytes);
    expect(r.active[kind] + r.active.unresolved, label).toBeGreaterThanOrEqual(1);
  } catch (error) {
    expect(error, label).toBeInstanceOf(PdfToolsError);
    expect((error as PdfToolsError).code, label).toBe('DAMAGED');
  }
}

describe('the catalog pdf.js parses and pdf-lib does not, with and without a decoy catalog', () => {
  const page = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n';
  const decoy = '9 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const js = '/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>';
  const catalogs: [string, string][] = [
    ['a non-name key', `<< /Type /Catalog 5 6 /Pages 2 0 R ${js} >>`],
    ['a bare-word value', `<< /Type /Catalog /X foo /Pages 2 0 R ${js} >>`],
  ];
  for (const [name, catalog] of catalogs) {
    for (const withDecoy of [false, true]) {
      it(`${name}${withDecoy ? ', and a decoy' : ''}: the open action counts`, async () => {
        const body = `1 0 obj\n${catalog}\nendobj\n${page}${withDecoy ? decoy : ''}`;
        const entries: Record<number, string> = { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj' };
        if (withDecoy) entries[9] = '9 0 obj';
        expectActive(await inspect(rawPdf(body, entries)), { javascript: 1, openAction: 1 });
      });
    }
  }
});

describe('a /Root that names an object no reader can parse', () => {
  it('is never replaced by another catalog: the reference counts as unresolved', async () => {
    const body = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (x) ) >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n9 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    await notMissed(rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 9: '9 0 obj' }), 'javascript', 'stray )');
  });
});

describe('two catalogs in two trailers, each with active content found only by walking', () => {
  it('both count, whichever catalog is in force', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Names << /JavaScript << /Names [(a) 10 0 R] >> >> >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
        { num: 10, body: '<< /S /JavaScript /JS (x) >>' },
        { num: 9, body: '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] /XFA 11 0 R >> >>' },
        { num: 11, dict: '', stream: '<xdp/>' },
      ],
      trailer: '/Root 9 0 R',
    });
    const t = Buffer.from(bytes).toString('latin1');
    const second = `trailer\n<< /Root 1 0 R >>\n`;
    const withBoth = new Uint8Array(Buffer.from(t.replace('startxref', `${second}startxref`), 'latin1'));
    for (const b of [bytes, withBoth]) expectActive(await inspect(b), { javascript: 1, xfa: 1 });
  });
});

// ---- the matrix ----

// Each oddity goes before the entries that make the action, and (for those that take the next entry as their
// value for every reader) after them.
const positions: { name: string; kind: ActiveKind; make: (odd: string) => Uint8Array }[] = [
  { name: 'the catalog (open action)', kind: 'javascript', make: (o) => doc({ catalog: `${o} /OpenAction << /S /JavaScript /JS (x) >>` }) },
  { name: 'a page (additional action)', kind: 'javascript', make: (o) => doc({ page: `${o} /AA << /O << /S /JavaScript /JS (x) >> >>` }) },
  { name: 'a link annotation', kind: 'launch', make: (o) => doc({ page: `/Annots [<< /Type /Annot ${o} /Subtype /Link /Rect [0 0 1 1] /A << /S /Launch /F (a) >> >>]` }) },
  { name: 'the action dictionary', kind: 'launch', make: (o) => doc({ page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A 9 0 R >>]`, objects: [{ num: 9, body: `<< ${o} /S /Launch /F (a) >>` }] }) },
  { name: 'a names tree node', kind: 'javascript', make: (o) => doc({ catalog: '/Names << /JavaScript 10 0 R >>', objects: [{ num: 10, body: `<< ${o} /Names [(a) 9 0 R] >>` }, { num: 9, body: '<< /S /JavaScript /JS (x) >>' }] }) },
  { name: 'the AcroForm', kind: 'xfa', make: (o) => doc({ catalog: '/AcroForm 10 0 R', objects: [{ num: 10, body: `<< ${o} /Fields [] /XFA 11 0 R >>` }, { num: 11, dict: '', stream: '<xdp/>' }] }) },
  { name: 'a file specification', kind: 'embeddedFile', make: (o) => doc({ catalog: '/Names << /EmbeddedFiles << /Names [(a) 10 0 R] >> >>', objects: [{ num: 10, body: `<< /Type /Filespec ${o} /F (a) /EF << /F 11 0 R >> >>` }, { num: 11, dict: '/Type /EmbeddedFile', stream: 'x' } as PdfObject] }) },
  { name: 'an object stream member', kind: 'javascript', make: (o) => doc({ catalog: '/OpenAction 9 0 R', objectStreams: [{ num: 20, members: [{ num: 9, body: `<< ${o} /S /JavaScript /JS (x) >>` }] }] }) },
  { name: 'the trailer', kind: 'javascript', make: (o) => doc({ trailer: `${o}`, catalog: '/OpenAction << /S /JavaScript /JS (x) >>' }) },
];

describe('odd syntax × position: never a clean zero', () => {
  for (const p of positions) {
    it(p.name, async () => {
      for (const odd of ODDITIES) {
        if (!odd.swallowsNext) await notMissed(p.make(odd.text), p.kind, `${p.name}: ${odd.name}`);
        await notMissed(p.make(`/Z 1 ${odd.text} /Z2 2`), p.kind, `${p.name}: ${odd.name}, between other entries`);
      }
    });
  }

  it('oddities that pdf.js tolerates are read, not counted as unresolved', async () => {
    for (const odd of ODDITIES.filter((o) => o.pdfjsFails === undefined && !o.swallowsNext)) {
      const r = await inspect(doc({ catalog: `${odd.text} /OpenAction << /S /JavaScript /JS (x) >>` }));
      expect(r.active.javascript, odd.name).toBe(1);
      expect(r.active.unresolved, odd.name).toBe(0);
    }
  });
});

describe('a cut-off object', () => {
  it('counts as unresolved even when nothing refers to it', async () => {
    const t = Buffer.from(doc({ objects: [{ num: 9, body: '<< /S /Launch /F (a) >>' }] })).toString('latin1');
    const cut = t.slice(0, t.indexOf('/F (a)'));
    expect((await inspect(new Uint8Array(Buffer.from(cut, 'latin1')))).active.unresolved).toBeGreaterThanOrEqual(1);
  });

  it('a header followed by nothing at all is not counted', async () => {
    const t = Buffer.from(doc()).toString('latin1') + '9 0 obj\n';
    const r = await inspect(new Uint8Array(Buffer.from(t, 'latin1')));
    expect(r.active.unresolved).toBe(0);
  });
});

describe('streams that are not the top-level value of an object', () => {
  const page = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
  const entries = (extra: Record<number, string> = {}) => ({ 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj', 9: '9 0 obj', ...extra });

  it('a nested stream with /Length by reference hides nothing (the review file)', async () => {
    const body =
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /X << /Length 9 0 R >> stream\nendstream >> endobj\nendstream /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>\nendobj\n' +
      page + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n9 0 obj 20 endobj\n';
    await notMissed(rawPdf(body, entries()), 'javascript', 'nested stream in the catalog');
    const r = await inspect(rawPdf(body, entries()));
    expect(r.active.javascript).toBeGreaterThanOrEqual(1);
    expect(r.active.unresolved).toBeGreaterThanOrEqual(1);
  });

  it('a nested stream in an annotation array hides nothing', async () => {
    const body =
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' + page +
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Annots [ << /Length 9 0 R >> stream\nendstream ] >> endobj\nendstream << /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /Launch /F (calc.exe) >> >> ] >>\nendobj\n9 0 obj 22 endobj\n';
    const r = await inspect(rawPdf(body, entries()));
    expect(r.active.launch).toBeGreaterThanOrEqual(1);
    expect(r.active.unresolved).toBeGreaterThanOrEqual(1);
  });

  it('a nested stream always counts as unresolved, even with a right direct length', async () => {
    const r = await inspect(doc({ catalog: '/X << /Length 3 >> stream\nabc\nendstream' }));
    expect(r.active.unresolved).toBeGreaterThanOrEqual(1);
  });

  for (const [word, after] of [['endsteam', '\x0c'], ['endstrea', '\x00'], ['endsteam', '\x00'], ['endstrea', '\x0c']] as const) {
    it(`a misspelled ${word} followed by ${after === '\x00' ? 'NUL' : 'FF'} is not an end of stream (as pdf.js)`, async () => {
      const body =
        `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /X << /Length 0 >> stream\n${word}${after} >> endobj\nendstream /OpenAction << /S /JavaScript /JS (x) >> >>\nendobj\n` +
        page + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n';
      await notMissed(rawPdf(body, { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj' }), 'javascript', `${word} + byte`);
    });
  }

  it('a top-level stream whose /Length object has two definitions is read at both lengths', async () => {
    const data = 'AAAA endstream BBBB';
    const body =
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' + page + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n' +
      `4 0 obj\n<< /Length 9 0 R >>\nstream\n${data}\nendstream\nendobj\n9 0 obj ${data.length} endobj\n`;
    const r = await inspect(rawPdf(body, entries({ 4: '4 0 obj' })));
    expect(r.pages).toBe(1);
  });
});
