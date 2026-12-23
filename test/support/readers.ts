// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Other readers' view of a file: the text of each page and a page drawn at 72 pixels per inch (one pixel per point of
// the crop box). pdf.js is always there (a development dependency); Poppler and MuPDF are used when installed, and
// Poppler is required in CI.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempDir } from './tools.ts';

export type ReaderTool = 'pdfjs' | 'poppler' | 'mutool';

const present = new Map<string, boolean>();
const installed = (command: string): boolean => {
  let ok = present.get(command);
  if (ok === undefined) {
    const r = spawnSync(command, ['-v'], { stdio: 'ignore' });
    ok = r.error === undefined;
    present.set(command, ok);
  }
  return ok;
};

/** The readers to compare with on this machine. In CI Poppler must be installed. */
export function availableReaders(): ReaderTool[] {
  const tools: ReaderTool[] = ['pdfjs'];
  if (installed('pdftotext') && installed('pdftoppm')) tools.push('poppler');
  else if (process.env.CI) throw new Error('Poppler (pdftotext, pdftoppm) is required in CI but is not installed');
  if (installed('mutool')) tools.push('mutool');
  return tools;
}

/** The text of each page, in the reader's page order. */
/**
 * Whether a reader's exit status is a failure. MuPDF exits with 1 when it met a syntax error in a page's contents that
 * it read past ("encountered syntax errors"); with `syntaxErrors`, that counts as done.
 */
const failed = (r: { status: number | null; stderr: string }, syntaxErrors: boolean): boolean =>
  r.status !== 0 && !(syntaxErrors && r.status === 1 && /encountered syntax errors/.test(r.stderr));

export async function extractText(tool: ReaderTool, pdf: Uint8Array, syntaxErrors = false): Promise<string[]> {
  if (tool === 'pdfjs') {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = getDocument({ data: pdf.slice(), useSystemFonts: false, verbosity: 0 });
    try {
      const doc = await task.promise;
      const pages: string[] = [];
      for (let i = 1; i <= doc.numPages; i += 1) {
        const content = await (await doc.getPage(i)).getTextContent();
        pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
      }
      return pages;
    } finally {
      await task.destroy();
    }
  }
  return withTempDir((dir) => {
    const file = join(dir, 'in.pdf');
    writeFileSync(file, pdf);
    if (tool === 'poppler') {
      const r = spawnSync('pdftotext', ['-cropbox', '-enc', 'UTF-8', file, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`pdftotext failed: ${r.stderr}`);
      const pages = r.stdout.split('\f');
      if (pages.at(-1)?.trim() === '') pages.pop();
      return pages;
    }
    const r = spawnSync('mutool', ['draw', '-q', '-F', 'txt', '-o', join(dir, 'p%d.txt'), file], { encoding: 'utf8' });
    if (failed(r, syntaxErrors)) throw new Error(`mutool failed: ${r.stderr}`);
    const files = readdirSync(dir).filter((f) => /^p\d+\.txt$/.test(f)).sort((a, b) => Number(a.slice(1, -4)) - Number(b.slice(1, -4)));
    return files.map((f) => readFileSync(join(dir, f), 'utf8'));
  });
}

/** Reads a binary PPM (P6) into RGBA. */
function fromPpm(b: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const header: string[] = [];
  let i = 0;
  while (header.length < 4) {
    while (b[i] === 0x20 || b[i] === 0x0a || b[i] === 0x0d || b[i] === 0x09) i += 1;
    if (b[i] === 0x23) {
      while (b[i] !== 0x0a) i += 1;
      continue;
    }
    let word = '';
    while (b[i] !== 0x20 && b[i] !== 0x0a && b[i] !== 0x0d && b[i] !== 0x09) word += String.fromCharCode(b[i++]);
    header.push(word);
  }
  i += 1;
  if (header[0] !== 'P6' || header[3] !== '255') throw new Error(`not an 8-bit PPM: ${header.join(' ')}`);
  const width = Number(header[1]);
  const height = Number(header[2]);
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1) {
    rgba[4 * p] = b[i + 3 * p];
    rgba[4 * p + 1] = b[i + 3 * p + 1];
    rgba[4 * p + 2] = b[i + 3 * p + 2];
    rgba[4 * p + 3] = 255;
  }
  return { width, height, rgba };
}

/** Page `page` (from 0) drawn at 72 pixels per inch, its crop box, as the viewer sees it (rotation applied). */
export async function render(tool: ReaderTool, pdf: Uint8Array, page: number, syntaxErrors = false): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  if (tool === 'pdfjs') throw new Error('drawing with pdf.js needs a canvas, which the test suite does not have');
  return withTempDir((dir) => {
    const file = join(dir, 'in.pdf');
    writeFileSync(file, pdf);
    const n = String(page + 1);
    const out = join(dir, 'page.ppm');
    const r =
      tool === 'poppler'
        ? spawnSync('pdftoppm', ['-r', '72', '-cropbox', '-f', n, '-l', n, '-singlefile', file, join(dir, 'page')], { encoding: 'utf8' })
        : spawnSync('mutool', ['draw', '-q', '-r', '72', '-F', 'ppm', '-o', out, file, n], { encoding: 'utf8' });
    if (failed(r, syntaxErrors)) throw new Error(`${tool} failed: ${r.stderr}`);
    return fromPpm(new Uint8Array(readFileSync(out)));
  });
}

/** Pixels in the rectangle (pixel coordinates from the top left) darker than `level` in every channel. */
export function darkPixels(image: { width: number; height: number; rgba: Uint8Array }, x0: number, y0: number, x1: number, y1: number, level = 128): number {
  let count = 0;
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(image.height, Math.ceil(y1)); y += 1) {
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(image.width, Math.ceil(x1)); x += 1) {
      const p = 4 * (y * image.width + x);
      if (image.rgba[p] < level && image.rgba[p + 1] < level && image.rgba[p + 2] < level) count += 1;
    }
  }
  return count;
}
