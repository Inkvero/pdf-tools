// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Inputs for stamping, every one built here: the section kinds (table, cross-reference stream, object streams, hybrid,
// incremental updates), each repair kind the reading knows, page trees with inherited, shared and missing parts, every
// /Rotate with an odd /CropBox, contents that leave the graphics state unbalanced, pages not reachable by their own
// object number, and bytes after the last %%EOF.
//
// The base document has two A4 pages. Each page fills its media box with a light colour, draws a box and a line of
// Helvetica, and a grey band at the bottom left, where a stamp lands by default.

import { deflateSync } from 'node:zlib';
import { appendUpdate, buildPdf, flate, lastStartxref, latin1, text, type PdfObject } from './build.ts';

const W = 595;
const H = 842;

/** A page's contents: the whole box filled, a box, a line of text, a band at the bottom left, then `extra`. */
export const pageContent = (label: string, extra = ''): string =>
  `0.85 0.9 1 rg 0 0 ${W} ${H} re f\n0.2 0.4 0.8 rg 60 600 220 90 re f\n` +
  `BT /F1 20 Tf 0 0 0 rg 72 720 Td (${label}) Tj ET\n0.7 0.7 0.7 rg 0 0 300 40 re f\n${extra}`;

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
const RES = '/Resources << /Font << /F1 5 0 R >> >>';

interface Core {
  /** Entries of the page tree node (an inherited /MediaBox by default). */
  node?: string;
  /** Entries of each page (its /Resources by default). */
  page?: string;
  page2?: string;
  kids?: string;
  count?: number;
  c1?: string;
  c2?: string;
  more?: PdfObject[];
}

