// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files whose embedded invoice XML is attached by an incremental update that rewrites the catalog, as some
// invoice toolkits write them: the document is saved first, then an update adds the catalog's /Names and /AF
// (and often a new /Metadata). Each case is one such file, or a file that differs from one in a single point.

import { appendUpdate, buildPdf, flate, lastStartxref, latin1, text, type PdfObject } from './build.ts';
import { INVOICE_XML, invoiceXmp } from './attachments.ts';

export const NAME = 'factur-x.xml';
const XML = new Uint8Array(Buffer.from(INVOICE_XML, 'utf8'));

/** The catalog's entries before any attachment. */
const CATALOG = '/Type /Catalog /Pages 2 0 R';
/** What the update adds: the name tree (object 10) and /AF (object 11). */
export const ATTACHED = '/Names << /EmbeddedFiles 10 0 R >> /AF 11 0 R';

/** A catalog with `extra` entries after /Type and /Pages. */
export const catalog = (extra = ''): string => `<< ${CATALOG}${extra ? ` ${extra}` : ''} >>`;

/** The page tree (2) and its one page (3). */
const PAGES: PdfObject[] = [
  { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
  { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' },
];

/** The name tree (10), /AF (11), the file specification (20) and the embedded file stream (21). */
const ATTACHMENT: PdfObject[] = [
  { num: 10, body: `<< /Names [{{${NAME}}} 20 0 R] >>` },
  { num: 11, body: '[20 0 R]' },
  { num: 20, body: `<< /Type /Filespec /F {{${NAME}}} /UF {{${NAME}}} /AFRelationship /Data /Desc {{attachment}} /EF << /F 21 0 R /UF 21 0 R >> >>` },
  { num: 21, dict: `/Type /EmbeddedFile /Subtype /text#2Fxml /Params << /Size ${XML.length} >> /Filter /FlateDecode`, stream: flate(XML) },
];

/** The catalog's /Names given by reference. */
const NAMES: PdfObject = { num: 9, body: '<< /EmbeddedFiles 10 0 R >>' };

/** An XMP stream: with the Factur-X declaration, or (`plain`) with the PDF/A identification only. */
const xmpObject = (num: number, plain = false): PdfObject => ({
  num,
  dict: '/Type /Metadata /Subtype /XML',
  stream: new Uint8Array(Buffer.from(plain ? invoiceXmp({ ns: null }) : invoiceXmp(), 'utf8')),
});

export interface UpdateCase {
  name: string;
  bytes: () => Uint8Array;
  /** What `complete` is with the rule for an update that rewrites the catalog. */
  complete: boolean;
  /** The same document written in one revision: its files, metadata and inspection (but for `structure`) are expected. */
  single: () => Uint8Array;
  /** The structure the inspection reports, where it differs from the file written in one revision. */
  structure: { revisions: number; shadowedObjects: number; xrefStreams?: boolean; objectStreams?: boolean };
}

/** The document in one revision, with `extra` catalog entries and `objects`. */
export const single = (extra = '', objects: PdfObject[] = [], xref: 'table' | 'stream' = 'table'): Uint8Array =>
  buildPdf({ objects: [{ num: 1, body: catalog(extra ? `${extra} ${ATTACHED}` : ATTACHED) }, ...PAGES, ...ATTACHMENT, ...objects], xref });

interface Shape {
  /** The catalog of the first revision, and of each revision before the last (oldest first). */
  older?: string[];
  /** The catalog the last update writes. Default: `catalog(ATTACHED)`. */
  newest?: string;
  /** Further objects of the first revision, and of the last update. */
  first?: PdfObject[];
  last?: PdfObject[];
  xref?: 'table' | 'stream';
}

/** A document saved first, then updated: every revision rewrites the catalog, the last one adds the attachment. */
export function updated(s: Shape = {}): Uint8Array {
  const older = s.older ?? [catalog()];
  const xref = s.xref ?? 'table';
  let bytes = buildPdf({ objects: [{ num: 1, body: older[0] }, ...PAGES, ...(s.first ?? [])], xref });
  for (const body of older.slice(1)) bytes = appendUpdate(bytes, { objects: [{ num: 1, body }], xref });
  return appendUpdate(bytes, { objects: [{ num: 1, body: s.newest ?? catalog(ATTACHED) }, ...ATTACHMENT, ...(s.last ?? [])], xref });
}

/** `bytes` with an update that only lists object `num` again, at the offset of its `nth` definition (0 the first). */
export function relist(bytes: Uint8Array, num: number, nth: number): Uint8Array {
  const t = text(bytes);
  let at = -1;
  for (let i = 0; i <= nth; i += 1) at = t.indexOf(`\n${num} 0 obj\n`, at + 1);
  if (at < 0) throw new Error(`definition ${nth} of ${num} not found`);
  const size = Number([...t.matchAll(/\/Size (\d+)/g)].at(-1)![1]);
  const section = `xref\n${num} 1\n${String(at + 1).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root 1 0 R /Prev ${lastStartxref(bytes)} >>\nstartxref\n${bytes.length}\n%%EOF\n`;
  return new Uint8Array(Buffer.concat([bytes, latin1(section)]));
}

/** `count` numbers in an array, as the value of a catalog entry. */
const numbers = (count: number): string => `/Extra [${Array.from({ length: count }, () => '0').join(' ')}]`;

/** `count` further catalog entries with a number each (with /Type and /Pages, `count + 2` keys are compared). */
const keys = (count: number): string => Array.from({ length: count }, (_, i) => `/K${i} 0`).join(' ');

const same = (n: number): string[] => Array.from({ length: n }, () => catalog());

/** A catalog entry whose value is a dictionary of `count` numbers (with /Type, /Pages and the entry, `count + 3` values). */
const nested = (count: number): string => `/Extra << ${Array.from({ length: count }, (_, i) => `/N${i} 0`).join(' ')} >>`;

/** A string of `count` bytes written as hex, as the value of a catalog entry. */
const hex = (count: number): string => `/Extra <${'41'.repeat(count)}>`;

/**
 * The accepted file with one more update, a table that lists one new object. `trailer` is added to its trailer, and
 * `body` is written before the table.
 */
function further(trailer: string, body = ''): Uint8Array {
  const bytes = updated();
  const num = 40;
  const object = latin1(`${num} 0 obj\nnull\nendobj\n${body}`);
  const table = bytes.length + object.length;
  const section = `xref\n${num} 1\n${String(bytes.length).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${num + 1} /Root 1 0 R /Prev ${lastStartxref(bytes)}${trailer} >>\nstartxref\n${table}\n%%EOF\n`;
  return new Uint8Array(Buffer.concat([bytes, object, latin1(section)]));
}

/** The update alone: complete (the control for the three files below). */
export const furtherUpdate = (): Uint8Array => further('');

/** The update's trailer names the table before it as its cross-reference stream (/XRefStm). */
export const namesTable = (): Uint8Array => further(` /XRefStm ${lastStartxref(updated())}`);

/** A trailer dictionary that belongs to no section, in the body of the update, with /XRefStm naming a table. */
export const strayTrailer = (): Uint8Array => further('', `trailer\n<< /Size 41 /Root 1 0 R /XRefStm ${lastStartxref(updated())} >>\n`);

/** The accepted file whose update also writes a cross-reference stream object that no section of the chain names. */
export const orphanStream = (): Uint8Array =>
  updated({ last: [{ num: 30, dict: '/Type /XRef /Size 31 /W [1 4 2] /Index [0 1]', stream: new Uint8Array([0, 0, 0, 0, 0, 255, 255]) }] });

/**
 * The accepted file with one more update that changes no object and is written as a hybrid-reference section: a
 * table with an /XRefStm naming a cross-reference stream, which lists itself.
 */
export function hybridUpdated(): Uint8Array {
  const bytes = updated();
  const num = 40;
  const at = bytes.length;
  const row = Buffer.alloc(7);
  row[0] = 1;
  row.writeUInt32BE(at, 1);
  const stream = flate(new Uint8Array(row));
  const head = `${num} 0 obj\n<< /Type /XRef /Size ${num + 1} /W [1 4 2] /Index [${num} 1] /Filter /FlateDecode /Length ${stream.length} >>\nstream\n`;
  const object = Buffer.concat([latin1(head), stream, latin1('\nendstream\nendobj\n')]);
  const table = at + object.length;
  const section = `xref\n${num} 1\n${String(at).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${num + 1} /Root 1 0 R /Prev ${lastStartxref(bytes)} /XRefStm ${at} >>\nstartxref\n${table}\n%%EOF\n`;
  return new Uint8Array(Buffer.concat([bytes, object, latin1(section)]));
}

/** Files in the accepted form: complete. */
export const ACCEPTED: UpdateCase[] = [
  {
    name: 'a nested dictionary that takes the values compared to 4096',
    bytes: () => updated({ older: [catalog(nested(4093))], newest: catalog(`${nested(4093)} ${ATTACHED}`) }),
    complete: true,
    single: () => single(nested(4093)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: '4096 keys compared',
    bytes: () => updated({ older: [catalog(keys(4094))], newest: catalog(`${keys(4094)} ${ATTACHED}`) }),
    complete: true,
    single: () => single(keys(4094)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'strings written in 65536 bytes compared',
    bytes: () => updated({ older: [catalog(hex(16384))], newest: catalog(`${hex(16384)} ${ATTACHED}`) }),
    complete: true,
    single: () => single(hex(16384)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'the update adds /Names and /AF to the catalog',
    bytes: () => updated(),
    complete: true,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'the update also changes /Metadata',
    bytes: () => updated({ older: [catalog('/Metadata 12 0 R')], first: [xmpObject(12, true)], newest: catalog(`/Metadata 13 0 R ${ATTACHED}`), last: [xmpObject(13)] }),
    complete: true,
    single: () => single('/Metadata 13 0 R', [xmpObject(13)]),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'the update leaves out /Metadata the older catalog has',
    bytes: () => updated({ older: [catalog('/Metadata 12 0 R')], first: [xmpObject(12, true)] }),
    complete: true,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: '8 definitions of the catalog: updates that rewrite it as it was, or change only /Metadata',
    bytes: () => {
      const older = [catalog('/Metadata 30 0 R'), catalog('/Metadata 30 0 R'), catalog('/Metadata 31 0 R'), catalog('/Metadata 31 0 R'), catalog('/Metadata 32 0 R'), catalog(), catalog('/Metadata 33 0 R')];
      return updated({ older, first: [30, 31, 32, 33].map((n) => xmpObject(n, true)), newest: catalog(`/Metadata 34 0 R ${ATTACHED}`), last: [xmpObject(34)] });
    },
    complete: true,
    single: () => single('/Metadata 34 0 R', [30, 31, 32, 33].map((n) => xmpObject(n, true)).concat(xmpObject(34))),
    structure: { revisions: 8, shadowedObjects: 7 },
  },
  {
    name: 'another key, the same in both',
    bytes: () => updated({ older: [catalog('/Lang (en)')], newest: catalog(`/Lang (en) ${ATTACHED}`) }),
    complete: true,
    single: () => single('/Lang (en)'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a string written as hex in one and literal in the other, the same bytes',
    bytes: () => updated({ older: [catalog('/Lang <656E>')], newest: catalog(`/Lang (en) ${ATTACHED}`) }),
    complete: true,
    single: () => single('/Lang (en)'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'keys in another order, nested values equal',
    bytes: () => updated({ older: [catalog('/ViewerPreferences << /DisplayDocTitle true /Direction /L2R >> /PageLayout /SinglePage')], newest: catalog(`/PageLayout /SinglePage ${ATTACHED} /ViewerPreferences << /DisplayDocTitle true /Direction /L2R >>`) }),
    complete: true,
    single: () => single('/PageLayout /SinglePage /ViewerPreferences << /DisplayDocTitle true /Direction /L2R >>'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog of 4 096 values compared (the cap)',
    // /Type, /Pages, /Extra and 4 093 numbers.
    bytes: () => updated({ older: [catalog(numbers(4093))], newest: catalog(`${numbers(4093)} ${ATTACHED}`) }),
    complete: true,
    single: () => single(numbers(4093)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'two older catalogs of 4 096 values compared together',
    bytes: () => updated({ older: [catalog(numbers(2045)), catalog(numbers(2045))], newest: catalog(`${numbers(2045)} ${ATTACHED}`) }),
    complete: true,
    single: () => single(numbers(2045)),
    structure: { revisions: 3, shadowedObjects: 2 },
  },
];

/** Files that differ from one in the accepted form in one point: not complete, as before. */
export const REFUSED: UpdateCase[] = [
  {
    name: 'written with cross-reference streams',
    bytes: () => updated({ xref: 'stream' }),
    complete: false,
    single: () => single('', [], 'stream'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'the update alone written with a cross-reference stream',
    bytes: () => appendUpdate(buildPdf({ objects: [{ num: 1, body: catalog() }, ...PAGES] }), { objects: [{ num: 1, body: catalog(ATTACHED) }, ...ATTACHMENT], xref: 'stream' }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1, xrefStreams: true },
  },
  {
    name: 'a nested dictionary that takes the values compared to 4097',
    bytes: () => updated({ older: [catalog(nested(4094))], newest: catalog(`${nested(4094)} ${ATTACHED}`) }),
    complete: false,
    single: () => single(nested(4094)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'strings written in 98304 bytes compared, most of them in the older catalog',
    bytes: () => updated({ older: [catalog(hex(32768))], newest: catalog(`/Extra (${'A'.repeat(32768)}) ${ATTACHED}`) }),
    complete: false,
    single: () => single(hex(32768)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an array one item longer in the catalog in force',
    bytes: () => updated({ older: [catalog('/Extra [1]')], newest: catalog(`/Extra [1 2] ${ATTACHED}`) }),
    complete: false,
    single: () => single('/Extra [1 2]'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an array one item longer in the older catalog',
    bytes: () => updated({ older: [catalog('/Extra [1 2]')], newest: catalog(`/Extra [1] ${ATTACHED}`) }),
    complete: false,
    single: () => single('/Extra [1]'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a nested dictionary with one more key in the catalog in force',
    bytes: () => updated({ older: [catalog('/Extra << /A 1 >>')], newest: catalog(`/Extra << /A 1 /B 2 >> ${ATTACHED}`) }),
    complete: false,
    single: () => single('/Extra << /A 1 /B 2 >>'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: '4097 keys compared',
    bytes: () => updated({ older: [catalog(keys(4095))], newest: catalog(`${keys(4095)} ${ATTACHED}`) }),
    complete: false,
    single: () => single(keys(4095)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'strings written in 65538 bytes compared',
    bytes: () => updated({ older: [catalog(hex(16384) + ' /More (a)')], newest: catalog(`${hex(16384)} /More (a) ${ATTACHED}`) }),
    complete: false,
    single: () => single(hex(16384) + ' /More (a)'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: '9 definitions of the catalog',
    bytes: () => updated({ older: same(8) }),
    complete: false,
    single: () => single(),
    structure: { revisions: 9, shadowedObjects: 8 },
  },
  {
    name: 'the definition in force is not the last one in the file (the newest section lists an earlier one)',
    bytes: () => relist(appendUpdate(updated(), { objects: [{ num: 1, body: catalog() }] }), 1, 1),
    complete: false,
    single: () => single(),
    structure: { revisions: 4, shadowedObjects: 2 },
  },
  {
    name: 'an older catalog that is a stream',
    bytes: () => {
      const bytes = buildPdf({ objects: [{ num: 1, dict: CATALOG, stream: '' }, ...PAGES] });
      return appendUpdate(bytes, { objects: [{ num: 1, body: catalog(`/Length 0 ${ATTACHED}`) }, ...ATTACHMENT] });
    },
    complete: false,
    single: () => single('/Length 0'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'the same with an older catalog that is a dictionary (control)',
    bytes: () => updated({ older: [catalog('/Length 0')], newest: catalog(`/Length 0 ${ATTACHED}`) }),
    complete: true,
    single: () => single('/Length 0'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog in an object stream',
    bytes: () => {
      const bytes = buildPdf({ objects: PAGES, objectStreams: [{ num: 50, members: [{ num: 1, body: catalog() }] }], xref: 'stream' });
      return appendUpdate(bytes, { objects: [{ num: 1, body: catalog(ATTACHED) }, ...ATTACHMENT], xref: 'stream' });
    },
    complete: false,
    single: () => single('', [], 'stream'),
    structure: { revisions: 2, shadowedObjects: 1, objectStreams: true },
  },
  {
    name: 'an older catalog under another generation',
    bytes: () => appendUpdate(buildPdf({ objects: [{ num: 1, body: catalog() }, ...PAGES] }), { objects: [{ num: 1, gen: 1, body: catalog(ATTACHED) }, ...ATTACHMENT], trailer: '/Root 1 1 R' }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog listed by an update of its own (control)',
    bytes: () => {
      const bytes = appendUpdate(buildPdf({ objects: [{ num: 1, body: catalog() }, ...PAGES] }), { objects: [{ num: 4, body: '<< >>' }, { num: 1, body: catalog() }] });
      return appendUpdate(bytes, { objects: [{ num: 1, body: catalog(ATTACHED) }, ...ATTACHMENT] });
    },
    complete: true,
    single: () => single('', [{ num: 4, body: '<< >>' }]),
    structure: { revisions: 3, shadowedObjects: 2 },
  },
  {
    name: 'an older catalog at an offset no section lists',
    bytes: () => {
      const bytes = appendUpdate(buildPdf({ objects: [{ num: 1, body: catalog() }, ...PAGES] }), { objects: [{ num: 4, body: '<< >>' }], junk: `1 0 obj\n${catalog()}\nendobj\n` });
      return appendUpdate(bytes, { objects: [{ num: 1, body: catalog(ATTACHED) }, ...ATTACHMENT] });
    },
    complete: false,
    single: () => single('', [{ num: 4, body: '<< >>' }]),
    structure: { revisions: 3, shadowedObjects: 2 },
  },
  {
    name: 'an older catalog with /Names',
    bytes: () => updated({ older: [catalog('/Names << >>')] }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog with /Names of destinations only',
    bytes: () => updated({ older: [catalog('/Names << /Dests << /Names [] >> >>')] }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog with /AF',
    bytes: () => updated({ older: [catalog('/AF []')] }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog with /Names null',
    bytes: () => updated({ older: [catalog('/Names null')] }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog with /AF null',
    bytes: () => updated({ older: [catalog('/AF null')] }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'another /Pages',
    bytes: () => updated({ newest: `<< /Type /Catalog /Pages 5 0 R ${ATTACHED} >>`, last: [{ num: 5, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' }] }),
    complete: false,
    single: () => buildPdf({ objects: [{ num: 1, body: `<< /Type /Catalog /Pages 5 0 R ${ATTACHED} >>` }, ...PAGES, ...ATTACHMENT, { num: 5, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' }] }),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'the same /Pages, with that page tree written again unused (control)',
    bytes: () => updated({ last: [{ num: 5, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' }] }),
    complete: true,
    single: () => single('', [{ num: 5, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' }]),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a key only the older catalog has',
    bytes: () => updated({ older: [catalog('/Lang (en)')] }),
    complete: false,
    single: () => single(),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a key only the newer catalog has',
    bytes: () => updated({ newest: catalog(`/Lang (en) ${ATTACHED}`) }),
    complete: false,
    single: () => single('/Lang (en)'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a key with another value',
    bytes: () => updated({ older: [catalog('/Lang (de)')], newest: catalog(`/Lang (en) ${ATTACHED}`) }),
    complete: false,
    single: () => single('/Lang (en)'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a nested value with another value',
    bytes: () => updated({ older: [catalog('/ViewerPreferences << /DisplayDocTitle false >>')], newest: catalog(`/ViewerPreferences << /DisplayDocTitle true >> ${ATTACHED}`) }),
    complete: false,
    single: () => single('/ViewerPreferences << /DisplayDocTitle true >>'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a name with another value',
    bytes: () => updated({ older: [catalog('/PageLayout /OneColumn')], newest: catalog(`/PageLayout /SinglePage ${ATTACHED}`) }),
    complete: false,
    single: () => single('/PageLayout /SinglePage'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a nested dictionary with its keys in another order',
    bytes: () => updated({ older: [catalog('/ViewerPreferences << /HideMenubar true /HideToolbar true >>')], newest: catalog(`/ViewerPreferences << /HideToolbar true /HideMenubar true >> ${ATTACHED}`) }),
    complete: false,
    single: () => single('/ViewerPreferences << /HideToolbar true /HideMenubar true >>'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a further update that rewrites the /Names dictionary as it was',
    bytes: () => appendUpdate(updated({ newest: catalog('/Names 9 0 R /AF 11 0 R'), last: [NAMES] }), { objects: [NAMES] }),
    complete: false,
    single: () => buildPdf({ objects: [{ num: 1, body: catalog('/Names 9 0 R /AF 11 0 R') }, ...PAGES, ...ATTACHMENT, NAMES] }),
    structure: { revisions: 3, shadowedObjects: 2 },
  },
  {
    name: 'the same with the /Names dictionary written once (control)',
    bytes: () => updated({ newest: catalog('/Names 9 0 R /AF 11 0 R'), last: [NAMES] }),
    complete: true,
    single: () => buildPdf({ objects: [{ num: 1, body: catalog('/Names 9 0 R /AF 11 0 R') }, ...PAGES, ...ATTACHMENT, NAMES] }),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    // The page tree is not read for the description: as with the catalog written once, the report is complete.
    name: 'a further update that rewrites the page tree as it was (as with the catalog written once)',
    bytes: () => appendUpdate(updated(), { objects: PAGES.filter((o) => o.num === 2) }),
    complete: true,
    single: () => single(),
    structure: { revisions: 3, shadowedObjects: 2 },
  },
  {
    name: 'a reference under another generation',
    bytes: () => updated({ older: [catalog('/Extra 4 1 R')], newest: catalog(`/Extra 4 0 R ${ATTACHED}`), first: [{ num: 4, body: '<< >>' }] }),
    complete: false,
    single: () => single('/Extra 4 0 R', [{ num: 4, body: '<< >>' }]),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'a repeated key in the older catalog',
    bytes: () => updated({ older: [catalog('/Lang (en) /Lang (en)')], newest: catalog(`/Lang (en) ${ATTACHED}`) }),
    complete: false,
    single: () => single('/Lang (en)'),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'an older catalog of 4 097 values compared (past the cap)',
    bytes: () => updated({ older: [catalog(numbers(4094))], newest: catalog(`${numbers(4094)} ${ATTACHED}`) }),
    complete: false,
    single: () => single(numbers(4094)),
    structure: { revisions: 2, shadowedObjects: 1 },
  },
  {
    name: 'two older catalogs of 4 098 values compared together (past the cap)',
    bytes: () => updated({ older: [catalog(numbers(2046)), catalog(numbers(2046))], newest: catalog(`${numbers(2046)} ${ATTACHED}`) }),
    complete: false,
    single: () => single(numbers(2046)),
    structure: { revisions: 3, shadowedObjects: 2 },
  },
  ...[
    { what: 'the file specification', num: 20 },
    { what: 'the name-tree node', num: 10 },
    { what: 'the /AF array', num: 11 },
    { what: 'the embedded file stream', num: 21 },
  ].map(({ what, num }): UpdateCase => ({
    name: `a further update that rewrites ${what} as it was`,
    bytes: () => appendUpdate(updated(), { objects: ATTACHMENT.filter((o) => o.num === num) }),
    complete: false,
    single: () => single(),
    structure: { revisions: 3, shadowedObjects: 2 },
  })),
];
