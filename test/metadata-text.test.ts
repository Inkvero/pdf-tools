// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Text strings of the document information dictionary: how each form is decoded (literal and hex strings;
// PDFDocEncoding, UTF-16BE, UTF-8).

import { open } from '../src/index.ts';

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
