// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Hand-assembled PDFs for the tests. Every test file is made here, in code: the tests never read a PDF
// from disk that they did not write themselves.
//
// Object bodies are PDF syntax written as text. `{{text}}` inside a body is a string: written as a literal
// string `(text)` in a plain file, and encrypted (as a hex string) in an encrypted one.

import { deflateSync } from 'node:zlib';
import { encryptionFor, rc4EncryptionFor, type Encryption } from './encrypt.ts';

export interface PdfObject {
  num: number;
  gen?: number;
  /** The object, for anything that is not a stream. */
  body?: string;
  /** For a stream: its dictionary entries, without `/Length` (added unless `length` is given). */
  dict?: string;
  stream?: Uint8Array | string;
  /** The `/Length` to write instead of the real one (for tests of wrong lengths), or the text of an indirect one. */
  length?: number | string;
}

/** Objects stored in one object stream. */
export interface ObjectStream {
  num: number;
  /** The members; `unlisted` ones get no cross-reference entry (free, or shadowed by an object of the same number). */
  members: { num: number; body: string; unlisted?: boolean }[];
  /** Written before the header of numbers (for tests of what may stand there). */
  prefix?: string;
  /** The separator after each number of the header (one space by default), and what ends the header (an LF). */
  separator?: string;
  headerEnd?: string;
  /** Write the stream without compression. */
  plain?: boolean;
  /** Leave out `/Type /ObjStm` (readers that follow the cross-reference stream read it all the same). */
  untyped?: boolean;
  /** Further entries of the stream dictionary. */
  extra?: string;
  /** Leave out the end of the Flate data (its checksum): readers inflate it as far as it goes. */
  cut?: boolean;
}

export interface Section {
  objects?: PdfObject[];
  objectStreams?: ObjectStream[];
  /** Trailer entries; `/Root 1 0 R` unless the trailer names its own `/Root`. */
  trailer?: string;
  /** `table` (default), `stream` (a cross-reference stream), or `none` (no cross-reference section at all). */
  xref?: 'table' | 'stream' | 'none';
  /** PNG Up predictor on the cross-reference stream. */
  predictor?: boolean;
  /** Text written verbatim after the objects and before the cross-reference section. */
  junk?: string;
  /** Leave out the end of the cross-reference stream's Flate data (its checksum). */
  cutXref?: boolean;
}

export interface BuildOptions extends Section {
  version?: string;
  /** Bytes written before `%PDF-`. */
  prefix?: string;
  /**
   * Standard security handler: AES-256, revision 6 or the deprecated revision 5; or with `method` `'rc4-128'`
   * revision 3 (RC4 128-bit), whose trailer /ID begins with `id` when given.
   */
  encrypt?: { user: string; owner: string; revision?: 5 | 6; method?: 'rc4-128'; id?: Uint8Array };
}

export const latin1 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'latin1'));
export const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1');
export const flate = (data: Uint8Array | string): Uint8Array =>
  new Uint8Array(deflateSync(typeof data === 'string' ? latin1(data) : data));

const concat = (parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));

/** The largest number, or 0 (without spreading, which fails for very long lists). */
const maxOf = (values: Iterable<number>): number => {
  let m = 0;
  for (const v of values) if (v > m) m = v;
  return m;
};

/** `{{text}}` as a literal string, with `(`, `)` and `\` escaped. */
const plainStrings = (body: string): string =>
  body.replace(/\{\{([\s\S]*?)\}\}/g, (_, s: string) => `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`);

interface Writer {
  parts: Uint8Array[];
  size: number;
  /** The highest object number of the sections before this one. */
  floor: number;
  offsets: Map<number, { type: 1; offset: number; gen: number } | { type: 2; stream: number; index: number }>;
}

const push = (w: Writer, bytes: Uint8Array | string): number => {
  const b = typeof bytes === 'string' ? latin1(bytes) : bytes;
  const at = w.size;
  w.parts.push(b);
  w.size += b.length;
  return at;
};

