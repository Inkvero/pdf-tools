// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What a file reads to, as one short string: a digest of everything the three readers report, and the fields that
// tell files apart (or the error code).

import { createHash } from 'node:crypto';

interface Opened {
  inspect(): { structure: { repaired: boolean; shadowedObjects: number; hiddenObjects: number; revisions: number } };
  readMetadata(): unknown;
  readEmbeddedFiles(): { complete: boolean };
}

/** The result of opening `bytes` with `open`. */
export async function result(open: (bytes: Uint8Array) => Promise<Opened>, bytes: Uint8Array): Promise<string> {
  try {
    const doc = await open(bytes);
    // The results were recorded before `structure.truncated` and `active.uriOther` existed; both are left out of the digest.
    const inspection = doc.inspect();
    const { truncated: _, ...structure } = inspection.structure as { truncated?: boolean };
    const text = JSON.stringify({ i: { ...inspection, structure }, m: doc.readMetadata(), e: doc.readEmbeddedFiles() }, (k, v) => (k === 'uriOther' ? undefined : v));
    const i = doc.inspect().structure;
    return `${createHash('sha1').update(text).digest('hex').slice(0, 12)} rep=${i.repaired} sh=${i.shadowedObjects} hid=${i.hiddenObjects} rev=${i.revisions} cplx=${doc.readEmbeddedFiles().complete}`;
  } catch (error) {
    return `error ${(error as { code?: string }).code}`;
  }
}
