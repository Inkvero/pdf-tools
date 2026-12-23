// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// PDF/A-2 documents for the merge tests, built in code: a made-up shop's invoice drawn with vector graphics, its
// text set in a Type 3 font of block letters (each glyph a few filled rectangles, so no font file is needed), with
// XMP metadata that claims PDF/A-2 and an output intent whose ICC profile (a display RGB profile with the sRGB
// primaries) is made here too. Every part of the claim can be changed or left out, one at a time.

import { buildPdf, flate, type PdfObject } from './build.ts';

// ---- the ICC profile ----

/** A number as an ICC s15Fixed16Number. */
const s15 = (x: number): number => Math.round(x * 65536);

/**
 * An ICC version 2.1 display profile (`mntr`, `RGB `, PCS `XYZ `) with the sRGB primaries adapted to D50 and a gamma
 * of 2.2: header, tag table and tags (`desc`, `cprt`, `wtpt`, `rXYZ`, `gXYZ`, `bXYZ`, `rTRC`, `gTRC`, `bTRC`).
 * Another `variant` gives another description, so another profile with the same colours.
 */
export function rgbProfile(variant = 0): Uint8Array {
  const name = variant === 0 ? 'Example Shop RGB' : `Example Shop RGB ${variant}`;
  const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
  const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const zeros = (n: number): number[] => new Array<number>(n).fill(0);
  const xyz = (x: number, y: number, z: number): number[] => [...ascii('XYZ '), ...zeros(4), ...u32(s15(x)), ...u32(s15(y)), ...u32(s15(z))];
  // Each tag's data as written (its size in the table), laid out on 4-byte boundaries.
  const tags: [string, number[]][] = [
    ['desc', [...ascii('desc'), ...zeros(4), ...u32(name.length + 1), ...ascii(name), 0, ...u32(0), ...u32(0), ...zeros(3), ...zeros(67)]],
    ['cprt', [...ascii('text'), ...zeros(4), ...ascii('No copyright, use freely'), 0]],
    ['wtpt', xyz(0.9642, 1, 0.8249)],
    ['rXYZ', xyz(0.4361, 0.2225, 0.0139)],
    ['gXYZ', xyz(0.3851, 0.7169, 0.0971)],
    ['bXYZ', xyz(0.1431, 0.0606, 0.7141)],
    ['rTRC', [...ascii('curv'), ...zeros(4), ...u32(1), 0x02, 0x33]],
  ];
  const count = tags.length + 2;
  const table: number[] = [];
  const data: number[] = [];
  let at = 128 + 4 + 12 * count;
  let curve: number[] = [];
  for (const [sig, bytes] of tags) {
    const entry = [...u32(at), ...u32(bytes.length)];
    if (sig === 'rTRC') curve = entry;
    table.push(...ascii(sig), ...entry);
    const padded = [...bytes, ...zeros((4 - (bytes.length % 4)) % 4)];
    data.push(...padded);
    at += padded.length;
  }
  // The green and blue curves share the red one's data.
  for (const sig of ['gTRC', 'bTRC']) table.push(...ascii(sig), ...curve);
  const size = 128 + 4 + table.length + data.length;
  const header = [
    ...u32(size),
    ...u32(0),
    // version 2.1.0
    0x02, 0x10, 0, 0,
    ...ascii('mntr'),
    ...ascii('RGB '),
    ...ascii('XYZ '),
    // 2026-01-01 00:00:00
    0x07, 0xea, 0, 1, 0, 1, ...zeros(6),
    ...ascii('acsp'),
    // platform, flags, manufacturer, model, attributes (8), rendering intent
    ...zeros(4 + 4 + 4 + 4 + 8 + 4),
    // the PCS illuminant, D50
    ...u32(s15(0.9642)), ...u32(s15(1)), ...u32(s15(0.8249)),
    // creator, profile ID (16), reserved (28)
    ...zeros(4 + 16 + 28),
  ];
  if (header.length !== 128) throw new Error(`ICC header of ${header.length} bytes`);
  const out = new Uint8Array([...header, ...u32(count), ...table, ...data]);
  if (out.length !== size) throw new Error('ICC size');
  return out;
}

/**
 * An ICC version 2.1 profile of class `cls` for `space` with connection space `pcs`: the header, a tag table and the
 * tags as given (each laid out on a 4-byte boundary).
 */