function writeSection(w: Writer, section: Section, crypt: Encryption | undefined, prev: number | undefined): void {
  const strings = (num: number, gen: number, body: string): string =>
    crypt ? crypt.strings(num, gen, body) : plainStrings(body);
  for (const o of section.objects ?? []) {
    const gen = o.gen ?? 0;
    const at = push(w, `${o.num} ${gen} obj\n`);
    w.offsets.set(o.num, { type: 1, offset: at, gen });
    if (o.stream !== undefined) {
      let data = typeof o.stream === 'string' ? latin1(o.stream) : o.stream;
      if (crypt && !/\/Type\s*\/XRef/.test(o.dict ?? '')) data = crypt.stream(o.num, gen, data);
      const length = o.length ?? data.length;
      push(w, `<< ${strings(o.num, gen, o.dict ?? '')} /Length ${length} >>\nstream\n`);
      push(w, data);
      push(w, '\nendstream\nendobj\n');
    } else {
      push(w, `${strings(o.num, gen, o.body ?? 'null')}\nendobj\n`);
    }
  }
  for (const s of section.objectStreams ?? []) {
    let header = '';
    let body = '';
    s.members.forEach((m, index) => {
      // Objects inside an object stream are not encrypted on their own: the stream is.
      const member = `${plainStrings(m.body)}\n`;
      header += `${m.num}${s.separator ?? ' '}${body.length}${s.separator ?? ' '}`;
      body += member;
      if (!m.unlisted) w.offsets.set(m.num, { type: 2, stream: s.num, index });
    });
    header = `${s.prefix ?? ''}${header}${s.headerEnd ?? '\n'}`;
    const raw = latin1(header + body);
    let data = s.plain ? raw : flate(raw);
    if (s.cut) data = data.subarray(0, data.length - 4);
    if (crypt) data = crypt.stream(s.num, 0, data);
    const at = push(w, `${s.num} 0 obj\n<< ${s.untyped ? '' : '/Type /ObjStm '}/N ${s.members.length} /First ${header.length}${s.plain ? '' : ' /Filter /FlateDecode'}${s.extra ? ` ${s.extra}` : ''} /Length ${data.length} >>\nstream\n`);
    push(w, data);
    push(w, '\nendstream\nendobj\n');
    w.offsets.set(s.num, { type: 1, offset: at, gen: 0 });
  }
  if (section.junk) push(w, section.junk);

  const xref = section.xref ?? 'table';
  if (xref === 'none') return;
  let trailer = section.trailer ?? '';
  if (!/\/Root\b/.test(trailer)) trailer = `/Root 1 0 R ${trailer}`;
  if (crypt && !/\/Encrypt\b/.test(trailer)) trailer += ` /Encrypt ${crypt.ref} /ID [<${crypt.idHex}> <${crypt.idHex}>]`;
  if (prev !== undefined) trailer += ` /Prev ${prev}`;
  const maxNum = maxOf(w.offsets.keys());
  const size = Math.max(maxNum, w.floor) + 1;

  if (xref === 'table') {
    // Only the objects of this section, in runs of consecutive numbers.
    const nums = [...(section.objects ?? []).map((o) => o.num), ...(section.objectStreams ?? []).map((s) => s.num)].sort((a, b) => a - b);
    const at = push(w, 'xref\n');
    if (prev === undefined) push(w, '0 1\n0000000000 65535 f \n');
    let i = 0;
    while (i < nums.length) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
      push(w, `${nums[i]} ${j - i + 1}\n`);
      for (let k = i; k <= j; k += 1) {
        const e = w.offsets.get(nums[k])!;
        if (e.type === 1) push(w, `${String(e.offset).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n \n`);
      }
      i = j + 1;
    }
    push(w, `trailer\n<< /Size ${size} ${trailer} >>\nstartxref\n${at}\n%%EOF\n`);
    return;
  }

  // A cross-reference stream, numbered one past the highest object number. The first section lists every
  // number from 0; an update lists only its own objects (with /Index).
  const num = Math.max(maxNum, w.floor) + 1;
  const at = w.size;
  w.offsets.set(num, { type: 1, offset: at, gen: 0 });
  const listed = prev === undefined ? Array.from({ length: num + 1 }, (_, n) => n) : [...w.offsets.keys()].sort((a, b) => a - b);
  const rowWidth = 7; // W [1 4 2]
  const rows = new Uint8Array(listed.length * rowWidth);
  listed.forEach((n, i) => {
    const e = w.offsets.get(n);
    const r = i * rowWidth;
    if (!e) {
      if (n === 0) {
        rows[r + 5] = 0xff;
        rows[r + 6] = 0xff;
      }
      return;
    }
    rows[r] = e.type;
    const second = e.type === 1 ? e.offset : e.stream;
    const third = e.type === 1 ? e.gen : e.index;
    rows[r + 1] = (second >>> 24) & 0xff;
    rows[r + 2] = (second >>> 16) & 0xff;
    rows[r + 3] = (second >>> 8) & 0xff;
    rows[r + 4] = second & 0xff;
    rows[r + 5] = (third >>> 8) & 0xff;
    rows[r + 6] = third & 0xff;
  });
  let data: Uint8Array = rows;
  let parms = '';
  if (section.predictor) {
    // PNG Up: each row starts with filter type 2 and holds the difference to the row above.
    const out = new Uint8Array(listed.length * (rowWidth + 1));
    for (let n = 0; n < listed.length; n += 1) {
      out[n * (rowWidth + 1)] = 2;
      for (let k = 0; k < rowWidth; k += 1) {
        const above = n === 0 ? 0 : rows[(n - 1) * rowWidth + k];
        out[n * (rowWidth + 1) + 1 + k] = (rows[n * rowWidth + k] - above) & 0xff;
      }
    }
    data = out;
    parms = ` /DecodeParms << /Predictor 12 /Columns ${rowWidth} >>`;
  }
  const index = prev === undefined ? '' : ` /Index [${listed.map((n) => `${n} 1`).join(' ')}]`;
  const whole = flate(data);
  const compressed = section.cutXref ? whole.subarray(0, whole.length - 4) : whole;
  push(w, `${num} 0 obj\n<< /Type /XRef /Size ${num + 1} /W [1 4 2]${index} /Filter /FlateDecode${parms} ${trailer} /Length ${compressed.length} >>\nstream\n`);
  push(w, compressed);
  push(w, `\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
}

/** A whole PDF file. */
export function buildPdf(options: BuildOptions): Uint8Array {
  const w: Writer = { parts: [], size: 0, floor: 0, offsets: new Map() };
  if (options.prefix) push(w, options.prefix);
  push(w, `%PDF-${options.version ?? '1.7'}\n%\xe2\xe3\xcf\xd3\n`);
  let crypt: Encryption | undefined;
  let objects = options.objects ?? [];
  if (options.encrypt) {
    const maxNum = maxOf([...objects.map((o) => o.num), ...(options.objectStreams ?? []).map((s) => s.num), ...(options.objectStreams ?? []).flatMap((s) => s.members.map((m) => m.num))]);
    const { user, owner, revision, method, id } = options.encrypt;
    crypt = method === 'rc4-128' ? rc4EncryptionFor(user, owner, maxNum + 1, id) : encryptionFor(user, owner, maxNum + 1, revision);
    objects = [...objects, { num: maxNum + 1, body: crypt.dictionary }];
  }
  writeSection(w, { ...options, objects }, crypt, undefined);
  return concat(w.parts);
}

/** The offset after the last `startxref` of a file. */
export function lastStartxref(bytes: Uint8Array): number {
  const t = text(bytes);
  const i = t.lastIndexOf('startxref');
  return Number(/startxref\s+(\d+)/.exec(t.slice(i))![1]);
}

/** `base` with an incremental update appended (a cross-reference table or stream with `/Prev`). */
export function appendUpdate(base: Uint8Array, section: Section): Uint8Array {
  let floor = 0;
  for (const m of text(base).matchAll(/(\d+) \d+ obj/g)) floor = Math.max(floor, Number(m[1]));
  const w: Writer = { parts: [base], size: base.length, floor, offsets: new Map() };
  if (!base.length || base[base.length - 1] !== 0x0a) push(w, '\n');
  writeSection(w, section, undefined, lastStartxref(base));
  return concat(w.parts);
}

// ---- a small document to put things into ------------------------------------------------------------------

export interface DocParts {
  /** Extra catalog entries. */
  catalog?: string;
  /** Extra entries of the page. */
  page?: string;
  /** Further objects (numbers from 4 on). */
  objects?: PdfObject[];
  objectStreams?: ObjectStream[];
  xref?: Section['xref'];
  predictor?: boolean;
  cutXref?: boolean;
  trailer?: string;
  encrypt?: BuildOptions['encrypt'];
  /** Put the catalog, the page tree and the page into an object stream (number 50). */
  compressCore?: boolean;
  version?: string;
  prefix?: string;
}

/** A one-page A4 document: 1 catalog, 2 page tree, 3 page. */
export function doc(parts: DocParts = {}): Uint8Array {
  const core = [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${parts.catalog ?? ''} >>` },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> ${parts.page ?? ''} >>` },
  ];
  const objectStreams = [...(parts.objectStreams ?? [])];
  let objects: PdfObject[] = [...(parts.objects ?? [])];
  if (parts.compressCore) objectStreams.push({ num: 50, members: core });
  else objects = [...core, ...objects];
  return buildPdf({
    objects,
    objectStreams,
    xref: parts.xref ?? (objectStreams.length ? 'stream' : 'table'),
    predictor: parts.predictor,
    cutXref: parts.cutXref,
    trailer: parts.trailer,
    encrypt: parts.encrypt,
    version: parts.version,
    prefix: parts.prefix,
  });
}

/** `/Name` written with the character at `at` as a lowercase `#xx` escape, as in `/J#61vaScript`. */
export const escapeName = (name: string, at = 1): string =>
  `/${name.slice(0, at)}#${name.charCodeAt(at).toString(16).toLowerCase()}${name.slice(at + 1)}`;

/**
 * A file written by hand: `%PDF-1.7`, then `body`, then a cross-reference table whose entry for each object
 * number is the offset of the first occurrence of its marker in the file (`null` for a free entry), and a
 * trailer. For files whose objects are not where a normal writer puts them.
 */
export function rawPdf(body: string, entries: Record<number, string | null>, trailer = '/Root 1 0 R'): Uint8Array {
  const head = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const all = head + body;
  const nums = Object.keys(entries).map(Number).sort((a, b) => a - b);
  let table = 'xref\n0 1\n0000000000 65535 f \n';
  for (const n of nums) {
    const marker = entries[n];
    const at = marker === null ? -1 : all.indexOf(marker);
    if (marker !== null && at < 0) throw new Error(`marker for ${n} not found`);
    table += `${n} 1\n${String(Math.max(at, 0)).padStart(10, '0')} 00000 ${marker === null ? 'f' : 'n'} \n`;
  }
  const size = (nums.at(-1) ?? 0) + 1;
  return latin1(`${all}${table}trailer\n<< /Size ${size} ${trailer} >>\nstartxref\n${all.length}\n%%EOF\n`);
}
