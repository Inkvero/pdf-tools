// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Hybrid-reference files (ISO 32000-1, 7.5.8.4): a cross-reference table for readers of PDF 1.4, whose trailer names
// a cross-reference stream (/XRefStm) that lists the objects stored in object streams. A reader that knows
// /XRefStm reads those objects from the stream when the table does not list them; one that does not finds them
// missing. A free entry for them in the table wins over the stream (in the library, qpdf and pdf.js alike).
//
// The document: 1 catalog (an open action and one attachment in the name tree), 2 page tree, 3 page, 12 the
// attached file's stream; 9 the document information, 10 a JavaScript action, 11 the file specification, all three
// stored in object stream 20; 21 the cross-reference stream.

import { flate, latin1 } from './build.ts';

export const HYBRID_TITLE = 'HYBRID-TITLE';
export const HYBRID_FILE = { name: 'note.txt', content: 'HYBRID-ATTACHMENT' };

export interface HybridOptions {
  /** How the table lists the objects stored in the object stream: not at all, or as free entries (which readers take over the stream). */
  compressed: 'free' | 'absent';
  /** Also list the stored objects in the table, as in use at the offset of the object stream (a table that contradicts the stream). */
  contradict?: boolean;
}

export function hybridDoc(o: HybridOptions): Uint8Array {
  const parts: Buffer[] = [];
  let size = 0;
  const offsets = new Map<number, number>();
  const push = (b: Uint8Array | string): void => {
    const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : Buffer.from(b);
    parts.push(buf);
    size += buf.length;
  };
  const object = (num: number, body: string): void => {
    offsets.set(num, size);
    push(`${num} 0 obj\n${body}\nendobj\n`);
  };
  const stream = (num: number, dict: string, data: Uint8Array): void => {
    offsets.set(num, size);
    push(`${num} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`);
    push(data);
    push('\nendstream\nendobj\n');
  };

  push('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n');
  object(1, `<< /Type /Catalog /Pages 2 0 R /OpenAction 10 0 R /Names << /EmbeddedFiles << /Names [(${HYBRID_FILE.name}) 11 0 R] >> >> >>`);
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>');
  stream(12, '/Type /EmbeddedFile /Subtype /text#2Fplain', latin1(HYBRID_FILE.content));

  // The object stream: 9, 10 and 11, at the offsets its header gives.
  const members: [number, string][] = [
    [9, `<< /Title (${HYBRID_TITLE}) >>`],
    [10, '<< /S /JavaScript /JS (app.alert\\("HYBRID-SCRIPT"\\)) >>'],
    [11, `<< /Type /Filespec /F (${HYBRID_FILE.name}) /UF (${HYBRID_FILE.name}) /EF << /F 12 0 R >> >>`],
  ];
  let body = '';
  const header: string[] = [];
  for (const [num, text] of members) {
    header.push(`${num} ${body.length}`);
    body += `${text}\n`;
  }
  const head = `${header.join(' ')}\n`;
  stream(20, `/Type /ObjStm /N ${members.length} /First ${head.length} /Filter /FlateDecode`, flate(head + body));

  // The cross-reference stream: entries for 9 to 11 (type 2, in object stream 20) and for itself (type 1).
  const at21 = size;
  const row = (type: number, field2: number, field3: number): Buffer => {
    const b = Buffer.alloc(7);
    b[0] = type;
    b.writeUInt32BE(field2, 1);
    b.writeUInt16BE(field3, 5);
    return b;
  };
  const rows = Buffer.concat([row(2, 20, 0), row(2, 20, 1), row(2, 20, 2), row(1, at21, 0)]);
  stream(21, '/Type /XRef /Size 22 /W [1 4 2] /Index [9 3 21 1] /Filter /FlateDecode', flate(rows));

  // The table: every object of the file but those in the object stream, which are free or not listed.
  const table = size;
  const entry = (offset: number): string => `${String(offset).padStart(10, '0')} 00000 n \n`;
  const free = (next: number, gen = 0): string => `${String(next).padStart(10, '0')} ${String(gen).padStart(5, '0')} f \n`;
  const stored = new Set([9, 10, 11]);
  const lines: string[] = [];
  if (o.compressed === 'free') {
    lines.push('0 22\n');
    for (let n = 0; n < 22; n += 1) {
      if (n === 0) lines.push(free(0, 65535));
      else if (stored.has(n)) lines.push(o.contradict ? entry(offsets.get(20)!) : free(0, 0));
      else lines.push(offsets.has(n) ? entry(offsets.get(n)!) : free(0, 1));
    }
  } else {
    // Subsections around 9 to 11: 0 to 8, then 12 to 21.
    const sub = (from: number, to: number): void => {
      lines.push(`${from} ${to - from + 1}\n`);
      for (let n = from; n <= to; n += 1) lines.push(n === 0 ? free(0, 65535) : offsets.has(n) ? entry(offsets.get(n)!) : free(0, 1));
    };
    sub(0, 8);
    sub(12, 21);
  }
  push(`xref\n${lines.join('')}trailer\n<< /Size 22 /Root 1 0 R /Info 9 0 R /XRefStm ${at21} >>\nstartxref\n${table}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(parts));
}
