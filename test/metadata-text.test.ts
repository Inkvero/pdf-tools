// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Text strings of the document information dictionary and the XMP packet: how each form is decoded (literal
// and hex strings; PDFDocEncoding, UTF-16BE, UTF-8), that readMetadata() gives a copy the caller may change,
// and that a metadata text of 18.9 MB costs memory in proportion to it and never holds the event loop long.

import { deflateSync } from 'node:zlib';
import { open, type Metadata } from '../src/index.ts';
import { invoiceXmp } from './support/attachments.ts';
import { doc } from './support/build.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

const bytes = (...parts: (string | Uint8Array | number[])[]): Uint8Array =>
  new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))));

/**
 * A one-page file whose objects (from number 4 on) are `objects`, each given whole as written; the catalog adds
 * `catalog` and the trailer `trailer`. Written as bytes, so that a long value is never held as a JavaScript string.
 */
function file(objects: Uint8Array[], catalog = '', trailer = ''): Uint8Array {
  const all = [
    bytes(`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`),
    bytes('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    bytes('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>'),
    ...objects,
  ];
  const parts: Uint8Array[] = [bytes('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let size = parts[0].length;
  const offsets: number[] = [];
  all.forEach((o, i) => {
    offsets.push(size);
    for (const p of [bytes(`${i + 1} 0 obj\n`), o, bytes('\nendobj\n')]) {
      parts.push(p);
      size += p.length;
    }
  });
  const table = `xref\n0 ${all.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(bytes(`${table}trailer\n<< /Size ${all.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${size}\n%%EOF\n`));
  return bytes(...parts);
}

/** A file whose /Info /Title is the string token `token` (delimiters included). */
const infoFile = (token: Uint8Array): Uint8Array => file([bytes('<< /Title ', token, ' >>')], '', '/Info 4 0 R');

/** A file whose catalog /Metadata is a stream of `data` (with the further dictionary entries `dict`). */
const xmpFile = (data: Uint8Array, dict = ''): Uint8Array =>
  file([bytes(`<< /Type /Metadata /Subtype /XML ${dict} /Length ${data.length} >>\nstream\n`, data, '\nendstream')], '/Metadata 4 0 R');

/** The /Title the library reads from string token `token`. */
async function title(token: string | Uint8Array | number[]): Promise<string | undefined> {
  return (await open(infoFile(bytes(token)))).readMetadata().info.Title;
}

const hex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** PDFDocEncoding where it differs from Latin-1: byte, then the Unicode code point. */
const PDFDOC_DIFFERENT: [number, number][] = [
  [0x18, 0x02d8], [0x19, 0x02c7], [0x1a, 0x02c6], [0x1b, 0x02d9], [0x1c, 0x02dd], [0x1d, 0x02db], [0x1e, 0x02da], [0x1f, 0x02dc],
  [0x80, 0x2022], [0x81, 0x2020], [0x82, 0x2021], [0x83, 0x2026], [0x84, 0x2014], [0x85, 0x2013], [0x86, 0x0192], [0x87, 0x2044],
  [0x88, 0x2039], [0x89, 0x203a], [0x8a, 0x2212], [0x8b, 0x2030], [0x8c, 0x201e], [0x8d, 0x201c], [0x8e, 0x201d], [0x8f, 0x2018],
  [0x90, 0x2019], [0x91, 0x201a], [0x92, 0x2122], [0x93, 0xfb01], [0x94, 0xfb02], [0x95, 0x0141], [0x96, 0x0152], [0x97, 0x0160],
  [0x98, 0x0178], [0x99, 0x017d], [0x9a, 0x0131], [0x9b, 0x0142], [0x9c, 0x0153], [0x9d, 0x0161], [0x9e, 0x017e], [0xa0, 0x20ac],
];
/** The text of each byte in PDFDocEncoding as this library reads it: the table above, Latin-1 elsewhere (0x7f, 0x9f, 0xad included). */
const PDFDOC_TEXT = Array.from({ length: 256 }, (_, c) => String.fromCharCode(new Map(PDFDOC_DIFFERENT).get(c) ?? c));

describe('PDFDocEncoding', () => {
  it('reads every byte value as its PDFDocEncoding character, in one string', async () => {
    const all = Array.from({ length: 256 }, (_, c) => c);
    expect(await title(`<${hex(all)}>`)).toBe(PDFDOC_TEXT.join(''));
  });

  it('reads every byte value alone', async () => {
    for (let c = 0; c < 256; c += 1) expect(await title(`<${hex([c])}>`)).toBe(PDFDOC_TEXT[c]);
  });

  it('reads text without a byte that differs from Latin-1 as Latin-1', async () => {
    expect(await title('(Plain text \xe9\xfc\xff)')).toBe('Plain text éüÿ');
    expect(await title(`<${hex([0x41, 0x7f, 0xae, 0xff])}>`)).toBe('A\u007f®ÿ');
  });

  it('reads each differing position between Latin-1 text', async () => {
    for (const [c, u] of PDFDOC_DIFFERENT) expect(await title(`<41${hex([c])}e9>`)).toBe(`A${String.fromCharCode(u)}é`);
  });

  it('reads a UTF-16LE byte order mark as two PDFDocEncoding characters, as before', async () => {
    expect(await title('<FFFE41004200>')).toBe('ÿþA\u0000B\u0000');
  });

  it('reads an empty literal or hex string as empty text', async () => {
    expect(await title('()')).toBe('');
    expect(await title('<>')).toBe('');
  });
});

describe('UTF-16BE', () => {
  it('reads code units in big-endian order', async () => {
    expect(await title('<FEFF0041004200E920AC>')).toBe('ABé€');
    // The same bytes in the other order are other characters, whatever the platform's byte order.
    expect(await title('<FEFF41004200>')).toBe('䄀䈀');
  });

  it('reads every code unit, surrogates included, as that code unit', async () => {
    const units = new Uint8Array(2 + 2 * 65536);
    units[0] = 0xfe;
    units[1] = 0xff;
    for (let u = 0; u < 65536; u += 1) {
      units[2 + 2 * u] = u >> 8;
      units[3 + 2 * u] = u & 0xff;
    }
    const text = await title(`<${hex(units)}>`);
    expect(text?.length).toBe(65536);
    let differ = 0;
    for (let u = 0; u < 65536; u += 1) if (text!.charCodeAt(u) !== u) differ += 1;
    expect(differ).toBe(0);
  });

  it('reads a surrogate pair as one character', async () => {
    expect(await title('<FEFFD83DDE00>')).toBe('😀');
  });

  it('keeps unpaired surrogates as they are, never replacing them', async () => {
    expect(await title('<FEFFD800>')).toBe('\ud800');
    expect(await title('<FEFFD8000041>')).toBe('\ud800A');
    expect(await title('<FEFF0041DC00>')).toBe('A\udc00');
    expect(await title('<FEFFDE00D83D>')).toBe('\ude00\ud83d');
    expect(await title('<FEFFDBFFDBFFDFFF>')).toBe('\udbff􏿿');
  });

  it('drops an odd last byte', async () => {
    expect(await title('<FEFF004100>')).toBe('A');
    expect(await title('<FEFF00>')).toBe('');
    expect(await title('(\xfe\xff\x00A\x00)')).toBe('A');
  });

  it('reads a byte order mark alone as empty text, and a second one as a character', async () => {
    expect(await title('<FEFF>')).toBe('');
    expect(await title('<FEFFFEFF0041>')).toBe('﻿A');
  });

  it('reads UTF-16BE written as a literal string, with escapes', async () => {
    expect(await title('(\\376\\377\\000A\\000\\(\\330\\075\\336\\000)')).toBe('A(😀');
  });
});

describe('UTF-8 with a byte order mark', () => {
  it('reads UTF-8, and a byte that is not UTF-8 as a replacement character', async () => {
    expect(await title('<EFBBBFC3A9E282AC>')).toBe('é€');
    expect(await title('<EFBBBF41FF42>')).toBe('A�B');
  });
});

describe('hex strings', () => {
  it('skips white space between digits', async () => {
    expect(await title('<41 42\n43\t44\r45\f46>')).toBe('ABCDEF');
  });

  it('reads both cases of the digits', async () => {
    expect(await title('<6a6A4f4F>')).toBe('jjOO');
  });

  it('pads an odd last digit with 0', async () => {
    expect(await title('<414>')).toBe('A@');
    expect(await title('<4>')).toBe('@');
    expect(await title('<41 4 >')).toBe('A@');
  });
});

describe('literal strings', () => {
  it('reads a string without a backslash as its bytes', async () => {
    expect(await title('(abc)')).toBe('abc');
    expect(await title('(a(b)c)')).toBe('a(b)c');
  });

  it('reads the named escapes', async () => {
    expect(await title('(\\n\\r\\t\\b\\f\\(\\)\\\\)')).toBe('\n\r\t\b\f()\\');
  });

  it('reads octal escapes of one, two and three digits', async () => {
    expect(await title('(\\0)')).toBe('\u0000');
    expect(await title('(\\7x)')).toBe('\u0007x');
    expect(await title('(\\53)')).toBe('+');
    expect(await title('(\\101)')).toBe('A');
    // At most three digits: the fourth is a character of its own.
    expect(await title('(\\1012)')).toBe('A2');
    expect(await title('(\\0053)')).toBe('\u00053');
    // An 8 or 9 ends the escape.
    expect(await title('(\\18)')).toBe('\u00018');
    // Above 377 only the low eight bits count (pdf.js).
    expect(await title('(\\777)')).toBe('ÿ');
    expect(await title('(\\400)')).toBe('\u0000');
    // Octal escapes are bytes in PDFDocEncoding.
    expect(await title('(\\200\\240)')).toBe('•€');
  });

  it('drops a backslash before a line end, with the line end', async () => {
    expect(await title('(a\\\nb)')).toBe('ab');
    expect(await title('(a\\\rb)')).toBe('ab');
    expect(await title('(a\\\r\nb)')).toBe('ab');
    // Only one line end goes with the backslash.
    expect(await title('(a\\\n\nb)')).toBe('a\nb');
  });

  it('drops the backslash of an unknown escape', async () => {
    expect(await title('(\\q\\8\\9\\ \\a)')).toBe('q89 a');
  });

  it('keeps a raw line end as it is written', async () => {
    expect(await title('(a\rb\nc\r\nd)')).toBe('a\rb\nc\r\nd');
  });

  it('decodes a long string of every escape form whole', async () => {
    const unit = '\\n\\101\\53\\7x\\\nq\\(\\)\\\\';
    const text = await title(`(${unit.repeat(20_000)})`);
    expect(text).toBe('\nA+\u0007xq()\\'.repeat(20_000));
  });
});

describe('readMetadata() returns a copy the caller may change', () => {
  const info = '/Title (T) /Author (A) /Subject (S) /Keywords (K) /Creator (C) /Producer (P) /CreationDate (D:2026) /ModDate (D:2026) /Trapped /False';
  const source = (): Uint8Array =>
    doc({
      catalog: '/Metadata 4 0 R',
      objects: [
        { num: 4, dict: '/Type /Metadata /Subtype /XML', stream: new Uint8Array(Buffer.from(invoiceXmp(), 'utf8')) },
        { num: 5, body: `<< ${info} >>` },
      ],
      trailer: '/Info 5 0 R',
    });

  it('has the shape of Metadata, with an e-invoice and every information field', async () => {
    const m = (await open(source())).readMetadata();
    expect(Object.keys(m)).toEqual(['info', 'xmp', 'eInvoice']);
    expect(Object.getPrototypeOf(m.info)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(m.eInvoice)).toBe(Object.prototype);
    expect(m.info).toEqual({ Title: 'T', Author: 'A', Subject: 'S', Keywords: 'K', Creator: 'C', Producer: 'P', CreationDate: 'D:2026', ModDate: 'D:2026', Trapped: 'False' });
    expect(m.eInvoice).toEqual({ schema: 'factur-x', documentType: 'INVOICE', documentFileName: 'factur-x.xml', version: '1.0', conformanceLevel: 'EN 16931' });
    expect(typeof m.xmp).toBe('string');
  });

  it('a change at any level of one result leaves the next result and inspect() as they were', async () => {
    const d = await open(source());
    const before: Metadata = d.readMetadata();
    const expected = JSON.parse(JSON.stringify(before)) as Metadata;
    const inspection = d.inspect();
    const first = d.readMetadata();
    // Every level is an object of its own.
    expect(first).not.toBe(before);
    expect(first.info).not.toBe(before.info);
    expect(first.eInvoice).not.toBe(before.eInvoice);
    first.info.Title = 'changed';
    delete first.info.Author;
    (first.info as Record<string, string>).Extra = 'added';
    first.eInvoice!.documentType = 'changed';
    (first.eInvoice as unknown as Record<string, string>).extra = 'added';
    first.xmp = 'changed';
    (first as unknown as Record<string, unknown>).extra = 'added';
    const second = d.readMetadata();
    expect(second).toEqual(expected);
    // The top level replaced whole, and the nested objects dropped.
    const third = d.readMetadata();
    third.info = {};
    third.eInvoice = null;
    expect(d.readMetadata()).toEqual(expected);
    expect(d.inspect()).toEqual(inspection);
  });

  it('frozen results do not freeze what later calls return', async () => {
    const d = await open(source());
    const m = d.readMetadata();
    Object.freeze(m.info);
    Object.freeze(m.eInvoice);
    const next = d.readMetadata();
    next.info.Title = 'changed';
    next.eInvoice!.version = '2.0';
    expect(next.info.Title).toBe('changed');
    expect(d.readMetadata().info.Title).toBe('T');
  });

  it('without metadata, gives fresh empty objects', async () => {
    const d = await open(doc());
    const m = d.readMetadata();
    expect(m).toEqual({ info: {}, xmp: null, eInvoice: null });
    m.info.Title = 'changed';
    expect(d.readMetadata()).toEqual({ info: {}, xmp: null, eInvoice: null });
  });
});

// ---- 18.9 MB of metadata text --------------------------------------------------------------------------------

const R = 18_900_000;

/**
 * The bounds on the reference machine (see support/pace.ts). Measured with each shape on Apple silicon: the
 * longest wait of the event loop 63 to 92 ms, the resident memory grown by at most 76 MB. 0.2.6, which built
 * these texts a character at a time, fails every shape: waits of 246 to 934 ms, or 194 MB grown. The memory is
 * the growth of this process, so it leaves out what the process held before and reuses.
 */
const GAP_MS = 120;
const GREW_BYTES = 150e6;

/** `unit` repeated to fill `n` bytes (whole units). */
function repeated(unit: number[], n: number): Uint8Array {
  const count = Math.floor(n / unit.length);
  const out = new Uint8Array(count * unit.length);
  out.set(unit);
  for (let filled = unit.length; filled < out.length; filled *= 2) out.copyWithin(filled, 0, Math.min(filled, out.length - filled));
  return out;
}
const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

/** UTF-16BE with a byte order mark: `units` code units taken from 4,096 CJK ideographs, seeded. */
function cjk(units: number): Uint8Array {
  const out = new Uint8Array(2 + 2 * units);
  out[0] = 0xfe;
  out[1] = 0xff;
  for (let i = 0, s = 0x2545f491; i < units; i += 1) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    const u = 0x4e00 + ((s >>> 0) % 4096);
    out[2 + 2 * i] = u >> 8;
    out[3 + 2 * i] = u & 0xff;
  }
  return out;
}

interface Shape {
  name: string;
  /** The file with about `n` bytes of text as written. */
  make: (n: number) => Uint8Array;
  /** What the decoded text is: its length, and its first and last characters. */
  text: (m: Metadata) => string | null | undefined;
  length: number;
  first: string;
  last: string;
}

const LONG: Shape[] = [
  {
    name: '/Info, PDFDocEncoding (0x80)',
    make: (n) => infoFile(bytes('(', repeated([0x80], n), ')')),
    text: (m) => m.info.Title, length: R, first: '•', last: '•',
  },
  {
    name: '/Info, UTF-16BE literal',
    make: (n) => infoFile(bytes('(\xfe\xff', repeated([0x00, 0x61], n), ')')),
    text: (m) => m.info.Title, length: R / 2, first: 'a', last: 'a',
  },
  {
    name: '/Info, hex',
    make: (n) => infoFile(bytes('<', repeated(ascii('41'), n), '>')),
    text: (m) => m.info.Title, length: R / 2, first: 'A', last: 'A',
  },
  {
    name: '/Info, hex UTF-16BE',
    make: (n) => infoFile(bytes('<FEFF', repeated(ascii('0041'), n), '>')),
    text: (m) => m.info.Title, length: R / 4, first: 'A', last: 'A',
  },
  {
    name: '/Info, escapes (\\n)',
    make: (n) => infoFile(bytes('(', repeated(ascii('\\n'), n), ')')),
    text: (m) => m.info.Title, length: R / 2, first: '\n', last: '\n',
  },
  {
    name: '/Info, PDFDocEncoding octal escapes (\\200)',
    make: (n) => infoFile(bytes('(', repeated(ascii('\\200'), n), ')')),
    text: (m) => m.info.Title, length: R / 4, first: '•', last: '•',
  },
  {
    name: 'XMP, UTF-16BE',
    make: (n) => xmpFile(bytes([0xfe, 0xff], repeated([0x00, 0x61], n))),
    text: (m) => m.xmp, length: R / 2, first: 'a', last: 'a',
  },
  {
    name: 'XMP, Flate, inflating to 19,999,998 bytes of UTF-16BE CJK text',
    make: (n) => xmpFile(new Uint8Array(deflateSync(cjk(n === R ? 9_999_998 : n >> 1), { level: 1 })), '/Filter /FlateDecode'),
    // The first and the last of the seeded characters.
    text: (m) => m.xmp, length: 9_999_998, first: '吺', last: '勽',
  },
];

/**
 * Opens `bytes`, calls inspect(), readMetadata() and readEmbeddedFiles(), and returns how long it took, the
 * longest the event loop waited for a turn meanwhile, how much the resident memory grew at most, and the
 * metadata read.
 */
async function measure(input: Uint8Array): Promise<{ ms: number; gap: number; grew: number; metadata: Metadata }> {
  // From a collected heap, when the runner exposes gc: what earlier tests left is not counted as growth.
  (globalThis as { gc?: () => void }).gc?.();
  const base = process.memoryUsage().rss;
  let peak = base;
  let gap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 1);
  const start = performance.now();
  let metadata: Metadata;
  try {
    const d = await open(input);
    d.inspect();
    metadata = d.readMetadata();
    d.readEmbeddedFiles();
    peak = Math.max(peak, process.memoryUsage().rss);
  } finally {
    clearInterval(timer);
  }
  const end = performance.now();
  return { ms: end - start, gap: Math.max(gap, end - last), grew: Math.max(0, peak - base), metadata };
}

describe('a metadata text of 18.9 MB: memory in proportion, the event loop never held long', () => {
  for (const shape of LONG) {
    it(shape.name, async () => {
      // A file of the same shape and 1 MB first, so that what is measured is the work on 18.9 MB, not the first
      // run of the code before the engine has optimised it (which a test worker shows more than a Node process).
      await measure(shape.make(1_000_000));
      let input: Uint8Array | undefined = shape.make(R);
      expect(input.length).toBeLessThanOrEqual(20_000_000);
      const before = sample();
      const r = await measure(input);
      const factor = slowdown([...before, ...sample()]);
      input = undefined;
      const text = shape.text(r.metadata);
      expect(text?.length).toBe(shape.length);
      expect(text?.[0]).toBe(shape.first);
      expect(text?.[text.length - 1]).toBe(shape.last);
      expect(r.gap).toBeLessThan(allowance(GAP_MS, factor, 3 * GAP_MS));
      expect(r.grew).toBeLessThan(GREW_BYTES);
    });
  }
});

