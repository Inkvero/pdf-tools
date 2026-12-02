// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The setup docs/server.md recommends: inspect in a worker thread with resourceLimits, so that a file that
// costs much time or memory cannot stall or exhaust the server's main thread. Runs the TypeScript source in
// the worker, so it needs a Node with type stripping.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { doc, latin1 } from './support/build.ts';

const strips = Boolean((process.features as { typescript?: unknown }).typescript);
const root = join(import.meta.dirname, '..');

/** The worker of docs/server.md, importing the source instead of the package. */
const workerSource = (entry: string) => `
import { parentPort, workerData } from 'node:worker_threads';
import { inspect, PdfToolsError } from ${JSON.stringify(entry)};
try {
  const report = await inspect(workerData.bytes, workerData.options);
  parentPort.postMessage({ ok: true, report });
} catch (error) {
  parentPort.postMessage({ ok: false, code: error instanceof PdfToolsError ? error.code : 'INTERNAL' });
}
`;

function inspectInWorker(file: string, bytes: Uint8Array, limits: { maxOldGenerationSizeMb: number }): Promise<{ ok: boolean; code?: string; report?: { pages: number } } | { crashed: string }> {
  return new Promise((resolve) => {
    const worker = new Worker(file, { workerData: { bytes }, resourceLimits: limits });
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve({ crashed: 'timeout' });
    }, 15_000);
    worker.once('message', (m) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(m);
    });
    worker.once('error', (e: Error) => {
      clearTimeout(timer);
      resolve({ crashed: (e as { code?: string }).code ?? e.message });
    });
  });
}

describe.skipIf(!strips)('inspect in a worker thread', () => {
  let dir: string;
  let file: string;
  beforeAll(() => {
    const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
    mkdirSync(cache, { recursive: true });
    dir = mkdtempSync(join(cache, 'worker-'));
    file = join(dir, 'inspect-worker.mjs');
    writeFileSync(file, workerSource(join(root, 'src', 'index.ts')));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('returns the report', async () => {
    const r = await inspectInWorker(file, doc(), { maxOldGenerationSizeMb: 256 });
    expect(r).toMatchObject({ ok: true, report: { pages: 1 } });
  });

  it('ends a worker that runs out of its memory instead of the process', async () => {
    // 15 000 objects of 100 values each, under a heap limit far too small for them.
    const objects = Array.from({ length: 15_000 }, (_, i) => `${10 + i} 0 obj\n[${'<</A 1>> '.repeat(100)}]\nendobj\n`).join('');
    const bytes = latin1(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n${objects}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const r = await inspectInWorker(file, bytes, { maxOldGenerationSizeMb: 16 });
    expect(r).toEqual({ crashed: 'ERR_WORKER_OUT_OF_MEMORY' });
  });
});
