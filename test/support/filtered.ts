// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files whose object stream, cross-reference stream, XMP metadata stream or embedded file is written through a
// chain of the general-purpose filters (ASCIIHex, ASCII85, RunLength, LZW, and Flate with a predictor): the
// four places where the reader decodes. Every file is made here from its own encoders (see encoders.ts).

import { encodeChain, filterEntries, letters, type Stage } from './encoders.ts';

export type Caller = 'objstm' | 'xrefstm' | 'xmp' | 'embedded';

export const XMP_HEAD =
  '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""/></rdf:RDF></x:xmpmeta><!-- ';
export const XMP_TAIL = ' --><?xpacket end="w"?>';

const bytesOf = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'latin1'));
const concat = (parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));

interface Obj {
  num: number;
  /** Dictionary entries of a stream (with `data`), or the whole body of any other object. */
  head: string;
  data?: Uint8Array;
}

/** A file of the objects, a classic cross-reference table and a trailer naming object 1. */
function classic(objects: Obj[]): Uint8Array {
  const parts: Uint8Array[] = [bytesOf('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let at = parts[0].length;
  const offsets = new Map<number, number>();
  for (const o of objects) {
    offsets.set(o.num, at);
    const part = o.data ? concat([bytesOf(`${o.num} 0 obj\n<< ${o.head} /Length ${o.data.length} >>\nstream\n`), o.data, bytesOf('\nendstream\nendobj\n')]) : bytesOf(`${o.num} 0 obj\n${o.head}\nendobj\n`);
    parts.push(part);
    at += part.length;
  }
  const size = Math.max(...objects.map((o) => o.num)) + 1;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n += 1) table += offsets.has(n) ? `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
  parts.push(bytesOf(`${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return concat(parts);
}

const pages = (extra = ''): Obj[] => [
  { num: 1, head: `<< /Type /Catalog /Pages 2 0 R ${extra} >>` },
  { num: 2, head: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
  { num: 3, head: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>' },
];

/** The columns of the predictor a chain uses, if any. */
export const columnsOf = (chain: Stage[]): number | undefined => chain.find((s) => s.predictor !== undefined)?.columns;

/** `filler` cut short so that `fixed` bytes and the filler make whole rows of `columns` (when there are any). */
function fit(columns: number | undefined, fixed: number, filler: Uint8Array): Uint8Array {
  return columns === undefined ? filler : filler.subarray(0, filler.length - ((fixed + filler.length) % columns));
}

/** The row of a cross-reference stream: type, offset (4 bytes), generation (2 bytes). */
const xrefRow = (type: number, a: number, b: number): Uint8Array => {
  const r = new Uint8Array(7);
  r[0] = type;
  new DataView(r.buffer).setUint32(1, a);
  new DataView(r.buffer).setUint16(5, b);
  return r;
};

export interface Made {
  bytes: Uint8Array;
  /** The decoded stream: what the chain's decoders must give back. */
  payload: Uint8Array;
}

/**
 * A file of the caller `caller` whose stream is `chain` applied to a payload of `filler` bytes. An empty chain
 * writes the stream unfiltered. `filler` is the bytes between the parts the reader needs, so that the stream is
 * as long as the test wants. Break the data with `damage` to make a file whose result differs; `extra` is
 * further entries of the stream's dictionary.
 */
export function filtered(caller: Caller, chain: Stage[], filler: Uint8Array, damage?: (encoded: Uint8Array) => Uint8Array, columns = columnsOf(chain), extra = ''): Made {
  const entries = filterEntries(chain);
  const encode = (payload: Uint8Array): Uint8Array => {
    const encoded = encodeChain(chain, payload);
    return damage ? damage(encoded) : encoded;
  };
  if (caller === 'embedded') {
    const payload = fit(columns, 0, filler);
    const objects = pages('/Names << /EmbeddedFiles << /Names [(a.bin) 4 0 R] >> >>');
    objects.push({ num: 4, head: '<< /Type /Filespec /F (a.bin) /UF (a.bin) /EF << /F 5 0 R >> /AFRelationship /Data >>' });
    objects.push({ num: 5, head: `/Type /EmbeddedFile ${entries} ${extra}`, data: encode(payload) });
    return { bytes: classic(objects), payload };
  }
  if (caller === 'xmp') {
    const head = bytesOf(XMP_HEAD);
    const tail = bytesOf(XMP_TAIL);
    const payload = concat([head, fit(columns, head.length + tail.length, filler), tail]);
    const objects = pages('/Metadata 4 0 R');
    objects.push({ num: 4, head: `/Type /Metadata /Subtype /XML ${entries} ${extra}`, data: encode(payload) });
    return { bytes: classic(objects), payload };
  }
  // The files with a cross-reference stream, written by hand: the stream is object 5 (objstm) or object 4 (xrefstm).
  const parts: Uint8Array[] = [bytesOf('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let at = parts[0].length;
  const offsets = new Map<number, number>();
  const add = (num: number, head: string, data?: Uint8Array): void => {
    offsets.set(num, at);
    const part = data ? concat([bytesOf(`${num} 0 obj\n<< ${head} /Length ${data.length} >>\nstream\n`), data, bytesOf('\nendstream\nendobj\n')]) : bytesOf(`${num} 0 obj\n${head}\nendobj\n`);
    parts.push(part);
    at += part.length;
  };
  let payload: Uint8Array;
  if (caller === 'objstm') {
    // Objects 2 and 3 live in object stream 4; the catalog and the cross-reference stream 5 are plain.
    add(1, '<< /Type /Catalog /Pages 2 0 R >>');
    const o2 = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
    const o3 = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>';
    const header = `2 0 3 ${o2.length + 1} `;
    const start = bytesOf(`${header}${o2}\n${o3}\n`);
    payload = concat([start, fit(columns, start.length, filler)]);
    add(4, `/Type /ObjStm /N 2 /First ${header.length} ${entries} ${extra}`, encode(payload));
    const here = at;
    const table = concat([xrefRow(0, 0, 65535), xrefRow(1, offsets.get(1)!, 0), xrefRow(2, 4, 0), xrefRow(2, 4, 1), xrefRow(1, offsets.get(4)!, 0), xrefRow(1, here, 0)]);
    add(5, '/Type /XRef /Size 6 /W [1 4 2] /Root 1 0 R', table);
    parts.push(bytesOf(`startxref\n${here}\n%%EOF\n`));
  } else {
    // The cross-reference stream carries the chain, and more rows than /Size declares (the reader keeps the first ones).
    for (const o of pages()) add(o.num, o.head);
    const here = at;
    const real = concat([xrefRow(0, 0, 65535), xrefRow(1, offsets.get(1)!, 0), xrefRow(1, offsets.get(2)!, 0), xrefRow(1, offsets.get(3)!, 0), xrefRow(1, here, 0)]);
    payload = concat([real, fit(columns, real.length, filler)]);
    add(4, `/Type /XRef /Size 5 /W [1 4 2] /Root 1 0 R ${entries} ${extra}`, encode(payload));
    parts.push(bytesOf(`startxref\n${here}\n%%EOF\n`));
  }
  return { bytes: concat(parts), payload };
}

/** A case: a caller, a chain and the filler that makes the stream long. */
export interface Case {
  id: string;
  caller: Caller;
  chain: Stage[];
  /** Bytes between the parts the reader needs: random letters, or one repeated byte for the cases whose output is far longer than their input. */
  filler: () => Uint8Array;
  /** Damages the encoded data so that the decoder gives another result (an error, or other bytes). */
  damage: (encoded: Uint8Array) => Uint8Array;
}

const repeated = (length: number): Uint8Array => new Uint8Array(length).fill(0x78);
const setAt = (at: number, value: number) => (encoded: Uint8Array): Uint8Array => {
  const copy = encoded.slice();
  copy[at] = value;
  return copy;
};
const cutTo = (part: number) => (encoded: Uint8Array): Uint8Array => encoded.slice(0, Math.floor(encoded.length * part));

const flate = (predictor: 2 | 15): Stage[] => [{ name: 'FlateDecode', predictor, columns: 101 }];

/** The test cases, one decoder, predictor or chain each, spread over the four callers. */
export const CASES: Case[] = [
  { id: 'ASCIIHex through an object stream', caller: 'objstm', chain: [{ name: 'ASCIIHexDecode' }], filler: () => letters(150_000, 1), damage: setAt(10, 0x47) },
  { id: 'ASCII85 through a cross-reference stream', caller: 'xrefstm', chain: [{ name: 'ASCII85Decode' }], filler: () => letters(150_000, 2), damage: setAt(10, 0x76) },
  { id: 'RunLength (literal runs) through the XMP stream', caller: 'xmp', chain: [{ name: 'RunLengthDecode' }], filler: () => letters(150_000, 3), damage: cutTo(0.5) },
  { id: 'RunLength (repeat runs, far longer output) through an object stream', caller: 'objstm', chain: [{ name: 'RunLengthDecode' }], filler: () => repeated(200_000), damage: setAt(0, 128) },
  { id: 'LZW through an embedded file', caller: 'embedded', chain: [{ name: 'LZWDecode' }], filler: () => letters(150_000, 4), damage: setAt(0, 0xff) },
  { id: 'LZW (one repeated byte, far longer output) through the XMP stream', caller: 'xmp', chain: [{ name: 'LZWDecode' }], filler: () => repeated(200_000), damage: setAt(0, 0xff) },
  { id: 'the TIFF predictor through a cross-reference stream', caller: 'xrefstm', chain: flate(2), filler: () => letters(200_000, 5), damage: setAt(0, 0) },
  { id: 'the PNG predictor through an object stream', caller: 'objstm', chain: flate(15), filler: () => letters(200_000, 6), damage: setAt(0, 0) },
  { id: 'the TIFF predictor over LZW through an embedded file', caller: 'embedded', chain: [{ name: 'LZWDecode', predictor: 2, columns: 101 }], filler: () => letters(200_000, 7), damage: setAt(0, 0xff) },
  { id: 'a chain of ASCIIHex, RunLength and LZW through the XMP stream', caller: 'xmp', chain: [{ name: 'ASCIIHexDecode' }, { name: 'RunLengthDecode' }, { name: 'LZWDecode' }], filler: () => letters(100_000, 8), damage: setAt(10, 0x47) },
];
