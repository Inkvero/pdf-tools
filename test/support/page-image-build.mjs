// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A small writer of classic PDF files for the page-image tests. It does not use the library's source. Every
// file is described by a plain `model` object (see `presetModel`) so that the fixtures and the mutation
// generator can change any part of it, and the independent oracle can read the same description.
//
// Names are neutral on purpose: `/Im0`, `/Mk0`, the comment `% page`.

import { createCipheriv, createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

const latin1 = (s) => Buffer.from(s, 'latin1');

// ---------------------------------------------------------------------------------------------------------
// Generated assets: a genuine baseline JPEG, a CCITT G4 stream, a minimal ICC profile.

/**
 * A genuine baseline JPEG (SOI, DQT, SOF0, two DHT, SOS, scan, EOI) of any size, 1 or 3 components, every
 * block flat mid-grey (DC difference 0, then end of block: two bits per block and component). Decoders
 * (checked with `sips`) read it. `tail` bytes are written after EOI, as some producers do.
 */
export function makeJpeg(width, height, components, tail = []) {
  const be16 = (n) => [(n >> 8) & 255, n & 255];
  const out = [0xff, 0xd8];
  out.push(0xff, 0xdb, ...be16(67), 0x00, ...new Array(64).fill(1)); // DQT, 8-bit entries all 1
  out.push(0xff, 0xc0, ...be16(8 + 3 * components), 8, ...be16(height), ...be16(width), components);
  for (let c = 1; c <= components; c++) out.push(c, 0x11, 0);
  const oneCode = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; // one code, of length 1, for symbol 0
  out.push(0xff, 0xc4, ...be16(2 + 1 + 16 + 1), 0x00, ...oneCode, 0x00); // DC table 0
  out.push(0xff, 0xc4, ...be16(2 + 1 + 16 + 1), 0x10, ...oneCode, 0x00); // AC table 0 (symbol 0 = end of block)
  out.push(0xff, 0xda, ...be16(6 + 2 * components), components);
  for (let c = 1; c <= components; c++) out.push(c, 0x00);
  out.push(0, 63, 0);
  const mcus = Math.ceil(width / 8) * Math.ceil(height / 8);
  const bits = 2 * components * mcus;
  const whole = Math.floor(bits / 8);
  const rem = bits % 8;
  const head = Buffer.from(out);
  const scan = Buffer.alloc(whole + (rem ? 1 : 0));
  if (rem) scan[whole] = (1 << (8 - rem)) - 1; // padding with 1 bits; the byte holds a 0 bit, so never 0xFF
  return Buffer.concat([head, scan, Buffer.from([0xff, 0xd9, ...tail])]);
}

/**
 * A CCITT Group 4 stream (`/K -1`) for a `columns` x `rows` bitmap: all white, except a black run of 8 pixels
 * at the start of the first row, then the end-of-block marker. Written by hand from the code tables (checked
 * by decoding it with `pdfimages`).
 */
export function makeG4(columns, rows) {
  let bits = '';
  if (columns >= 16 && rows >= 2) {
    bits += '001' + '00110101' + '000101' + '1'; // row 1: horizontal mode, white run 0, black run 8, then V0
    bits += '0001' + '1'; // row 2: pass mode (over the black run), then V0 to the end
    bits += '1'.repeat(rows - 2); // the rest: V0 against an all-white row
  } else {
    bits += '1'.repeat(rows);
  }
  bits += '000000000001000000000001'; // EOFB
  while (bits.length % 8) bits += '0';
  const out = Buffer.alloc(bits.length / 8);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return out;
}

/**
 * A JBIG2 embedded stream for a stencil: a page information segment of `pageWidth` x `pageHeight`, then one
 * immediate generic region of `columns` x `rows` at the page's corner, coded MMR (the Group 4 stream above).
 */
export function makeJbig2(columns, rows, pageWidth = columns, pageHeight = rows) {
  const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  // segment number, type, no referred segments, page 1, length of the data
  const segment = (number, type, data) => Buffer.from([...u32(number), type, 0, 1, ...u32(data.length), ...data]);
  return Buffer.concat([
    segment(0, 48, [...u32(pageWidth), ...u32(pageHeight), ...u32(0), ...u32(0), 0, 0, 0]),
    segment(1, 38, [...u32(columns), ...u32(rows), ...u32(0), ...u32(0), 0, 1, ...makeG4(columns, rows)]),
  ]);
}

/** A 1-bit stencil with no filter: `rows` rows of ceil(columns/8) bytes (0 bits paint). */
export function makeRawStencil(columns, rows) {
  return Buffer.alloc(Math.ceil(columns / 8) * rows, 0xaa);
}

/** A minimal ICC profile (128-byte header, empty tag table). It is never decoded by the library. */
export function makeIcc(n) {
  const b = Buffer.alloc(132);
  b.writeUInt32BE(132, 0);
  b.write('none', 4, 'latin1');
  b.writeUInt32BE(0x02100000, 8);
  b.write('mntr', 12, 'latin1');
  b.write(n === 1 ? 'GRAY' : n === 4 ? 'CMYK' : 'RGB ', 16, 'latin1');
  b.write('XYZ ', 20, 'latin1');
  b.write('acsp', 36, 'latin1');
  b.writeUInt32BE(0, 128); // zero tags
  return b;
}

// ---------------------------------------------------------------------------------------------------------
// Content stream filters (encoders). `decode order` lists are what the file's /Filter says.

function ascii85(data) {
  let out = '';
  for (let i = 0; i < data.length; i += 4) {
    const chunk = data.subarray(i, i + 4);
    const n = chunk.length;
    let v = 0;
    for (let j = 0; j < 4; j++) v = v * 256 + (j < n ? chunk[j] : 0);
    if (n === 4 && v === 0) {
      out += 'z';
      continue;
    }
    let s = '';
    for (let j = 0; j < 5; j++) {
      s = String.fromCharCode(33 + (v % 85)) + s;
      v = Math.floor(v / 85);
    }
    out += s.slice(0, n + 1);
  }
  return latin1(out + '~>');
}
const asciiHex = (data) => latin1(Buffer.from(data).toString('hex') + '>');
function runLength(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 128) {
    const part = data.subarray(i, i + 128);
    out.push(part.length - 1, ...part);
  }
  out.push(128);
  return Buffer.from(out);
}
function lzw(data) {
  const out = [];
  let buf = 0;
  let cnt = 0;
  const put = (code, size) => {
    buf = (buf << size) | code;
    cnt += size;
    while (cnt >= 8) {
      out.push((buf >> (cnt - 8)) & 255);
      cnt -= 8;
    }
    buf &= (1 << cnt) - 1;
  };
  let table = new Map();
  let next = 258;
  let size = 9;
  put(256, size);
  let cur = -1;
  for (const b of data) {
    if (cur < 0) {
      cur = b;
      continue;
    }
    const key = cur * 256 + b;
    const hit = table.get(key);
    if (hit !== undefined) {
      cur = hit;
      continue;
    }
    put(cur, size);
    table.set(key, next++);
    if (next > (1 << size) - 1 && size < 12) size++;
    if (next === 4094) {
      put(256, size);
      table = new Map();
      next = 258;
      size = 9;
    }
    cur = b;
  }
  if (cur >= 0) put(cur, size);
  put(257, size);
  if (cnt) put(0, 8 - cnt);
  return Buffer.from(out);
}

