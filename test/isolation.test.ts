// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The setup docs/server.md recommends for hard isolation: inspect in a child process with its own heap
// limit, so that a file that costs too much memory ends that process and never the server. Runs the
// TypeScript source in the child, so it needs a Node with type stripping.

import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { doc, latin1 } from './support/build.ts';

const strips = Boolean((process.features as { typescript?: unknown }).typescript);
const root = join(import.meta.dirname, '..');

/** The child of docs/server.md, importing the source instead of the package. */
const childSource = (entry: string) => `
import { inspect, PdfToolsError } from ${JSON.stringify(entry)};
process.once('message', async ({ bytes, options }) => {
  try {
    const report = await inspect(bytes, options);
    process.send({ ok: true, report });
  } catch (error) {
    process.send({ ok: false, code: error instanceof PdfToolsError ? error.code : 'INTERNAL' });
  }
  process.disconnect();
});
`;

/** The caller of docs/server.md. */
function inspectInChild(file: string, bytes: Uint8Array, heapMb: number): Promise<{ ok: boolean; code?: string; report?: { pages: number } } | { crashed: string }> {
  return new Promise((resolve) => {
    const child = fork(file, [], { execArgv: [`--max-old-space-size=${heapMb}`], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let answered = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.once('message', (m) => {
      answered = true;
      clearTimeout(timer);
      resolve(m as { ok: boolean });
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (!answered) resolve({ crashed: signal ?? `exit ${code}` });
    });
    child.send({ bytes, options: {} });
  });
}

describe.skipIf(!strips)('inspect in a child process', () => {
  let dir: string;
  let file: string;
  beforeAll(() => {
    const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
    mkdirSync(cache, { recursive: true });
    dir = mkdtempSync(join(cache, 'child-'));
    file = join(dir, 'inspect-child.mjs');
    writeFileSync(file, childSource(join(root, 'src', 'index.ts')));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('returns the report', async () => {
    expect(await inspectInChild(file, doc(), 256)).toMatchObject({ ok: true, report: { pages: 1 } });
  });

  it('a file that needs more memory than the child may use ends the child, and this process goes on', async () => {
    const objects = Array.from({ length: 15_000 }, (_, i) => `${10 + i} 0 obj\n[${'<</A 1>> '.repeat(100)}]\nendobj\n`).join('');
    const bytes = latin1(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n${objects}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const r = await inspectInChild(file, bytes, 16);
    expect(r).toHaveProperty('crashed');
    expect(await inspectInChild(file, doc(), 256)).toMatchObject({ ok: true });
  });
});
