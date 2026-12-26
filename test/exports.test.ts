// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as entry from '../src/index.ts';
import { doc } from './support/build.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Every name the public entry exports, values and types, as the published declaration file has it. */
const PUBLIC = [
  'ActiveCounts', 'ActiveKind', 'EInvoiceClaim', 'EmbeddedFile', 'EmbeddedFiles', 'ImageLimits', 'ImageToPdfOptions', 'InfoField', 'Inspection', 'Limits',
  'MergeClaim', 'MergeDrop', 'MergeDropKind', 'MergeDropReason', 'MergeInputReport', 'MergeLimits', 'MergeOptions', 'MergePdfaReason', 'MergeReport', 'MergeResult', 'Merger', 'Metadata',
  'OpenOptions', 'PageImage', 'PageImageDetail', 'PageImageMaskFilter', 'PageImageOptions', 'PageImageRefusal', 'PageSize', 'PdfDoc', 'PdfToolsError', 'PdfToolsErrorCode', 'PdfToolsErrorDetails',
  'StampLimits', 'StampOptions', 'StampPosition', 'StampReport', 'StampResult',
  'XmlCheck', 'createMerger', 'defaultImageLimits', 'defaultLimits', 'defaultMergeLimits', 'defaultStampLimits', 'imageToPdf', 'inspect', 'merge', 'open', 'readPageImage', 'stamp',
];

/** The exported names of a bundled declaration file; an export of an unknown form fails the test. */
function exportedNames(dts: string): string[] {
  const names: string[] = [];
  for (const statement of dts.split(/\n(?=export\b)/).filter((s) => s.startsWith('export'))) {
    const declared = /^export declare (?:const|function|class) (\w+)/.exec(statement);
    const typed = /^export (?:interface|type) (\w+)\b(?! *\{)/.exec(statement);
    const list = /^export (?:type )?\{([^}]*)\};?/.exec(statement);
    if (declared) names.push(declared[1]!);
    else if (typed) names.push(typed[1]!);
    else if (list) names.push(...list[1]!.split(',').map((part) => part.trim().split(/\s+as\s+/).pop()!).filter(Boolean));
    else throw new Error(`an export of an unknown form: ${statement.split('\n')[0]}`);
  }
  return names;
}

const run = (file: string, args: string[], cwd: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)));
  });

describe('the public entry', () => {
  let dir: string;
  let dts: string;

  beforeAll(async () => {
    // A build of its own into a directory under node_modules/.cache, so the test does not depend on `dist`.
    const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
    await mkdir(cache, { recursive: true });
    dir = await mkdtemp(join(cache, 'build-'));
    await run(join(root, 'node_modules/.bin/tsdown'), ['--out-dir', dir, '--log-level', 'error'], root);
    dts = await readFile(join(dir, 'index.d.mts'), 'utf8');
  }, 60_000);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('exports exactly these values at run time', () => {
    expect(Object.keys(entry).sort()).toEqual(['PdfToolsError', 'createMerger', 'defaultImageLimits', 'defaultLimits', 'defaultMergeLimits', 'defaultStampLimits', 'imageToPdf', 'inspect', 'merge', 'open', 'readPageImage', 'stamp']);
  });

  it('exports the default limits of a stamp as a frozen object', () => {
    expect(entry.defaultStampLimits).toEqual({ ...entry.defaultLimits, maxPages: 10_000, maxAddedBytes: 5_000_000, maxReachedStreams: 10_000, maxResourceDepth: 32 });
    expect(Object.isFrozen(entry.defaultStampLimits)).toBe(true);
  });

  it('exports the default limits of a merged file as a frozen object', () => {
    expect(entry.defaultMergeLimits).toEqual({ maxInputs: 2_000, maxMergedPages: 20_000, maxMergedObjects: 2_000_000, maxMergedBytes: 500_000_000 });
    expect(Object.isFrozen(entry.defaultMergeLimits)).toBe(true);
  });

  it('declares exactly these names in the published declarations', () => {
    expect(exportedNames(dts).sort()).toEqual([...PUBLIC].sort());
  });

  it('publishes the error codes', () => {
    expect(dts).toContain('"NOT_PDF"');
    for (const code of ['DAMAGED', 'ENCRYPTED', 'WRONG_PASSWORD', 'UNSUPPORTED_SECURITY', 'LIMIT_EXCEEDED', 'TIMEOUT', 'ABORTED', 'INVALID_ARGUMENT', 'NOT_MERGEABLE', 'MISSING_GLYPH', 'IMAGE_INVALID', 'INTERNAL']) {
      expect(dts).toContain(`"${code}"`);
    }
  });

  it('imports nothing but Node built-ins, and runs from the built file in a separate Node process', async () => {
    const js = await readFile(join(dir, 'index.mjs'), 'utf8');
    const imports = [...js.matchAll(/from ["']([^"']+)["']/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const i of imports) expect(i, i).toMatch(/^node:/);
    await writeFile(join(dir, 'in.pdf'), doc({ objects: [{ num: 9, body: '<< /S /JavaScript /JS (x) >>' }] }));
    const script = `import { inspect } from ${JSON.stringify(join(dir, 'index.mjs'))};
import { readFileSync } from 'node:fs';
const r = await inspect(readFileSync(${JSON.stringify(join(dir, 'in.pdf'))}));
console.log(JSON.stringify({ pages: r.pages, javascript: r.active.javascript }));`;
    await writeFile(join(dir, 'run.mjs'), script);
    const out = await run(process.execPath, [join(dir, 'run.mjs')], root);
    expect(JSON.parse(out)).toEqual({ pages: 1, javascript: 1 });
  });
});