function iccProfile(cls: string, space: string, pcs: string, tags: [string, number[]][]): Uint8Array {
  const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
  const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const zeros = (n: number): number[] => new Array<number>(n).fill(0);
  const table: number[] = [];
  const data: number[] = [];
  let at = 128 + 4 + 12 * tags.length;
  for (const [sig, bytes] of tags) {
    table.push(...ascii(sig), ...u32(at), ...u32(bytes.length));
    const padded = [...bytes, ...zeros((4 - (bytes.length % 4)) % 4)];
    data.push(...padded);
    at += padded.length;
  }
  const size = 128 + 4 + table.length + data.length;
  const header = [
    ...u32(size), ...u32(0), 0x02, 0x10, 0, 0, ...ascii(cls), ...ascii(space), ...ascii(pcs),
    0x07, 0xea, 0, 1, 0, 1, ...zeros(6), ...ascii('acsp'), ...zeros(4 + 4 + 4 + 4 + 8 + 4),
    ...u32(s15(0.9642)), ...u32(s15(1)), ...u32(s15(0.8249)), ...zeros(4 + 16 + 28),
  ];
  if (header.length !== 128) throw new Error(`ICC header of ${header.length} bytes`);
  return new Uint8Array([...header, ...u32(tags.length), ...table, ...data]);
}

const iccAscii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const iccU32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const iccDesc = (name: string): number[] => [...iccAscii('desc'), 0, 0, 0, 0, ...iccU32(name.length + 1), ...iccAscii(name), 0, ...iccU32(0), ...iccU32(0), ...new Array<number>(3 + 67).fill(0)];
const iccText = (s: string): number[] => [...iccAscii('text'), 0, 0, 0, 0, ...iccAscii(s), 0];
const iccWhite = (): number[] => [...iccAscii('XYZ '), 0, 0, 0, 0, ...iccU32(s15(0.9642)), ...iccU32(s15(1)), ...iccU32(s15(0.8249))];

/**
 * A `lut8Type` with 2 grid points per input: identity matrix, input and output tables, and the grid's entries from
 * `at` (given the corner's inputs, each 0 or 1, the first varying slowest), each output 0 to 255.
 */
function lut8(inputs: number, outputs: number, at: (corner: number[]) => number[]): number[] {
  const ramp = Array.from({ length: 256 }, (_, i) => i);
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1].flatMap((x) => iccU32(s15(x)));
  const grid: number[] = [];
  for (let i = 0; i < 1 << inputs; i += 1) {
    const corner = Array.from({ length: inputs }, (_, c) => (i >> (inputs - 1 - c)) & 1);
    const out = at(corner);
    if (out.length !== outputs) throw new Error('lut8 grid entry');
    grid.push(...out.map((v) => Math.max(0, Math.min(255, Math.round(v)))));
  }
  return [
    ...iccAscii('mft1'), 0, 0, 0, 0, inputs, outputs, 2, 0, ...identity,
    ...Array.from({ length: inputs }, () => ramp).flat(), ...grid, ...Array.from({ length: outputs }, () => ramp).flat(),
  ];
}

/** An ICC version 2.1 display profile for gray (`mntr`, `GRAY`, PCS `XYZ `) with a gamma of 2.2. */
export function grayProfile(): Uint8Array {
  return iccProfile('mntr', 'GRAY', 'XYZ ', [
    ['desc', iccDesc('Example Shop Gray')],
    ['cprt', iccText('No copyright, use freely')],
    ['wtpt', iccWhite()],
    ['kTRC', [...iccAscii('curv'), 0, 0, 0, 0, ...iccU32(1), 0x02, 0x33]],
  ]);
}

/**
 * An ICC version 2.1 output profile for CMYK (`prtr`, `CMYK`, PCS `Lab `) with the tags such a profile needs (`desc`,
 * `cprt`, `wtpt`, `A2B0`, `B2A0`, `gamt`): a coarse model (lightness from the inks, no hue), enough for a valid output
 * intent, not for faithful colour.
 */