/** Objects 1 catalog, 2 page tree, 3 and 6 pages, 4 and 7 their contents, 5 the font. */
function core(o: Core = {}): PdfObject[] {
  return [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Kids ${o.kids ?? '[3 0 R 6 0 R]'} /Count ${o.count ?? 2} ${o.node ?? `/MediaBox [0 0 ${W} ${H}]`} >>` },
    { num: 3, body: `<< /Type /Page /Parent 2 0 R ${o.page ?? RES} /Contents 4 0 R >>` },
    { num: 4, dict: '', stream: o.c1 ?? pageContent('Page one') },
    { num: 5, body: FONT },
    { num: 6, body: `<< /Type /Page /Parent 2 0 R ${o.page2 ?? o.page ?? RES} /Contents 7 0 R >>` },
    { num: 7, dict: '', stream: o.c2 ?? pageContent('Page two') },
    ...(o.more ?? []),
  ];
}

const table = (o: Core = {}, trailer?: string): Uint8Array => buildPdf({ objects: core(o), xref: 'table', trailer });
const stream = (o: Core = {}): Uint8Array => buildPdf({ objects: core(o), xref: 'stream' });

const cat = (...parts: (Uint8Array | string)[]): Uint8Array => new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === 'string' ? latin1(p) : p))));
const pad10 = (n: number): string => String(n).padStart(10, '0');

/** `bytes` with the first (or last) `from` replaced by `to` of the same length, unless `free`. */
function patch(bytes: Uint8Array, from: string, to: string, where: 'first' | 'last' = 'last', free = false): Uint8Array {
  const t = text(bytes);
  const i = where === 'first' ? t.indexOf(from) : t.lastIndexOf(from);
  if (i < 0) throw new Error(`stamp case: ${JSON.stringify(from)} not found`);
  if (!free && to.length !== from.length) throw new Error(`stamp case: length differs for ${JSON.stringify(from)}`);
  return cat(bytes.subarray(0, i), to, bytes.subarray(i + from.length));
}

/** The offset of the last cross-reference table (not the `xref` in `startxref`). */
const lastTable = (bytes: Uint8Array): number => text(bytes).lastIndexOf('\nxref\n') + 1;

/** `n` updates, each giving one page new contents. */
function updates(base: Uint8Array, n: number, xref: 'table' | 'stream' = 'table'): Uint8Array {
  let b = base;
  for (let i = 1; i <= n; i += 1) {
    const num = i % 2 === 1 ? 4 : 7;
    b = appendUpdate(b, { xref, objects: [{ num, dict: '', stream: pageContent(`Page ${num === 4 ? 'one' : 'two'} after update ${i}`) }] });
  }
  return b;
}

/** One revision: table for the catalog, contents and font; page tree and pages in an object stream listed by /XRefStm. */
function hybrid(): Uint8Array {
  const parts: Uint8Array[] = [];
  let size = 0;
  const at = new Map<number, number>();
  const put = (s: Uint8Array | string): number => {
    const b = typeof s === 'string' ? latin1(s) : s;
    parts.push(b);
    size += b.length;
    return size - b.length;
  };
  put('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n');
  const objs = core();
  for (const o of objs.filter((x) => [1, 4, 5, 7].includes(x.num))) {
    at.set(o.num, put(`${o.num} 0 obj\n`));
    if (o.stream !== undefined) put(`<< /Length ${o.stream.length} >>\nstream\n${o.stream as string}\nendstream\nendobj\n`);
    else put(`${o.body}\nendobj\n`);
  }
  const members = objs.filter((x) => [2, 3, 6].includes(x.num));
  let header = '';
  let body = '';
  for (const m of members) {
    header += `${m.num} ${body.length} `;
    body += `${m.body}\n`;
  }
  header += '\n';
  const os = deflateSync(latin1(header + body));
  at.set(10, put(`10 0 obj\n<< /Type /ObjStm /N ${members.length} /First ${header.length} /Filter /FlateDecode /Length ${os.length} >>\nstream\n`));
  put(os);
  put('\nendstream\nendobj\n');
  const x11 = size;
  const rows = [[2, 10, 0], [2, 10, 1], [2, 10, 2], [1, at.get(10)!, 0], [1, x11, 0]];
  const data = Buffer.alloc(rows.length * 7);
  rows.forEach(([t, f2, f3], i) => {
    data[i * 7] = t;
    data.writeUInt32BE(f2, i * 7 + 1);
    data.writeUInt16BE(f3, i * 7 + 5);
  });
  const xs = deflateSync(data);
  put(`11 0 obj\n<< /Type /XRef /Size 12 /W [1 4 2] /Index [2 2 6 1 10 2] /Filter /FlateDecode /Length ${xs.length} >>\nstream\n`);
  put(xs);
  put('\nendstream\nendobj\n');
  const xref = size;
  const entry = (n: number): string => `${pad10(at.get(n)!)} 00000 n \n`;
  put(`xref\n0 2\n0000000000 65535 f \n${entry(1)}4 2\n${entry(4)}${entry(5)}7 1\n${entry(7)}trailer\n<< /Size 12 /Root 1 0 R /XRefStm ${x11} >>\nstartxref\n${xref}\n%%EOF\n`);
  return cat(...parts);
}

/** Catalog, page tree, pages and font in an object stream (50); `n` patches its /N (one member too few loses the font). */
function objstm(): Uint8Array {
  const all = core();
  const members = [1, 2, 3, 6, 5].map((num) => ({ num, body: all.find((o) => o.num === num)!.body! }));
  return buildPdf({ objects: all.filter((o) => o.stream !== undefined), objectStreams: [{ num: 50, members }], xref: 'stream' });
}

function prevLoop(): Uint8Array {
  const both = appendUpdate(table({}, '/Prev 0000000000'), { objects: [{ num: 4, dict: '', stream: pageContent('Page one, updated in a loop') }] });
  return patch(both, '/Prev 0000000000', `/Prev ${pad10(lastStartxref(both))}`, 'first');
}

function wrongOffsets(): Uint8Array {
  const b = table();
  const start = lastTable(b);
  const t = text(b);
  const end = t.indexOf('trailer', start);
  return cat(b.subarray(0, start), t.slice(start, end).replace(/(\d{10}) (\d{5}) n/g, (_, o: string, g: string) => `${pad10(Number(o) + 20)} ${g} n`), b.subarray(end));
}

const extraQ = (n: number): string => '\nQ'.repeat(n) + '\n';
const crop = (rotate: number): Uint8Array =>
  table({ page: `${RES} /CropBox [37.5 20.25 560.75 801.5] /Rotate ${rotate}`, page2: `${RES} /CropBox [-10 -10 300.5 400] /Rotate ${rotate}` });


/**
 * Pages whose one Flate content stream ends with `Q` and no end of line, balanced, with `W n` clips and a
 * `10 0 0 10 0 0 cm` scale inside q blocks, and a URI link annotation each.
 */
function clippedScaledPages(pages = 3): Uint8Array {
  const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }, { num: 5, body: FONT }];
  const kids: string[] = [];
  for (let p = 0; p < pages; p += 1) {
    const page = 10 + p * 3;
    kids.push(`${page} 0 R`);
    let c = `q 0.85 0.9 1 rg 0 0 ${W} ${H} re f Q\n`;
    for (let i = 0; i < 11; i += 1) {
      const y = 60 + i * 60;
      c += `q 40 ${y} 500 50 re W n q 10 0 0 10 0 0 cm 0.${(i % 9) + 1} 0.4 0.6 rg 4 ${(y / 10).toFixed(1)} ${(30 + i).toFixed(1)} 4 re f Q Q\n`;
    }
    c += `q BT /F1 18 Tf 72 780 Td (Clipped and scaled page ${p + 1}) Tj ET Q\nq 0.7 0.7 0.7 rg 0 0 300 40 re f Q\nq 1 0 0 1 0 0 cm Q\nq Q\nq Q`;
    objects.push(
      { num: page, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] ${RES} /Contents ${page + 1} 0 R /Annots [${page + 2} 0 R] >>` },
      { num: page + 1, dict: '/Filter /FlateDecode', stream: flate(c) },
      { num: page + 2, body: '<< /Type /Annot /Subtype /Link /Rect [72 770 400 800] /Border [0 0 0] /A << /S /URI /URI (https://example.com/) >> >>' },
    );
  }
  objects.push({ num: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>` });
  return buildPdf({ objects });
}

/** One page: /Rotate 90, a media box below the origin, a fractional crop box inside it, an image, 50 link annotations. */
function rotatedNegativeCrop(): Uint8Array {
  const media = [0, -3294.72, 2097.6, 0];
  const box = [832.4405, -2906.9735, 1855.3674, -1697.2345];
  const annots: string[] = [];
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 5, body: FONT },
    { num: 6, dict: '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8', stream: new Uint8Array([200, 40, 40, 40, 200, 40, 40, 40, 200, 220, 220, 40]) },
  ];
  for (let i = 0; i < 50; i += 1) {
    const x = box[0] + 20 + (i % 10) * 90;
    const y = box[1] + 40 + Math.floor(i / 10) * 200;
    annots.push(`${100 + i} 0 R`);
    objects.push({ num: 100 + i, body: `<< /Type /Annot /Subtype /Link /Rect [${x} ${y} ${x + 60} ${y + 20}] /Border [0 0 0] /A << /S /URI /URI (https://example.com/${i}) >> >>` });
  }
  const c = `0.85 0.9 1 rg ${media[0]} ${media[1]} ${media[2]} ${-media[1]} re f\nq 600 400 0 0 ${box[0] + 200} ${box[1] + 300} cm /Im1 Do Q\n` +
    `BT /F1 40 Tf 0 0 0 rg ${box[0] + 100} ${box[3] - 100} Td (Rotated page, negative origin) Tj ET\n0.7 0.7 0.7 rg ${box[0]} ${box[1]} 300 40 re f\n`;
  objects.push(
    { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [${media.join(' ')}] /CropBox [${box.join(' ')}] /Rotate 90 /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >> /Contents 4 0 R /Annots [${annots.join(' ')}] >>` },
    { num: 4, dict: '', stream: c },
  );
  return buildPdf({ objects });
}

/** The base document with `entries` added to its catalog and `more` objects. */
const withCatalog = (entries: string, more: PdfObject[]): Uint8Array =>
  buildPdf({ objects: [...core({ more }).map((o) => (o.num === 1 ? { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${entries} >>` } : o))] });