const FILTERS = {
  Flate: ['/FlateDecode', (d) => deflateSync(d)],
  // one whole zlib stream followed by two more bytes; a zlib stream without its last five bytes
  FlateTail: ['/FlateDecode', (d) => Buffer.concat([deflateSync(d), Buffer.from('xy')])],
  FlateCut: ['/FlateDecode', (d) => deflateSync(d).subarray(0, -5)],
  // one whole zlib stream followed by an end of line, by two, by a space
  FlateLF: ['/FlateDecode', (d) => Buffer.concat([deflateSync(d), Buffer.from('\n')])],
  FlateCR: ['/FlateDecode', (d) => Buffer.concat([deflateSync(d), Buffer.from('\r')])],
  FlateCRLF: ['/FlateDecode', (d) => Buffer.concat([deflateSync(d), Buffer.from('\r\n')])],
  FlateLFLF: ['/FlateDecode', (d) => Buffer.concat([deflateSync(d), Buffer.from('\n\n')])],
  FlateSP: ['/FlateDecode', (d) => Buffer.concat([deflateSync(d), Buffer.from(' ')])],
  FlAbbrev: ['/Fl', (d) => deflateSync(d)],
  ASCIIHex: ['/ASCIIHexDecode', asciiHex],
  A85: ['/ASCII85Decode', ascii85],
  LZW: ['/LZWDecode', lzw],
  RunLength: ['/RunLengthDecode', runLength],
};

