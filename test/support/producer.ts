// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A merged file that keeps the PDF/A claim names this package and its version as the producer in its XMP packet, so
// its bytes change with every release. To compare such a file with bytes pinned at one version, it is rewritten as
// that version would have written it: the producer in the packet, the packet's /Length, the offset of the
// cross-reference table and the /ID (the start of the SHA-256 of the file before that table). The packet is the last
// object of the file, so no other object moves and the table stays as it is.

import { createHash } from 'node:crypto';
import pkg from '../../package.json' with { type: 'json' };

const TRAILER = /trailer\n<<\/Size (\d+)\/Root 1 0 R\/ID\[<([0-9A-F]{32})><\2>\]>>\nstartxref\n(\d+)\n%%EOF\n$/;
const DICT = '<</Type/Metadata/Subtype/XML/Length ';
const END = '\nendstream\nendobj\n';

const producer = (version: string): string => `<pdf:Producer>${pkg.name} ${version}</pdf:Producer>`;

/** `bytes`, a merged file whose XMP packet names this version of the package as the producer, with `version` named instead. */
function rewrite(bytes: Uint8Array, version: string): Buffer {
  const file = Buffer.from(bytes).toString('latin1');
  const trailer = TRAILER.exec(file);
  if (trailer === null) throw new Error('not the trailer of a merged file');
  const xrefAt = Number(trailer[3]);
  const dict = file.lastIndexOf(DICT, xrefAt);
  const head = dict < 0 ? null : /^(\d+)>>\nstream\n/.exec(file.slice(dict + DICT.length, xrefAt));
  if (head === null) throw new Error('no XMP packet');
  const start = dict + DICT.length + head[0].length;
  const end = start + Number(head[1]);
  if (file.slice(end, xrefAt) !== END) throw new Error('the XMP packet is not the last object');
  const parts = file.slice(start, end).split(producer(pkg.version));
  if (parts.length !== 2) throw new Error(`the XMP packet does not name ${pkg.name} ${pkg.version} once as the producer`);
  const packet = parts.join(producer(version));
  const body = `${file.slice(0, dict)}${DICT}${packet.length}>>\nstream\n${packet}${END}`;
  const id = createHash('sha256').update(body, 'latin1').digest('hex').slice(0, 32).toUpperCase();
  return Buffer.from(`${body}${file.slice(xrefAt, trailer.index)}trailer\n<</Size ${trailer[1]}/Root 1 0 R/ID[<${id}><${id}>]>>\nstartxref\n${body.length}\n%%EOF\n`, 'latin1');
}

/** `bytes`, a merged file that keeps the PDF/A claim, as `version` of this package would have written it. */
export function writtenBy(version: string, bytes: Uint8Array): Uint8Array {
  // Named as it is, the file must come back unchanged: its /ID and the offset of its table are what the rewrite gives.
  if (!rewrite(bytes, pkg.version).equals(bytes)) throw new Error('the /ID or the offset of the cross-reference table is not that of the file');
  return rewrite(bytes, version);
}
