// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// veraPDF, the PDF/A validator, run in Docker from an image pinned by digest (verapdf-image.txt; the CI workflows
// pull the same reference from that file). When no Docker daemon answers, the tests that need it are skipped; in CI
// (the `CI` environment variable is set) that fails them instead.

import { execFile, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGE = readFileSync(new URL('./verapdf-image.txt', import.meta.url), 'utf8').trim();

let answers: boolean | undefined;

/** Whether a Docker daemon answers (its server version is asked for, which needs the daemon). */
export function hasVeraPdf(): boolean {
  if (answers === undefined) {
    const r = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 15_000 });
    answers = r.status === 0 && r.stdout.trim() !== '';
  }
  if (!answers && process.env.CI) throw new Error('veraPDF is required in CI, but no Docker daemon answers');
  return answers;
}

/**
 * Validates a file with veraPDF against a PDF/A profile (`2b` by default) and returns whether it reports PASS, with
 * its output. The file is written to a fresh directory readable by every user (the container runs as its own user),
 * removed afterwards.
 */
export async function veraPdf(pdf: Uint8Array, flavour = '2b'): Promise<{ passed: boolean; output: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pdf-tools-verapdf-'));
  try {
    await chmod(dir, 0o755);
    const file = join(dir, 'document.pdf');
    await writeFile(file, pdf, { mode: 0o644 });
    await chmod(file, 0o644);
    const args = ['run', '--rm', '--platform', 'linux/amd64', '-v', `${dir}:/data:ro`, IMAGE, '--flavour', flavour, '--format', 'text', '/data/document.pdf'];
    const output = await new Promise<string>((resolve, reject) => {
      execFile('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        // veraPDF exits non-zero for a file that does not conform: only a run that printed nothing is an error.
        if (error && stdout.trim() === '') reject(new Error(`veraPDF did not run: ${error.message}\n${stderr}`));
        else resolve(`${stdout}${stderr === '' ? '' : `\n--- stderr\n${stderr}`}`);
      });
    });
    return { passed: output.split('\n').some((line) => line.startsWith('PASS')), output };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