/** Encode a content part: `part.filter` is null, a filter key of FILTERS, or a list of them in decode order. */
export function encodePart(part) {
  let data = typeof part.text === 'string' ? latin1(part.text) : Buffer.from(part.text);
  const list = part.filter == null ? [] : Array.isArray(part.filter) ? part.filter : [part.filter];
  for (let i = list.length - 1; i >= 0; i--) data = FILTERS[list[i]][1](data);
  const names = list.map((k) => FILTERS[k][0]);
  const filterText = names.length === 0 ? null : names.length === 1 ? names[0] : `[${names.join(' ')}]`;
  return { data, filterText };
}

// ---------------------------------------------------------------------------------------------------------
// The model

export const BOX = [0, 0, 595.2, 841.68];
export const fmt = (n) => String(+Number(n).toFixed(4));
const box = (b) => `[${b.map(fmt).join(' ')}]`;

/** `W 0 0 H x y cm /name Do` (the picture painted over the rectangle). */
export const draw = (w, h, x = 0, y = 0, name = 'Im0') => `${fmt(w)} 0 0 ${fmt(h)} ${fmt(x)} ${fmt(y)} cm\n/${name} Do\n`;
export const wrapQ = (s) => `q\n${s}Q\n`;

export function imageObj(width, height, cs = 'rgb', extra = {}) {
  const colour = { gray: '/DeviceGray', rgb: '/DeviceRGB', icc1: '[/ICCBased @icc]', icc3: '[/ICCBased @icc]' }[cs];
  const comps = cs === 'gray' || cs === 'icc1' ? 1 : 3;
  return {
    dict: {
      Type: '/XObject',
      Subtype: '/Image',
      Width: String(width),
      Height: String(height),
      ColorSpace: colour,
      BitsPerComponent: '8',
      Filter: '/DCTDecode',
      ...extra,
    },
    data: makeJpeg(width, height, comps),
    length: 'direct',
  };
}

/** The ICC object for `cs`, or nothing. */
export const iccObj = (n) => ({ dict: { N: String(n), Alternate: n === 1 ? '/DeviceGray' : '/DeviceRGB' }, data: makeIcc(n), flate: true, length: 'direct' });

export function maskObj(width, height, filter = 'ccitt', extra = {}) {
  const dict = { Type: '/XObject', Subtype: '/Image', Width: String(width), Height: String(height), ImageMask: 'true', BitsPerComponent: '1' };
  let data;
  if (filter === 'ccitt') {
    dict.Filter = '/CCITTFaxDecode';
    dict.DecodeParms = `<< /K -1 /Columns ${width} >>`;
    data = makeG4(width, height);
  } else if (filter === 'jbig2') {
    dict.Filter = '/JBIG2Decode';
    data = makeJbig2(width, height);
  } else {
    data = makeRawStencil(width, height);
  }
  return { dict: { ...dict, ...extra }, data, length: 'direct' };
}

/**
 * The accepted page of two parts: a leading comment, then the picture over the whole page; an undrawn thumbnail.
 * Every other shape starts from a copy of this (`structuredClone`) and changes what it needs.
 */
export function presetModel() {
  const [x0, y0, x1, y1] = BOX;
  return {
    version: '1.3',
    leadingPages: 0, // blank pages before the page under test (so `pageIndex` is this number)
    trailingPages: 0,
    contentsArray: false, // write /Contents as an array even for one part
    pagesDict: {}, // extra keys on the /Pages node (inherited keys go here)
    page: { Type: '/Page', Parent: '@pages', MediaBox: box(BOX), Thumb: '@thumb', Resources: '@resources', Contents: '@contents' },
    resourcesInline: false,
    resources: { ProcSet: '[/PDF /ImageC]', XObject: { Im0: '@image' } },
    parts: [
      { text: '% page\n', filter: null, length: 'direct' },
      { text: wrapQ(draw(x1 - x0, y1 - y0, x0, y0)), filter: 'Flate', length: 'direct' },
    ],
    objs: { image: imageObj(40, 56, 'rgb'), thumb: imageObj(8, 8, 'gray') },
    encrypt: false,
    damage: null, // 'startxref' | 'xref-junk' | 'no-xref' | 'bad-offsets'
    shadow: [], // names of objects defined a second time
  };
}