export function cmykProfile(): Uint8Array {
  const lightness = ([c, m, y, k]: number[]): number => (1 - k) * (0.3 * (1 - c) + 0.59 * (1 - m) + 0.11 * (1 - y));
  return iccProfile('prtr', 'CMYK', 'Lab ', [
    ['desc', iccDesc('Example Shop CMYK')],
    ['cprt', iccText('No copyright, use freely')],
    ['wtpt', iccWhite()],
    ['A2B0', lut8(4, 3, (corner) => [255 * lightness(corner), 128, 128])],
    ['B2A0', lut8(3, 4, ([l]) => [0, 0, 0, 255 * (1 - l)])],
    ['gamt', lut8(3, 1, () => [0])],
  ]);
}

/** An operator setting a colour given in RGB, written in `space` (`rg`/`RG`, `g`/`G`, `k`/`K`, or CalGray `/CalG`). */
function colourOp(space: 'rgb' | 'gray' | 'cmyk' | 'calibrated', r: number, g: number, b: number, stroke: boolean): string {
  const n = (x: number): string => String(Math.round(x * 1000) / 1000);
  if (space === 'calibrated') return `/CalG ${stroke ? 'CS' : 'cs'} ${n(0.299 * r + 0.587 * g + 0.114 * b)} ${stroke ? 'SC' : 'sc'}`;
  if (space === 'gray') return `${n(0.299 * r + 0.587 * g + 0.114 * b)} ${stroke ? 'G' : 'g'}`;
  if (space === 'cmyk') return `${n(1 - r)} ${n(1 - g)} ${n(1 - b)} 0 ${stroke ? 'K' : 'k'}`;
  return `${r} ${g} ${b} ${stroke ? 'RG' : 'rg'}`;
}

// ---- the block-letter font ----

/** Glyphs of 5 by 7 cells, top row first: `#` is filled. */
const GLYPHS: Record<string, string> = {
  A: '.###. #...# #...# ##### #...# #...# #...#',
  B: '####. #...# #...# ####. #...# #...# ####.',
  C: '.###. #...# #.... #.... #.... #...# .###.',
  D: '####. #...# #...# #...# #...# #...# ####.',
  E: '##### #.... #.... ####. #.... #.... #####',
  F: '##### #.... #.... ####. #.... #.... #....',
  G: '.###. #...# #.... #.### #...# #...# .####',
  H: '#...# #...# #...# ##### #...# #...# #...#',
  I: '.###. ..#.. ..#.. ..#.. ..#.. ..#.. .###.',
  J: '..### ...#. ...#. ...#. ...#. #..#. .##..',
  K: '#...# #..#. #.#.. ##... #.#.. #..#. #...#',
  L: '#.... #.... #.... #.... #.... #.... #####',
  M: '#...# ##.## #.#.# #.#.# #...# #...# #...#',
  N: '#...# #...# ##..# #.#.# #..## #...# #...#',
  O: '.###. #...# #...# #...# #...# #...# .###.',
  P: '####. #...# #...# ####. #.... #.... #....',
  Q: '.###. #...# #...# #...# #.#.# #..#. .##.#',
  R: '####. #...# #...# ####. #.#.. #..#. #...#',
  S: '.#### #.... #.... .###. ....# ....# ####.',
  T: '##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..',
  U: '#...# #...# #...# #...# #...# #...# .###.',
  V: '#...# #...# #...# #...# #...# .#.#. ..#..',
  W: '#...# #...# #...# #.#.# #.#.# #.#.# .#.#.',
  X: '#...# #...# .#.#. ..#.. .#.#. #...# #...#',
  Y: '#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..',
  Z: '##### ....# ...#. ..#.. .#... #.... #####',
  '0': '.###. #...# #..## #.#.# ##..# #...# .###.',
  '1': '..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.',
  '2': '.###. #...# ....# ...#. ..#.. .#... #####',
  '3': '##### ...#. ..#.. ...#. ....# #...# .###.',
  '4': '...#. ..##. .#.#. #..#. ##### ...#. ...#.',
  '5': '##### #.... ####. ....# ....# #...# .###.',
  '6': '..##. .#... #.... ####. #...# #...# .###.',
  '7': '##### ....# ...#. ..#.. .#... .#... .#...',
  '8': '.###. #...# #...# .###. #...# #...# .###.',
  '9': '.###. #...# #...# .#### ....# ...#. .##..',
  '-': '..... ..... ..... ##### ..... ..... .....',
  '.': '..... ..... ..... ..... ..... .##.. .##..',
  ' ': '..... ..... ..... ..... ..... ..... .....',
};

