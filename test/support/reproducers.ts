// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that are expensive for a careless reader, for the budget tests and for measuring.

import { deflateSync } from 'node:zlib';
import { latin1 } from './build.ts';

const head =
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n';
const tail = 'trailer\n<< /Root 1 0 R >>\n%%EOF\n';

/** The files: each small, each expensive for a careless reader. */
export const REPRODUCERS: { name: string; make: () => Uint8Array }[] = [
  {
    // 40 cross-reference streams of 499 000 one-byte entries each, from about 500 bytes of compressed zeros.
    name: 'many cross-reference streams with large /Index',
    make: () => {
      const zeros = new Uint8Array(deflateSync(new Uint8Array(499_000), { level: 9 }));
      const parts: Uint8Array[] = [latin1(head)];
      for (let i = 0; i < 40; i += 1) {
        parts.push(latin1(`${10 + i} 0 obj\n<< /Type /XRef /W [0 0 1] /Index [0 499000] /Size 499000 /Filter /FlateDecode /Length ${zeros.length} >>\nstream\n`), zeros, latin1('\nendstream\nendobj\n'));
      }
      parts.push(latin1(tail));
      return new Uint8Array(Buffer.concat(parts));
    },
  },
  {
    // 20 000 definitions of object 5 and an array of 20 000 actions whose /S refers to it.
    name: 'many definitions of one object, referred to many times',
    make: () => {
      let s = head;
      for (let i = 0; i < 20_000; i += 1) s += `5 0 obj\n/N${i}\nendobj\n`;
      s += `6 0 obj\n[${'<</S 5 0 R>>'.repeat(20_000)}]\nendobj\n`;
      return latin1(s + tail);
    },
  },
  {
    name: 'one array of 4.9 million empty dictionaries',
    make: () => latin1(`${head}4 0 obj\n[${'<<>>'.repeat(4_900_000)}]\nendobj\n${tail}`),
  },
  {
    name: 'stream data full of headers that open unterminated strings',
    make: () => {
      const data = ' 1 0 obj ('.repeat(1_900_000);
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'stream data full of headers that open strings closed only at the end',
    make: () => {
      const n = 900_000;
      const data = ' 1 0 obj ('.repeat(n) + ')'.repeat(n);
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'stream data full of headers that open hex strings closed only at the end',
    make: () => {
      const data = ' 1 0 obj <'.repeat(1_800_000) + '>';
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    // As many values as maxValues allows, in objects just under maxObjectValues each.
    name: 'twenty objects of 99 000 empty dictionaries',
    make: () => latin1(head + Array.from({ length: 20 }, (_, i) => `${10 + i} 0 obj\n[${'<<>>'.repeat(99_000)}]\nendobj\n`).join('') + tail),
  },
  {
    // Object streams that each decompress to just under maxStreamBytes, together past maxInflateBytes.
    name: 'object streams decompressing to 100 MB of spaces',
    make: () => {
      const data = new Uint8Array(19_900_000).fill(0x20);
      data.set(latin1('9 0 null'), 0);
      const z = new Uint8Array(deflateSync(data, { level: 9 }));
      const parts: Uint8Array[] = [latin1(head)];
      for (let i = 0; i < 6; i += 1) {
        parts.push(latin1(`${20 + i} 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, latin1('\nendstream\nendobj\n'));
      }
      parts.push(latin1(tail));
      return new Uint8Array(Buffer.concat(parts));
    },
  },
  {
    name: '800 000 tiny objects',
    make: () => latin1(head + Array.from({ length: 800_000 }, (_, i) => `${10 + i} 0 obj null endobj\n`).join('') + tail),
  },
];