/** Reads a file as one stream: replace the content parts by `[{text, filter}]`. */
export function setContent(m, text, filter = 'Flate') {
  m.parts = [{ text, filter, length: 'direct' }];
  return m;
}

/** Sets the image to `w` x `h` pixels and colour space `cs` ('gray' | 'rgb' | 'icc1' | 'icc3'), keeping its other keys. */
export function setImage(m, w, h, cs) {
  const keep = {};
  for (const [k, v] of Object.entries(m.objs.image.dict)) if (!['Type', 'Subtype', 'Width', 'Height', 'ColorSpace', 'BitsPerComponent', 'Filter'].includes(k)) keep[k] = v;
  m.objs.image = imageObj(w, h, cs, keep);
  if (cs === 'icc1') m.objs.icc = iccObj(1);
  else if (cs === 'icc3') m.objs.icc = iccObj(3);
  else delete m.objs.icc;
  return m;
}


// ---------------------------------------------------------------------------------------------------------
// The standard security handler (ISO 32000-1 7.6): RC4 40-bit (V1 R2), RC4 128-bit (V2 R3) and AES-128 (V4 R4),
// with a user password, so that a file needs a password to open. Written from the algorithms 3.1 to 3.5;
// `qpdf --password=... --check` decodes the results.

const PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const md5 = (...bufs) => createHash('md5').update(Buffer.concat(bufs.map((b) => Buffer.from(b)))).digest();
const padPw = (pw) => Buffer.concat([Buffer.from(pw, 'latin1'), PAD]).subarray(0, 32);
function rc4(key, data) {
  const S = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
  }
  const out = Buffer.alloc(data.length);
  let a = 0;
  let b = 0;
  for (let k = 0; k < data.length; k++) {
    a = (a + 1) & 255;
    b = (b + S[a]) & 255;
    [S[a], S[b]] = [S[b], S[a]];
    out[k] = data[k] ^ S[(S[a] + S[b]) & 255];
  }
  return out;
}

/** `spec`: { method: 'rc4-40' | 'rc4-128' | 'aes-128', user, owner }. Returns the /Encrypt dictionary text and the stream encryptor. */
export function makeEncryption(spec, id0) {
  const R = spec.method === 'rc4-40' ? 2 : spec.method === 'rc4-128' ? 3 : 4;
  const n = R === 2 ? 5 : 16;
  const P = Buffer.from([0xfc, 0xff, 0xff, 0xff]); // -4
  let d = md5(padPw(spec.owner));
  if (R >= 3) for (let i = 0; i < 50; i++) d = md5(d);
  const okey = d.subarray(0, n);
  let O = rc4(okey, padPw(spec.user));
  if (R >= 3) for (let i = 1; i <= 19; i++) O = rc4(okey.map((x) => x ^ i), O);
  let k = md5(padPw(spec.user), O, P, id0);
  if (R >= 3) for (let i = 0; i < 50; i++) k = md5(k.subarray(0, n));
  const key = k.subarray(0, n);
  let U;
  if (R === 2) U = rc4(key, PAD);
  else {
    let u = rc4(key, md5(PAD, id0));
    for (let i = 1; i <= 19; i++) u = rc4(key.map((x) => x ^ i), u);
    U = Buffer.concat([u, Buffer.alloc(16)]);
  }
  const hex = (b) => `<${Buffer.from(b).toString('hex')}>`;
  const dict =
    R === 2
      ? `<< /Filter /Standard /V 1 /R 2 /O ${hex(O)} /U ${hex(U)} /P -4 >>`
      : R === 3
        ? `<< /Filter /Standard /V 2 /R 3 /Length 128 /O ${hex(O)} /U ${hex(U)} /P -4 >>`
        : `<< /Filter /Standard /V 4 /R 4 /Length 128 /CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF /StdCF /StrF /StdCF /O ${hex(O)} /U ${hex(U)} /P -4 >>`;
  const encryptStream = (num, data) => {
    const ext = Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0]);
    const okeyN = md5(key, ext, R === 4 ? Buffer.from('sAlT') : Buffer.alloc(0)).subarray(0, Math.min(n + 5, 16));
    if (R < 4) return rc4(okeyN, data);
    const iv = md5(okeyN, ext); // fixed per object: the generator stays deterministic
    const c = createCipheriv('aes-128-cbc', okeyN, iv);
    return Buffer.concat([iv, c.update(data), c.final()]);
  };
  return { dict, encryptStream };
}