const GLYPH_NAMES: Record<string, string> = { ' ': 'space', '-': 'hyphen', '.': 'period', '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four', '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine' };
const glyphName = (c: string): string => GLYPH_NAMES[c] ?? c;

/** A glyph's drawing: its width (600 units), then each run of filled cells in a row as one rectangle. */
function glyphProc(rows: string): string {
  const out = ['600 0 d0'];
  rows.split(' ').forEach((row, r) => {
    let c = 0;
    while (c < 5) {
      if (row[c] !== '#') {
        c += 1;
        continue;
      }
      let e = c;
      while (e < 5 && row[e] === '#') e += 1;
      out.push(`${c * 100} ${(6 - r) * 100} ${(e - c) * 100} 100 re`);
      c = e;
    }
  });
  if (out.length > 1) out.push('f');
  return `${out.join('\n')}\n`;
}

/** The text in the font's characters: upper case, anything else a space. */
export const blockText = (s: string): string => [...s.toUpperCase()].map((c) => (GLYPHS[c] === undefined ? ' ' : c)).join('');

// ---- the document ----

export interface PdfaInvoiceOptions {
  /** The heading drawn on each page (block letters). */
  title?: string;
  /** How many pages. Default 1. */
  pages?: number;
  /** `pdfaid:part`; null leaves the PDF/A identification out. Default `'2'`. */
  part?: string | null;
  /** `pdfaid:conformance`; null leaves it out. Default `'B'`. */
  conformance?: string | null;
  /** Also claim PDF/UA-1 (`pdfuaid:part 1`). */
  pdfua?: boolean;
  /** The whole XMP packet instead; null: no `/Metadata`. */
  xmp?: string | null;
  /** The catalog's `/OutputIntents` instead of the default one (object 6); `''` leaves it out. */
  outputIntents?: string;
  /** The output intent's `/S`. Default `GTS_PDFA1`. */
  subtype?: string;
  /** Its `/OutputConditionIdentifier`; null leaves it out. Default `sRGB IEC61966-2.1`. */
  condition?: string | null;
  /** The ICC profile (decoded). Default `rgbProfile()`. */
  profile?: Uint8Array;
  /** Write the profile without compression. */
  plainProfile?: boolean;
  /** Object 7 as written (its dictionary entries and data), instead of the profile. */
  profileObject?: { dict: string; stream: Uint8Array | string };
  /** The output intent's `/DestOutputProfile`. Default `7 0 R`. */
  destOutputProfile?: string;
  /** The header's version. Default `1.7`. */
  version?: string;
  /** Extra entries of the catalog (`/Lang (en-GB)`, `/Version /2.0`). */
  catalog?: string;
  /** Extra entries of the first page's resources. */
  resources?: string;
  /**
   * The colour space the page draws in and its output intent's profile is for (`/N`). Default `'rgb'`. `'calibrated'`:
   * the page draws in a CalGray space of its resources (`/CalG`) and the catalog has no `/OutputIntents` unless
   * `outputIntents` says (a PDF/A file may use no device colour without an output intent, the initial black included).
   */
  space?: 'rgb' | 'gray' | 'cmyk' | 'calibrated';
  /** Further entries of the first page's `/ColorSpace` (with `space: 'calibrated'`, after `/CalG`). */
  colourSpaces?: string;
  /** Further objects (numbers 50 to 99: 10 to 47 are the glyphs). */
  objects?: PdfObject[];
}

/**
 * The PDF/A extension schema that describes the PDF/UA identification schema (`pdfuaid`, with its `part`). PDF/A-2
 * allows XMP properties outside its predefined schemas only when an extension schema in the packet describes them,
 * so a file that claims both PDF/A-2 and PDF/UA-1 carries this. It names the PDF/UA namespace as text only: it binds
 * no prefix to it and makes no claim.
 */
