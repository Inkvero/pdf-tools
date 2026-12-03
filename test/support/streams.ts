// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files whose object stream and cross-reference stream are written in ways some readers accept: an object
// stream typed as something else or not at all, structural values given by reference, a cross-reference
// stream without /Type, a stream /Length given by reference.

import { deflateSync } from 'node:zlib';
import { latin1 } from './build.ts';

export interface StreamFileOptions {
  /** The object stream's type entry: `/Type /ObjStm` by default; `''` for none; anything else as given. */
  objStmType?: string;
  /** Further entries of the object stream's dictionary (for example `/W [1 1 1] /Size 0`). */
  objStmExtra?: string;
  /** /N and /First directly (default) or by reference (objects 6 and 8). */
  structural?: 'direct' | 'indirect';
  /** Compress the object stream (default) or not. */
  compress?: boolean;
  /** Give the object stream's /Length by reference (object 9). */
  indirectLength?: boolean;
  /** The length object 9 says, when it is not the real one. */
  lengthValue?: number;
  /** The member's body; default a JavaScript action. */
  member?: string;
  /** Whether the cross-reference stream has /Type /XRef (default true). */
  xrefTyped?: boolean;
  /** Whether the cross-reference stream lists object 5 as compressed in stream 4 (default true). */
  pointsIn?: boolean;
  /** The index in stream 4 that the entry for object 5 gives (default 0). */
  index?: number;
  /** Extra catalog entries; default `/OpenAction 5 0 R`. */
  catalog?: string;
}

/**
 * 1 catalog, 2 pages, 3 page; 4 the object stream holding object 5; 6 and 8 the /N and /First values when
 * they are given by reference; 9 the /Length when it is; 7 the cross-reference stream, which `startxref`
 * points at.
 */
export function streamFile(o: StreamFileOptions = {}): Uint8Array {
  const member = o.member ?? '<</Type/Action/S/JavaScript/JS(app.alert\\(1\\))>>';
  const header = '5 0 ';
  const body = latin1(header + member + '\n');
  const data = o.compress === false ? body : new Uint8Array(deflateSync(body));
  const indirect = o.structural === 'indirect';
  const type = o.objStmType ?? '/Type /ObjStm';
  const parts: Uint8Array[] = [];
  const offsets = new Map<number, number>();
  let size = 0;
  const push = (b: Uint8Array | string): void => {
    const x = typeof b === 'string' ? latin1(b) : b;
    parts.push(x);
    size += x.length;
  };
  const object = (num: number, text: string): void => {
    offsets.set(num, size);
    push(`${num} 0 obj\n${text}\nendobj\n`);
  };
  push('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');
  object(1, `<< /Type /Catalog /Pages 2 0 R ${o.catalog ?? '/OpenAction 5 0 R'} >>`);
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>');
  if (indirect) {
    object(6, '1');
    object(8, String(header.length));
  }
  if (o.indirectLength) object(9, String(o.lengthValue ?? data.length));
  offsets.set(4, size);
  const n = indirect ? '6 0 R' : '1';
  const first = indirect ? '8 0 R' : String(header.length);
  const length = o.indirectLength ? '9 0 R' : String(data.length);
  push(`4 0 obj\n<< ${type} ${o.objStmExtra ?? ''} /N ${n} /First ${first}${o.compress === false ? '' : ' /Filter /FlateDecode'} /Length ${length} >>\nstream\n`);
  push(data);
  push('\nendstream\nendobj\n');

  // The cross-reference stream, object 7: W [1 4 2], every number from 0 to 9.
  const at = size;
  offsets.set(7, at);
  const rows = new Uint8Array(10 * 7);
  for (let num = 0; num < 10; num += 1) {
    const r = num * 7;
    const put = (type: number, second: number, third: number): void => {
      rows[r] = type;
      rows[r + 1] = (second >>> 24) & 255;
      rows[r + 2] = (second >>> 16) & 255;
      rows[r + 3] = (second >>> 8) & 255;
      rows[r + 4] = second & 255;
      rows[r + 5] = (third >>> 8) & 255;
      rows[r + 6] = third & 255;
    };
    if (num === 5 && o.pointsIn !== false) put(2, 4, o.index ?? 0);
    else if (offsets.has(num)) put(1, offsets.get(num)!, 0);
    else put(0, 0, num === 0 ? 65535 : 0);
  }
  const z = new Uint8Array(deflateSync(rows));
  push(`7 0 obj\n<< ${o.xrefTyped === false ? '' : '/Type /XRef '}/Size 10 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /Length ${z.length} >>\nstream\n`);
  push(z);
  push(`\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * An object stream (6) whose header numbers its member 99, while the cross-reference stream says object 7 is
 * that member (stream 6, index 0); a plain object 7 elsewhere is a decoy. Readers that take the member at
 * the index (pdf.js) read `member` as object 7; `user` is where object 7 is used (a page entry).
 */
export function mismatchFile(member: string, user: string, extra = ''): Uint8Array {
  const header = '99 0 ';
  const body = latin1(header + member + '\n');
  const data = new Uint8Array(deflateSync(body));
  const parts: Uint8Array[] = [];
  const offsets = new Map<number, number>();
  let size = 0;
  const push = (b: Uint8Array | string): void => {
    const x = typeof b === 'string' ? latin1(b) : b;
    parts.push(x);
    size += x.length;
  };
  const object = (num: number, text: string): void => {
    offsets.set(num, size);
    push(`${num} 0 obj\n${text}\nendobj\n`);
  };
  push('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] ${user} >>`);
  if (extra) object(10, extra);
  // The decoy: a plain object 7 that no cross-reference entry points at.
  push('7 0 obj\n/GoTo\nendobj\n');
  offsets.set(6, size);
  push(`6 0 obj\n<< /Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`);
  push(data);
  push('\nendstream\nendobj\n');
  const at = size;
  offsets.set(8, at);
  const rows = new Uint8Array(11 * 7);
  for (let num = 0; num < 11; num += 1) {
    const r = num * 7;
    const put = (type: number, second: number, third: number): void => {
      rows.set([type, (second >>> 24) & 255, (second >>> 16) & 255, (second >>> 8) & 255, second & 255, (third >>> 8) & 255, third & 255], r);
    };
    if (num === 7) put(2, 6, 0);
    else if (offsets.has(num)) put(1, offsets.get(num)!, 0);
    else put(0, 0, num === 0 ? 65535 : 0);
  }
  const z = new Uint8Array(deflateSync(rows));
  push(`8 0 obj\n<< /Type /XRef /Size 11 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /Length ${z.length} >>\nstream\n`);
  push(z);
  push(`\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
}