// ---------------------------------------------------------------------------------------------------------
// Serialisation

function serialiser(m) {
  const num = {};
  let n = 0;
  const alloc = (name) => (num[name] = ++n);
  alloc('catalog');
  alloc('pages');
  for (let i = 0; i < m.leadingPages; i++) alloc('lead' + i);
  alloc('page');
  for (let i = 0; i < m.trailingPages; i++) alloc('trail' + i);
  if (m.midNode) alloc('mid');
  if (!m.resourcesInline) alloc('resources');
  for (const k of Object.keys(m.objs)) alloc(k);
  m.parts.forEach((_, i) => alloc('c' + i));
  const lengthObjs = [];
  const lenOwner = (name, mode) => {
    if (mode === 'indirect') {
      alloc('len_' + name);
      lengthObjs.push(name);
    }
  };
  for (const k of Object.keys(m.objs)) lenOwner(k, m.objs[k].length);
  m.parts.forEach((p, i) => lenOwner('c' + i, p.length));
  if (m.encrypt) alloc('enc');
  if (m.linearizedMark) alloc('lin');
  const ref = (name) => (name in num ? `${num[name]} 0 R` : '9999 0 R');
  const contentsText = () =>
    m.contentsArray || m.parts.length !== 1 ? `[${m.parts.map((_, i) => ref('c' + i)).join(' ')}]` : ref('c0');
  const expand = (s) => s.replace(/@([A-Za-z0-9_]+)/g, (_, name) => (name === 'contents' ? contentsText() : ref(name)));
  const ser = (v) =>
    typeof v === 'string'
      ? expand(v)
      : `<< ${Object.entries(v)
          .filter(([, x]) => x !== undefined)
          .map(([k, x]) => `/${k} ${ser(x)}`)
          .join(' ')} >>`;
  return { num, n, ref, expand, ser };
}

/** The bytes of one stream object. `lenNum` is its /Length object when the length is indirect. */
function streamObject(num, dict, data, lengthMode, lenNum, ser, enc) {
  if (enc) data = enc.encryptStream(num, data);
  let length;
  if (lengthMode === 'indirect') length = `${lenNum} 0 R`;
  else if (typeof lengthMode === 'number') length = String(data.length + lengthMode);
  else if (lengthMode && typeof lengthMode === 'object' && lengthMode.ref) length = ser('@' + lengthMode.ref);
  else length = String(data.length);
  const head = `${num} 0 obj\n<< ${Object.entries(dict)
    .map(([k, v]) => `/${k} ${ser(v)}`)
    .join(' ')} /Length ${length} >>\nstream\n`;
  return Buffer.concat([latin1(head), data, latin1('\nendstream\nendobj\n')]);
}