/** A signature dictionary as a signing tool writes it, with an empty value (no signature that verifies). */
const SIG_VALUE = '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 10] /Contents <00000000> /M (D:20261222000000Z) >>';

/** A file certified by its signature (object 21), with `/P` as given (no /P when undefined). */
const certified = (p: number | undefined): Uint8Array =>
  withCatalog('/Perms << /DocMDP 21 0 R >> /AcroForm << /Fields [20 0 R] /SigFlags 3 >>', [
    { num: 20, body: '<< /FT /Sig /T (Certification) /V 21 0 R >>' },
    {
      num: 21,
      body:
        '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 10] /Contents <00000000> ' +
        `/Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /V /1.2${p === undefined ? '' : ` /P ${p}`} >> >>] >>`,
    },
  ]);

const CASES = {
  // Section kinds
  'xref-table': () => table(),
  'xref-stream': () => stream(),
  'xref-stream-objstm': () => objstm(),
  hybrid: () => hybrid(),
  'one-update': () => updates(table(), 1),
  'two-updates': () => updates(table(), 2),
  'three-stream-updates': () => updates(stream(), 3, 'stream'),
  'hybrid-updated': () => updates(hybrid(), 1),
  // Repair kinds
  'startxref-nowhere': () => { const b = table(); return patch(b, `startxref\n${lastStartxref(b)}`, 'startxref\n9', 'last', true); },
  'startxref-nowhere-updated': () => { const b = updates(table(), 1); return patch(b, `startxref\n${lastStartxref(b)}`, 'startxref\n9', 'last', true); },
  'entry-offsets': () => wrongOffsets(),
  'missing-xref-keyword': () => patch(table(), 'xref\n0 1', '    \n0 1'),
  'root-broken': () => table({}, '/Root 99 0 R'),
  'prev-loop': () => prevLoop(),
  'truncated-last-section': () => { const b = updates(table(), 1); return b.subarray(0, lastTable(b) + 'xref\n'.length + 12); },
  'truncated-in-update-object': () => { const b = updates(table(), 1); return b.subarray(0, text(b).lastIndexOf('>>\nstream\n') + 3 + 30); },
  'stream-length': () => buildPdf({ objects: core().map((o) => (o.num === 4 ? { ...o, length: (o.stream as string).length + 40 } : o)) }),
  'missing-endobj': () => { const b = table(); const t = text(b); const i = t.indexOf('endobj', t.indexOf('5 0 obj')); return cat(b.subarray(0, i), '      ', b.subarray(i + 6)); },
  'junk-between-objects': () => buildPdf({ objects: core(), junk: 'this is junk ]] >> 12 0 R\n' }),
  'xref-short-subsection': () => patch(table(), '\n1 7\n', '\n1 8\n'),
  'xref-stream-no-W': () => patch(stream(), '/W [1 4 2]', '          '),
  'xref-stream-short-rows': () => patch(stream(), '/Type /XRef /Size 9 ', '/Type /XRef /Size 12 ', 'last', true),
  'odd-object': () => buildPdf({ objects: core({ more: [{ num: 9, body: '<< /Title (Spike) ) >>' }] }), trailer: '/Info 9 0 R' }),
  'page-kid-not-dict': () => table({ kids: '[3 0 R 99 0 R 6 0 R]' }),
  // Contents
  'extra-Q-1': () => table({ c1: pageContent('Extra Q x1', extraQ(1)) }),
  'extra-Q-2': () => table({ c1: pageContent('Extra Q x2', extraQ(2)) }),
  'extra-Q-5': () => table({ c1: pageContent('Extra Q x5', extraQ(5)) }),
  'extra-Q-1024': () => table({ c1: pageContent('Extra Q x1024', extraQ(1024)) }),
  'extra-Q-1025': () => table({ c1: pageContent('Extra Q x1025', extraQ(1025)) }),
  'extra-Q-then-state': () => table({ c1: pageContent('Extra Q then state', `${extraQ(2)}3 0 0 3 0 0 cm 1 0 0 rg 1 0 0 RG 5 w\n`) }),
  'open-BT': () => table({ c1: pageContent('Open text object', 'BT /F1 14 Tf 0 0 0 rg 72 300 Td (left open) Tj\n') }),
  'open-inline-image': () => table({ c1: pageContent('Open inline image', 'q 40 0 0 40 400 300 cm BI /W 2 /H 2 /CS /G /BPC 8 ID \x00\xff\xff\x00') }),
  'closed-inline-image': () => table({ c1: pageContent('Closed inline image', 'q 40 0 0 40 400 300 cm BI /W 2 /H 2 /CS /G /BPC 8 ID \x00\xff\xff\x00 EI Q\n') }),
  'q-and-Q-in-strings': () => table({ c1: pageContent('Words, not operators', 'BT /F1 9 Tf 72 100 Td (Q Q \\) Q) Tj <51> Tj [(Q) 5 (Q)] TJ ET % Q Q\n') }),
  'non-nested-q-Q': () => table({ c1: pageContent('Balanced, not nested', 'Q Q 1 0 0 rg q q\n') }),
  'no-contents': () => buildPdf({ objects: core().map((o) => (o.num === 6 ? { num: 6, body: `<< /Type /Page /Parent 2 0 R ${RES} >>` } : o)).filter((o) => o.num !== 7) }),
  'contents-array': () => buildPdf({ objects: [...core().map((o) => (o.num === 3 ? { num: 3, body: `<< /Type /Page /Parent 2 0 R ${RES} /Contents [4 0 R 8 0 R] >>` } : o)), { num: 8, dict: '', stream: '0 0 1 rg 400 400 50 50 re f\n' }] }),
  'contents-indirect-array': () => buildPdf({ objects: [...core().map((o) => (o.num === 3 ? { num: 3, body: `<< /Type /Page /Parent 2 0 R ${RES} /Contents 9 0 R >>` } : o)), { num: 8, dict: '', stream: '0 0 1 rg 400 400 50 50 re f\n' }, { num: 9, body: '[4 0 R 8 0 R]' }] }),
  // Boxes, rotation, inheritance, sharing
  'no-mediabox': () => table({ node: '' }),
  'rotate-0-crop': () => crop(0),
  'rotate-90-crop': () => crop(90),
  'rotate-180-crop': () => crop(180),
  'rotate-270-crop': () => crop(270),
  'inherited-resources-and-boxes': () => table({ node: `/MediaBox [0 0 ${W} ${H}] /CropBox [10 10 585 832] /Rotate 90 ${RES}`, page: '' }),
  'inherited-resources-with-string': () =>
    table({ node: `/MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 5 0 R >> /Properties << /OC1 << /Type /OCG /Name (Layer one) >> >> >>`, page: '' }),
  'shared-resources': () => table({ page: '/Resources 8 0 R', more: [{ num: 8, body: '<< /Font << /F1 5 0 R >> /ProcSet [/PDF /Text] >>' }] }),
  'user-unit': () => table({ page: `${RES} /UserUnit 2` }),
  'clipped-scaled-no-eol': () => clippedScaledPages(),
  'rotate-90-negative-crop': () => rotatedNegativeCrop(),
  // A font named as the stamp's would be
  'font-named-like-ours': () => table({ page: '/Resources << /Font << /F1 5 0 R /IvStamp 5 0 R >> /ProcSet [/PDF /Text] >>' }),
  // Pages not reachable by their own number
  'direct-page-in-kids': () => table({ kids: `[3 0 R << /Type /Page /Parent 2 0 R ${RES} /Contents 7 0 R >>]` }),
  'page-in-two-kids': () =>
    buildPdf({
      objects: [
        ...core({ kids: '[10 0 R 11 0 R]', count: 2 }),
        { num: 10, body: '<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 >>' },
        { num: 11, body: '<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 >>' },
      ],
    }),
  // The same, but the two paths pass on different values: the first a /Rotate and a /CropBox, the second neither.
  'page-in-two-kids-inherited': () =>
    buildPdf({
      objects: [
        ...core({ kids: '[10 0 R 11 0 R]', count: 2 }),
        { num: 10, body: '<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 /Rotate 90 /CropBox [10 10 585 832] >>' },
        { num: 11, body: '<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 >>' },
      ],
    }),
  // Signatures, certification, active content
  'signed-field': () =>
    withCatalog('/AcroForm << /Fields [20 0 R] /SigFlags 3 >>', [
      // The field type is inherited from the parent field; the value is on the kid.
      { num: 20, body: '<< /FT /Sig /T (Signatures) /Kids [22 0 R] >>' },
      { num: 21, body: SIG_VALUE },
      { num: 22, body: '<< /Parent 20 0 R /T (One) /V 21 0 R /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R >>' },
    ]),
  'unsigned-signature-field': () =>
    withCatalog('/AcroForm << /Fields [20 0 R 23 0 R] >>', [
      { num: 20, body: '<< /FT /Sig /T (Empty) >>' },
      // A text field with a value is not a signature.
      { num: 23, body: '<< /FT /Tx /T (Name) /V (Filled in) >>' },
    ]),
  'certified-p1': () => certified(1),
  'certified-p2': () => certified(2),
  'certified-no-p': () => certified(undefined),
  'javascript-and-uri': () =>
    table({
      page: `${RES} /Annots [30 0 R 31 0 R]`,
      page2: RES,
      more: [
        { num: 30, body: '<< /Type /Annot /Subtype /Link /Rect [72 500 200 520] /Border [0 0 0] /A << /S /URI /URI (https://example.com/) >> >>' },
        { num: 31, body: '<< /Type /Annot /Subtype /Link /Rect [72 460 200 480] /Border [0 0 0] /A << /S /JavaScript /JS (app.alert\\(1\\);) >> >>' },
      ],
    }),
  // Bytes after the last %%EOF
  'tail-zeros': () => cat(table(), new Uint8Array(1024)),
  'tail-html': () => cat(table(), '<!DOCTYPE html>\n<html><head><title>Download</title></head><body><p>Your file is ready.</p></body></html>\n'),
  'tail-partial-file': () => cat(table(), table().subarray(0, 400)),
  'no-final-eol': () => table().subarray(0, -1),
} satisfies Record<string, () => Uint8Array>;

export type StampCaseName = keyof typeof CASES;

export const STAMP_CASES: readonly StampCaseName[] = Object.freeze(Object.keys(CASES) as StampCaseName[]);

/** The bytes of a stamp case. */
export function stampCase(name: StampCaseName): Uint8Array {
  return CASES[name]();
}
