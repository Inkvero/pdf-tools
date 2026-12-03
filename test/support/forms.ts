// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Object headers written unusually, and objects with syntax pdf-lib's parser refuses, for the evasion,
// differential and fuzz tests.

import { rawPdf } from './build.ts';

export const core =
  '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 5 5] /A 4 0 R >>] >>\nendobj\n';
export const coreEntries = { 1: '1 0 obj', 2: '2 0 obj', 3: '3 0 obj' };
export const launch = '<< /S /Launch /F (calc.exe) >>';

/** Headers of object 4 that are integers written in unusual ways; `marker` is where the cross-reference entry points. */
export const HEADER_FORMS: { name: string; header: string; marker?: string }[] = [
  { name: 'a decimal point', header: '4.0 0 obj' },
  { name: 'a plus sign', header: '+4 0 obj' },
  { name: 'eleven digits', header: '00000000004 0 obj' },
  { name: 'a six-digit generation', header: '4 000000 obj' },
  { name: 'a negative zero generation', header: '4 -0 obj' },
  { name: 'signs and decimals on both', header: '+4.0 +0.0 obj' },
  { name: 'a vertical tab between the tokens', header: '4\x0b0\x0bobj' },
  { name: 'a vertical tab before the header', header: '\x0b\x0b4 0 obj', marker: '\x0b\x0b4 0 obj' },
  { name: 'a comment before the header', header: '%c\n4 0 obj', marker: '%c\n4 0 obj' },
  { name: 'a comment between the tokens', header: '4 %c\n0 %d\nobj' },
  { name: 'a form feed and NUL between the tokens', header: '4\x0c0\x00obj' },
  { name: 'no space before obj', header: '4 0obj' },
  { name: 'two zeros and no space', header: '4 00obj' },
  { name: 'a plus and no space', header: '4 +0obj' },
  { name: 'a point and no space', header: '4 0.obj' },
  { name: 'a negative zero and no space', header: '4 -0obj' },
  { name: 'two numbers with no space between', header: '+4+0 obj' },
  { name: 'a number of more than 4096 digits', header: `${'0'.repeat(4100)}4 0 obj` },
  { name: 'a generation of 5000 digits', header: `4 ${'0'.repeat(5000)} obj` },
  { name: 'comments between all tokens, no spaces', header: '4%a\n0%b\nobj' },
];

/** Headers that look like one but are not a valid object number. */
export const INVALID_FORMS = ['4.5 0 obj', '-4 0 obj', '4 0.5 obj'];

/** Values pdf-lib's parser refuses that other readers may tolerate. */
export const GLITCHES: { name: string; body: string; tolerated?: boolean }[] = [
  { name: 'a bare word as a value', body: '<< /S /Launch /F (calc.exe) /X foo >>' },
  { name: 'a key without a value', body: '<< /S /Launch /F (calc.exe) /Y >>' },
  { name: 'numbers as a key', body: '<< 5 6 /S /Launch /F (calc.exe) >>' },
  { name: 'a stray ]', body: '<< /S /Launch /F (calc.exe) ] >>' },
  { name: 'an 80-digit number', body: `<< /S /Launch /F (calc.exe) /N ${'9'.repeat(80)} >>`, tolerated: true },
];

/** Object 4 in the sequence of objects, its header in a given form. */
export const inSequence = (header: string, body = launch, marker?: string) =>
  rawPdf(`${core}${header} ${body}\nendobj\n`, { ...coreEntries, 4: marker ?? header });

/** Object 4 inside the data of stream 5, which nothing uses; the cross-reference table points at it. */
export const inStream = (header: string, body = launch, marker?: string, pointed = true) => {
  const data = `padding\n${header} ${body}\nendobj\npadding`;
  return rawPdf(`${core}5 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`, {
    ...coreEntries,
    5: '5 0 obj',
    ...(pointed ? { 4: marker ?? header } : {}),
  } as Record<number, string>);
};