/** Build the file: `{ bytes, info }`. */
export function buildPdf(model) {
  const m = model;
  const { num, n, ser } = serialiser(m);
  const ID0 = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const enc = m.encrypt && typeof m.encrypt === 'object' ? makeEncryption(m.encrypt, ID0) : null;
  const objects = new Map(); // number -> bytes
  const set = (name, bytes) => objects.set(num[name], bytes);
  const plain = (name, text) => set(name, latin1(`${num[name]} 0 obj\n${text}\nendobj\n`));

  const total = m.leadingPages + 1 + m.trailingPages;
  const kidNames = [...Array.from({ length: m.leadingPages }, (_, i) => 'lead' + i), 'page', ...Array.from({ length: m.trailingPages }, (_, i) => 'trail' + i)];
  plain('catalog', ser({ Type: '/Catalog', Pages: '2 0 R', ...(m.catalogExtra ?? {}) }));
  // `midNode`: a node between the root and the page under test (`midDict` changes its entries); `kidsExtra`: text
  // written after the root's kids (a kid that is no reference, a page listed twice...).
  const rootKids = kidNames.map((k) => `${num[k === 'page' && m.midNode ? 'mid' : k]} 0 R`).join(' ');
  plain('pages', ser({ Type: '/Pages', Kids: `[${rootKids}${m.kidsExtra ? ' ' + m.kidsExtra : ''}]`, Count: String(total), ...m.pagesDict }));
  if (m.midNode) plain('mid', ser({ Type: '/Pages', Parent: '2 0 R', Kids: `[${num.page} 0 R]`, Count: '1', ...(m.midDict ?? {}) }));
  const blank = (name) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents ${num[name]} 0 R >>`;
  // blank pages: their own tiny content stream written as part of the page object's neighbour is not needed;
  // an empty /Contents (no stream) is fine for a page that is never read as the image page.
  for (const name of kidNames) if (name !== 'page') plain(name, blank(name).replace(/ \/Contents \d+ 0 R/, ' /Contents []'));
  const pageDict = { ...m.page };
  if (m.resourcesInline) pageDict.Resources = m.resources;
  plain('page', ser(pageDict));
  if (!m.resourcesInline) plain('resources', ser(m.resources));

  for (const [name, o] of Object.entries(m.objs)) {
    if (o.plain !== undefined) {
      plain(name, ser(o.plain));
      continue;
    }
    let data = Buffer.from(o.data ?? '');
    const dict = { ...o.dict };
    if (o.flate) {
      data = deflateSync(data);
      dict.Filter = '/FlateDecode';
    }
    set(name, streamObject(num[name], dict, data, o.length, num['len_' + name], ser, enc));
    if (o.length === 'indirect') plain('len_' + name, String(enc ? enc.encryptStream(num[name], data).length : data.length));
  }
  const encoded = [];
  m.parts.forEach((p, i) => {
    const { data, filterText } = encodePart(p);
    encoded.push(data.length);
    const dict = { ...(p.dict ?? {}) };
    if (filterText) dict.Filter = filterText;
    set('c' + i, streamObject(num['c' + i], dict, data, p.length, num['len_c' + i], ser, enc));
    if (p.length === 'indirect') plain('len_c' + i, String(enc ? enc.encryptStream(num['c' + i], data).length : data.length));
  });
  if (m.encrypt) plain('enc', enc ? enc.dict : `<< /Filter /Standard /V 1 /R 2 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> /P -4 >>`);

  // a first object that says the file is linearized (the highest number, written first)
  if (m.linearizedMark) plain('lin', '<< /Linearized 1 >>');

  // Objects kept in an object stream (`m.pack`: names of non-stream objects, including indirect /Length
  // objects) and a cross-reference stream (`m.xrefStream`) instead of a table. Not combined with the
  // damage, update, shadow, encryption or linearization switches.
  const packed = [];
  for (const name of m.pack ?? []) {
    const k = num[name];
    const b = objects.get(k);
    if (!b) throw new Error(`pack: no object ${name}`);
    const text = b.toString('latin1');
    const body = /^\d+ 0 obj\n([\s\S]*)\nendobj\n$/.exec(text);
    if (!body || /\nstream\n/.test(body[1])) throw new Error(`pack: ${name} is a stream`);
    packed.push({ k, body: body[1] });
    objects.delete(k);
  }
  const stmNum = packed.length ? n + 1 : 0;
  const xrefNum = m.xrefStream ? n + (packed.length ? 2 : 1) : 0;
  if (stmNum) {
    let head = '';
    let rest = '';
    for (const o of packed) {
      head += `${o.k} ${Buffer.byteLength(rest, 'latin1')} `;
      rest += o.body + '\n';
    }
    const data = deflateSync(latin1(head + rest));
    const dict = { Type: '/ObjStm', N: String(packed.length), First: String(head.length), Filter: '/FlateDecode' };
    objects.set(stmNum, streamObject(stmNum, dict, data, 'direct', 0, ser, null));
  }

  // write in number order (the linearization mark first)
  const chunks = [latin1(`%PDF-${m.version}\n%\xe2\xe3\xcf\xd3\n`)];
  let pos = chunks[0].length;
  const offsets = new Map();
  const order = Array.from({ length: n }, (_, i) => i + 1);
  if (m.linearizedMark) order.unshift(order.pop());
  if (stmNum) order.push(stmNum);
  for (const k of order) {
    const b = objects.get(k);
    if (!b) continue;
    offsets.set(k, pos);
    chunks.push(b);
    pos += b.length;
  }
  // objects defined a second time (not listed in the cross-reference table)
  for (const name of m.shadow) {
    if (!objects.has(num[name])) continue;
    const b = Buffer.from(objects.get(num[name]));
    if (/stream\n/.test(b.subarray(0, 200).toString('latin1'))) b[b.length - 20] ^= 0x01; // a byte of the data
    chunks.push(b);
    pos += b.length;
  }
  if (m.damage === 'no-xref') return { bytes: Buffer.concat(chunks), info: { encoded } };
  const xrefAt = pos;
  if (xrefNum) {
    const size = xrefNum + 1;
    const rows = Buffer.alloc(size * 7);
    const put = (i, type, a, b) => {
      rows[i * 7] = type;
      rows.writeUInt32BE(a, i * 7 + 1);
      rows.writeUInt16BE(b, i * 7 + 5);
    };
    put(0, 0, 0, 65535);
    for (let k = 1; k <= xrefNum; k++) {
      const at = packed.findIndex((o) => o.k === k);
      if (at >= 0) put(k, 2, stmNum, at);
      else if (k === xrefNum) put(k, 1, xrefAt, 0);
      else if (offsets.has(k)) put(k, 1, offsets.get(k), 0);
      else put(k, 0, 0, 0);
    }
    const xdict = { Type: '/XRef', Size: String(size), Root: '1 0 R', W: '[1 4 2]', Filter: '/FlateDecode' };
    if (m.encrypt) Object.assign(xdict, { Encrypt: `${num.enc} 0 R`, ID: '[<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]' });
    chunks.push(streamObject(xrefNum, xdict, deflateSync(rows), 'direct', 0, ser, null));
    chunks.push(latin1(`startxref\n${xrefAt}\n%%EOF\n`));
    return { bytes: Buffer.concat(chunks), info: { encoded } };
  }
  let xref = `xref\n0 ${n + 1}\n0000000000 65535 f \n`;
  for (let k = 1; k <= n; k++) {
    const off = offsets.get(k);
    const shown = m.damage === 'bad-offsets' && off !== undefined ? off + 7 : off;
    xref += shown === undefined ? '0000000000 00000 f \n' : `${String(shown).padStart(10, '0')} 00000 n \n`;
  }
  if (m.damage === 'xref-junk') xref = 'xref\n0 3\nzzzzzzzzzz 00000 n \nqqqq\n';
  const encTrailer = m.encrypt ? ` /Encrypt ${num.enc} 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]` : '';
  const trailer = `trailer\n<< /Size ${n + 1} /Root 1 0 R${encTrailer} >>\nstartxref\n${m.damage === 'startxref' ? xrefAt + 3 : xrefAt}\n%%EOF\n`;
  chunks.push(latin1(xref + trailer));
  if (m.update) {
    // an incremental update: new or replaced objects, a second cross-reference section, /Prev
    pos += chunks[chunks.length - 1].length;
    const upd = [];
    if (m.update === 'image') {
      const b = Buffer.from(objects.get(num.image));
      b[b.indexOf('stream\n') + 7 + 20] = 2; // a quantisation value inside the JPEG: still a valid image, the length unchanged
      upd.push([num.image, b]);
    } else if (m.update === 'contents') {
      const i = m.parts.length - 1;
      const p = { ...m.parts[i], text: m.parts[i].text + '% u\n' };
      const { data, filterText } = encodePart(p);
      upd.push([num['c' + i], streamObject(num['c' + i], filterText ? { Filter: filterText } : {}, data, 'direct', 0, ser, enc)]);
    } else {
      upd.push([n + 1, latin1(`${n + 1} 0 obj\n<< /Note 1 >>\nendobj\n`)]);
    }
    let body = '';
    const parts2 = [];
    let sec = 'xref\n';
    for (const [k, b] of upd) {
      sec += `${k} 1\n${String(pos).padStart(10, '0')} 00000 n \n`;
      parts2.push(b);
      pos += b.length;
    }
    const size = m.update === 'add' ? n + 2 : n + 1;
    for (const b of parts2) chunks.push(b);
    const trailer2 = `${sec}trailer\n<< /Size ${size} /Root 1 0 R /Prev ${xrefAt} >>\nstartxref\n${pos}\n%%EOF\n`;
    chunks.push(latin1(body + trailer2));
  }
  return { bytes: Buffer.concat(chunks), info: { encoded } };
}