export const PDFUA_EXTENSION_SCHEMA =
  '<rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">' +
  '<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource">' +
  '<pdfaSchema:schema>PDF/UA Universal Accessibility Schema</pdfaSchema:schema>' +
  '<pdfaSchema:namespaceURI>http://www.aiim.org/pdfua/ns/id/</pdfaSchema:namespaceURI>' +
  '<pdfaSchema:prefix>pdfuaid</pdfaSchema:prefix>' +
  '<pdfaSchema:property><rdf:Seq><rdf:li rdf:parseType="Resource">' +
  '<pdfaProperty:name>part</pdfaProperty:name>' +
  '<pdfaProperty:valueType>Integer</pdfaProperty:valueType>' +
  '<pdfaProperty:category>internal</pdfaProperty:category>' +
  '<pdfaProperty:description>Indicates which part of ISO 14289 the file conforms to</pdfaProperty:description>' +
  '</rdf:li></rdf:Seq></pdfaSchema:property>' +
  '</rdf:li></rdf:Bag></pdfaExtension:schemas>' +
  '</rdf:Description>\n';

/**
 * The XMP packet of an invoice: the PDF/A identification as given, PDF/UA if asked (with the extension schema that
 * PDF/A-2 needs for it), and the format.
 */
export function invoiceXmpPdfa(part: string | null, conformance: string | null, pdfua = false): string {
  const id =
    part === null
      ? ''
      : `<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"><pdfaid:part>${part}</pdfaid:part>${conformance === null ? '' : `<pdfaid:conformance>${conformance}</pdfaid:conformance>`}</rdf:Description>\n`;
  const ua = pdfua ? `${PDFUA_EXTENSION_SCHEMA}<rdf:Description rdf:about="" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"><pdfuaid:part>1</pdfuaid:part></rdf:Description>\n` : '';
  return (
    '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n' +
    id +
    ua +
    '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:format>application/pdf</dc:format></rdf:Description>\n' +
    '</rdf:RDF>\n</x:xmpmeta>\n<?xpacket end="w"?>'
  );
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * A made-up shop's invoice that claims PDF/A-2 (conformance B by default). Objects: 1 the catalog, 2 the page tree,
 * 3 the font, 5 the XMP packet, 6 the output intent, 7 its ICC profile, 10 on the glyphs; page `i` is object
 * 100 + 2i and its content 101 + 2i.
 */
export function pdfaInvoice(o: PdfaInvoiceOptions = {}): Uint8Array {
  const pages = o.pages ?? 1;
  const title = blockText(o.title ?? 'Example Shop invoice');
  const objects: PdfObject[] = [];
  const chars = Object.keys(GLYPHS);
  const procs = chars.map((c, i) => ({ c, num: 10 + i }));
  const codes = new Map(chars.map((c) => [c.charCodeAt(0), c]));
  const first = 32;
  const last = 90;
  const widths: number[] = [];
  for (let code = first; code <= last; code += 1) widths.push(codes.has(code) ? 600 : 0);
  const differences: string[] = [];
  let run = -2;
  for (const code of [...codes.keys()].sort((a, b) => a - b)) {
    if (code !== run + 1) differences.push(String(code));
    differences.push(`/${glyphName(codes.get(code)!)}`);
    run = code;
  }
  objects.push({
    num: 3,
    body:
      `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 500 700] /FontMatrix [0.001 0 0 0.001 0 0] ` +
      `/CharProcs << ${procs.map((p) => `/${glyphName(p.c)} ${p.num} 0 R`).join(' ')} >> ` +
      `/Encoding << /Type /Encoding /Differences [${differences.join(' ')}] >> /FirstChar ${first} /LastChar ${last} /Widths [${widths.join(' ')}] /Resources << >> >>`,
  });
  for (const p of procs) objects.push({ num: p.num, dict: '', stream: glyphProc(GLYPHS[p.c]!) });

  const xmp = o.xmp === undefined ? invoiceXmpPdfa(o.part === undefined ? '2' : o.part, o.conformance === undefined ? 'B' : o.conformance, o.pdfua) : o.xmp;
  if (xmp !== null) objects.push({ num: 5, dict: '/Type /Metadata /Subtype /XML', stream: utf8(xmp) });
  const space = o.space ?? 'rgb';
  // The intent object, written for 'calibrated' too (unused unless `outputIntents` names it), is an RGB one then.
  const intentSpace = space === 'calibrated' ? 'rgb' : space;
  const condition = o.condition === undefined ? (intentSpace === 'rgb' ? 'sRGB IEC61966-2.1' : intentSpace === 'gray' ? 'Example Shop Gray' : 'Example Shop CMYK') : o.condition;
  objects.push({ num: 6, body: `<< /Type /OutputIntent /S /${o.subtype ?? 'GTS_PDFA1'}${condition === null ? '' : ` /OutputConditionIdentifier (${condition}) /Info (${condition})`} /DestOutputProfile ${o.destOutputProfile ?? '7 0 R'} >>` });
  const profile = o.profile ?? (intentSpace === 'rgb' ? rgbProfile() : intentSpace === 'gray' ? grayProfile() : cmykProfile());
  const n = intentSpace === 'rgb' ? 3 : intentSpace === 'gray' ? 1 : 4;
  objects.push(o.profileObject ? { num: 7, ...o.profileObject } : o.plainProfile ? { num: 7, dict: `/N ${n}`, stream: profile } : { num: 7, dict: `/N ${n} /Filter /FlateDecode`, stream: flate(profile) });

  const intents = o.outputIntents === undefined ? (space === 'calibrated' ? '' : '/OutputIntents [6 0 R]') : o.outputIntents === '' ? '' : `/OutputIntents ${o.outputIntents}`;
  objects.push({ num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${xmp === null ? '' : '/Metadata 5 0 R'} ${intents} ${o.catalog ?? ''} >>` });
  const kids = Array.from({ length: pages }, (_, i) => `${100 + 2 * i} 0 R`);
  objects.push({ num: 2, body: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>` });
  const calG = space === 'calibrated' ? '/CalG [/CalGray << /WhitePoint [0.9505 1 1.089] /Gamma 2.2 >>]' : '';
  for (let i = 0; i < pages; i += 1) {
    const more = i === 0 ? (o.colourSpaces ?? '') : '';
    const spaces = calG || more ? `/ColorSpace << ${calG} ${more} >>` : '';
    const content = [
      colourOp(space, 0.16, 0.32, 0.55, false),
      '40 770 515 40 re f',
      colourOp(space, 0.92, 0.93, 0.95, false),
      '40 560 515 150 re f',
      `${colourOp(space, 0.2, 0.2, 0.2, true)} 1.5 w`,
      '40 540 m 555 540 l S',
      colourOp(space, 1, 1, 1, false),
      `BT /F1 16 Tf 56 782 Td (${title}) Tj ET`,
      colourOp(space, 0.1, 0.1, 0.1, false),
      `BT /F1 10 Tf 56 690 Td (${blockText(`Page ${i + 1} of ${pages}`)}) Tj ET`,
      `BT /F1 10 Tf 56 660 Td (${blockText('Thank you for your order.')}) Tj ET`,
      '',
    ].join('\n');
    objects.push({ num: 100 + 2 * i, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R >> ${spaces} ${i === 0 ? (o.resources ?? '') : ''} >> /Contents ${101 + 2 * i} 0 R >>` });
    objects.push({ num: 101 + 2 * i, dict: '', stream: content });
  }
  objects.push(...(o.objects ?? []));
  objects.sort((a, b) => a.num - b.num);
  const id = Buffer.from(`${title}/${pages}`).toString('hex').padEnd(32, '0').slice(0, 32);
  return buildPdf({ objects, version: o.version, trailer: `/ID [<${id}> <${id}>]` });
}

/**
 * A made-up shop's price list that claims PDF/A-2b (as `pdfaInvoice`): its page's resources list `rows` small objects
 * (numbers 1000 on), and its output intent (object 8, with the usual profile and condition) refers `references` times
 * to the last of them, so that what the intent refers to is also what the page reaches.
 */
export function pdfaPriceList(rows: number, references: number): Uint8Array {
  const list = Array.from({ length: rows }, (_, k) => ({ num: 1000 + k, body: `<< /Item ${k + 1} /Price ${(k % 97) + 1} >>` }));
  const last = `${1000 + rows - 1} 0 R`;
  const intent = {
    num: 8,
    body: `<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) /DestOutputProfile 7 0 R /Notes [${Array.from({ length: references }, () => last).join(' ')}] >>`,
  };
  return pdfaInvoice({
    title: 'Example Shop price list',
    outputIntents: '[8 0 R]',
    resources: `/Rows [${list.map((r) => `${r.num} 0 R`).join(' ')}]`,
    objects: [intent, ...list],
  });
}
