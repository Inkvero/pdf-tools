// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The worker thread setup of docs/server.md: it keeps the main thread free while a file is inspected. It does
// not reliably contain memory exhaustion (docs/server.md says why); test/isolation.test.ts covers the child
// process that does. Runs the TypeScript source in the worker, so it needs a Node with type stripping.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { doc } from './support/build.ts';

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
});
