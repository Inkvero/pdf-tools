// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files with many objects, written directly (the general builder is too slow at this size): a page tree that is a
// chain of /Pages nodes, and pages that each sit in object streams of their own.

import { buildPdf, latin1, type ObjectStream } from './build.ts';

/**
 * A chain of `nodes` /Pages nodes above one page: 1 catalog, 2 to nodes + 1 the chain, nodes + 2 the page. The
 * cross-reference table lists every object and `freeAfter` further free entries after them.
 */
export function chainPdf(nodes: number, freeAfter = 0): Uint8Array {
  const parts: string[] = ['%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'];
  let at = parts[0].length;
  const offsets: number[] = [];
  const add = (num: number, body: string): void => {
    const s = `${num} 0 obj\n${body}\nendobj\n`;
    offsets.push(at);
    at += s.length;
    parts.push(s);
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  for (let i = 0; i < nodes; i += 1) {
    const num = 2 + i;
    add(num, `<</Type/Pages/Kids[${num + 1} 0 R]${i ? `/Parent ${num - 1} 0 R` : ''}/Count 1>>`);
  }
  add(nodes + 2, `<</Type/Page/Parent ${nodes + 1} 0 R/MediaBox[0 0 612 792]>>`);
  const size = offsets.length + 1 + freeAfter;
  const rows: string[] = [`xref\n0 ${size}\n0000000000 65535 f \n`];
  for (const o of offsets) rows.push(`${String(o).padStart(10, '0')} 00000 n \n`);
  for (let i = 0; i < freeAfter; i += 1) rows.push('0000000000 00001 f \n');
  rows.push(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`);
  return latin1(parts.join('') + rows.join(''));
}

/**
 * `streams` object streams (uncompressed), each holding `members` objects of which only the first is listed: a page.
 * The others are small dictionaries under the page's number that no entry gives (each is read all the same, and
 * counts as an object), so that the file has far more objects than cross-reference entries.
 */
export function objectStreamPdf(streams: number, members = 1): Uint8Array {
  const kids: string[] = [];
  const objectStreams: ObjectStream[] = [];
  let num = 3;
  for (let s = 0; s < streams; s += 1) {
    const streamNum = num;
    const list: ObjectStream['members'] = [];
    num += 1;
    kids.push(`${num} 0 R`);
    list.push({ num, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>' });
    for (let m = 1; m < members; m += 1) list.push({ num, body: '<</A 1/B 2>>', unlisted: true });
    objectStreams.push({ num: streamNum, members: list, plain: true });
    num += 1;
  }
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>` },
    ],
    objectStreams,
    xref: 'stream',
  });
}
