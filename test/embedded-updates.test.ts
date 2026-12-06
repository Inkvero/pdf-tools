// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An embedded file attached by an incremental update that rewrites the catalog: when the report is complete,
// and that the rule changes nothing but `complete`. Every file is made in code (see support/updates.ts).

import { open, type EmbeddedFiles, type Inspection, type Metadata } from '../src/index.ts';
import { appendUpdate } from './support/build.ts';
import { ACCEPTED, furtherUpdate, hybridUpdated, NAME, namesTable, orphanStream, REFUSED, strayTrailer, type UpdateCase } from './support/updates.ts';

interface Report {
  files: EmbeddedFiles;
  metadata: Metadata;
  inspection: Inspection;
}

async function report(bytes: Uint8Array): Promise<Report> {
  const pdf = await open(bytes);
  return { files: pdf.readEmbeddedFiles(), metadata: pdf.readMetadata(), inspection: pdf.inspect() };
}

/** The file is described as the same document written in one revision describes it; only `complete` may differ. */
async function check(c: UpdateCase): Promise<void> {
  const r = await report(c.bytes());
  const one = await report(c.single());
  expect(one.files.complete).toBe(true);
  expect(one.files.files.map((f) => f.name)).toEqual([NAME]);
  expect(r.files).toEqual({ files: one.files.files, complete: c.complete });
  expect(r.metadata).toEqual(one.metadata);
  expect(r.inspection).toEqual({ ...one.inspection, structure: { ...one.inspection.structure, ...c.structure } });
}

describe('an update that rewrites the catalog to attach a file', () => {
  for (const c of ACCEPTED) it(`complete: ${c.name}`, () => check(c));
});

describe('an update that rewrites the catalog otherwise: not complete', () => {
  for (const c of REFUSED) it(`${c.complete ? 'complete' : 'not complete'}: ${c.name}`, () => check(c));
});

describe('cross-reference streams and /XRefStm in a file whose catalog an update rewrote', () => {
  const cases: [string, boolean, () => Uint8Array][] = [
    ['one more update written as a table', true, furtherUpdate],
    ['a table with /XRefStm in the newest revision', false, hybridUpdated],
    ['a table with /XRefStm in a middle revision', false, () => appendUpdate(hybridUpdated(), { objects: [{ num: 41, body: 'null' }] })],
    ['/XRefStm that names a table', false, namesTable],
    ['/XRefStm in a trailer dictionary that belongs to no section', false, strayTrailer],
    ['a cross-reference stream that no section names', false, orphanStream],
  ];
  for (const [name, complete, bytes] of cases) {
    it(`${complete ? 'complete' : 'not complete'}: ${name}`, async () => {
      const r = await report(bytes());
      expect(r.files.files.map((f) => f.name)).toEqual([NAME]);
      expect(r.files.complete).toBe(complete);
    });
  }
});
