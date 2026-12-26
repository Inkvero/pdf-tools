// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files that a reading repairs, one for each kind of damage, written in code. Some keep a sound last
// cross-reference section (the stamp then writes an ordinary update); the rest are damaged so that readers repair
// them each in its own way (the stamp refuses them), entries that lead elsewhere among them.

import { buildPdf, latin1, text, type BuildOptions, type PdfObject } from './build.ts';

const CONTENT = '0 0 1 rg 72 600 300 120 re f BT /F1 18 Tf 72 760 Td (Page one) Tj ET';
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

/** The catalog, the page tree, one page with a font and its contents (objects 1 to 4, font 6), and `more`. */
function objects(more: PdfObject[] = [], contents: Partial<PdfObject> = {}, catalog = ''): PdfObject[] {
  return [
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R ${catalog} >>` },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R >> >> /Contents 4 0 R >>' },
    { num: 4, dict: '', stream: CONTENT, ...contents },
    { num: 6, body: FONT },
    ...more,
  ];
}

const build = (options: BuildOptions): Uint8Array => buildPdf(options);

/** A stream the page does not use, whose /Length is longer than its data. */
const WRONG_LENGTH: PdfObject = { num: 7, dict: '/Type /Unused', stream: 'some data of a stream', length: 99 };

/** Kinds a reading does not count as repaired, though readers may read them otherwise: listed for the test's own check. */
export const NOT_REPAIRED_BY_READING: ReadonlySet<string> = new Set(['two-definitions-in-one-revision', 'junk-before-header', 'subsection-header-spaces', 'xref-after-space']);

/** One page whose contents stream has a /Length longer than its data: readers end its data in different places. */
export const CONTENTS_LENGTH_WRONG = (): Uint8Array => build({ objects: objects([], { length: 99 }) });

/** Page contents with an indirect /Length (object 8): `right` the length of the data, or 9 more (into `endstream`). */
export const CONTENTS_LENGTH_INDIRECT = (right: boolean): Uint8Array =>
  build({ objects: objects([{ num: 8, body: String(CONTENT.length + (right ? 0 : 9)) }], { length: '8 0 R' }), trailer: '/Extra 8 0 R' });

/** `bytes` with `from` replaced by `to` once (same length, so every offset stays). */
function patch(bytes: Uint8Array, from: string, to: string): Uint8Array {
  if (from.length !== to.length) throw new Error('a patch keeps the length');
  const t = text(bytes);
  const at = t.indexOf(from);
  if (at < 0) throw new Error(`not found: ${from}`);
  return latin1(t.slice(0, at) + to + t.slice(at + from.length));
}

/** `bytes` with every in-use entry of its (one) cross-reference table moved `by` bytes on. */
function shiftEntries(bytes: Uint8Array, by: number): Uint8Array {
  const t = text(bytes);
  const at = t.lastIndexOf('\nxref\n') + 1;
  const end = t.indexOf('trailer', at);
  const table = t.slice(at, end).replace(/^(\d{10}) (\d{5}) n/gm, (_, o: string, g: string) => `${String(Number(o) + by).padStart(10, '0')} ${g} n`);
  return latin1(t.slice(0, at) + table + t.slice(end));
}

/**
 * `bytes` (one plain table) with the table written again as one subsection from 0: `spaces` puts a space before the
 * end of line of the subsection header (`0 9 \n`); `unused` lists those numbers in use at offset 0, where `%PDF-`
 * stands; `afterSpace` puts the `xref` keyword after a space on the line of the `endobj` before it. Every object
 * offset stays, and so does that of `xref`.
 */
function retable(bytes: Uint8Array, { spaces = false, unused = [] as number[], afterSpace = false } = {}): Uint8Array {
  const t = text(bytes);
  const at = t.lastIndexOf('\nxref\n') + 1;
  const end = t.indexOf('trailer', at);
  const offsets = new Map<number, number>();
  let num = 0;
  for (const line of t.slice(at + 5, end).split('\n')) {
    const sub = /^(\d+) (\d+)$/.exec(line);
    if (sub) num = Number(sub[1]);
    else if (/^\d{10} \d{5} [nf]/.test(line)) {
      if (line[17] === 'n') offsets.set(num, Number(line.slice(0, 10)));
      num += 1;
    }
  }
  for (const n of unused) offsets.set(n, 0);
  const size = Math.max(...offsets.keys()) + 1;
  let table = `xref\n0 ${size}${spaces ? ' ' : ''}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n += 1) table += offsets.has(n) ? `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n` : '0000000000 00000 f \n';
  const trailer = t.slice(end).replace(/\/Size \d+/, `/Size ${size}`);
  const before = afterSpace ? `${t.slice(0, at - 1)} ` : t.slice(0, at);
  return latin1(before + table + trailer);
}

/**
 * `t` (one plain table, after the objects) with its table written again from the object headers found, as one
 * subsection from 0: the entry of number `n` whose header starts at `start` leads to `at(n, start)` under generation
 * `gen(n)`; `startxref` follows the table. Bytes may be put into the objects before this: the offsets are found again.
 */
function rewriteTable(t: string, at: (n: number, start: number) => number = (_, start) => start, gen: (n: number) => number = () => 0): Uint8Array {
  const x = t.lastIndexOf('\nxref\n') + 1;
  const body = t.slice(0, x);
  const offsets = new Map<number, number>();
  for (const m of body.matchAll(/(?<=[\r\n ])(\d+) (\d+) obj\b/g)) offsets.set(Number(m[1]), at(Number(m[1]), m.index));
  const size = Math.max(...offsets.keys()) + 1;
  let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n += 1) table += offsets.has(n) ? `${String(offsets.get(n)).padStart(10, '0')} ${String(gen(n)).padStart(5, '0')} n \n` : '0000000000 00000 f \n';
  const trailer = /trailer[\s\S]*?>>/.exec(t.slice(x))![0].replace(/\/Size \d+/, `/Size ${size}`);
  return latin1(`${body}${table}${trailer}\nstartxref\n${x}\n%%EOF\n`);
}

/** The usual file with object 5 (/Info), as text, and `edit` applied to it. */
const withInfo = (edit: (t: string) => string = (t) => t): string => edit(text(build({ objects: objects([{ num: 5, body: '<< /Title (Info) >>' }]), trailer: '/Info 5 0 R' })));

/** Kinds that a reading repairs while the last cross-reference section stays sound: the stamp writes an ordinary update. */
export const SOUND_REPAIR_KINDS = {
  /** A stream whose /Length is not the length of its data (not the page's contents: see below). */
  'stream-length': () => build({ objects: objects([WRONG_LENGTH]), trailer: '/Extra 7 0 R' }),
  /** An object written twice in one revision; the table lists the second. */
  'two-definitions-in-one-revision': () => build({ objects: objects([{ num: 5, body: '<< /Title (First) >>' }, { num: 5, body: '<< /Title (Second) >>' }]), trailer: '/Info 5 0 R' }),
  /** An object no reader can parse (a stray `)` in it), between other objects. */
  'unparsable-object': () => build({ objects: objects([{ num: 5, body: '<< /Title (Info) /Broken 1 ) >>' }]), trailer: '/Info 5 0 R' }),
  /** An object without its `endobj`, followed by further objects. */
  'missing-endobj': () => patch(build({ objects: objects([{ num: 5, body: '<< /Title (Info) >>' }, { num: 7, body: '<< /Unused true >>' }]), trailer: '/Info 5 0 R' }), '<< /Title (Info) >>\nendobj', '<< /Title (Info) >>\n      '),
  /** Bytes between the objects and the table that are no object. */
  'junk-after-objects': () => build({ objects: objects(), junk: 'garbage that is no object 1 2\n' }),
  /** Bytes before `%PDF-`. */
  'junk-before-header': () => build({ objects: objects(), prefix: 'JUNK BEFORE THE HEADER\n' }),
  /** A member of an object stream that no reader can parse, in a file with a cross-reference stream. */
  'object-stream-member-unparsable': () => build({ xref: 'stream', objects: objects(), objectStreams: [{ num: 8, members: [{ num: 5, body: '<< /Title (Info) /Broken 1 ) >>' }] }], trailer: '/Info 5 0 R' }),
  /** An encrypted file (AES-256) with a stream whose /Length is wrong. */
  'encrypted-stream-length': () => build({ objects: objects([WRONG_LENGTH]), trailer: '/Extra 7 0 R', encrypt: { user: '', owner: 'owner' } }),
  /** A cross-reference stream under a 1.4 header, and a stream whose /Length is wrong. */
  'version-1.4-xref-stream': () => build({ version: '1.4', xref: 'stream', objects: objects([WRONG_LENGTH]), trailer: '/Extra 7 0 R' }),
  /**
   * A file written again after its first version (no /Prev): the first version's table, which the chain no longer
   * uses, has a subsection shorter than it says; the new one is sound.
   */
  'damaged-section-replaced': () => {
    const first = text(build({ objects: objects() })).replace(/\nxref\n0 1\n/, '\nxref\n0 3\n');
    const again = text(build({ objects: objects([{ num: 5, body: '<< /Title (Again) >>' }]), trailer: '/Info 5 0 R' }));
    const body = again.slice(again.indexOf('\n1 0 obj') + 1);
    const by = first.length;
    const shifted = body
      .replace(/^(\d{10}) (\d{5}) n/gm, (_, o: string, g: string) => `${String(Number(o) - (again.length - body.length) + by).padStart(10, '0')} ${g} n`)
      .replace(/startxref\n(\d+)/, (_, n: string) => `startxref\n${Number(n) - (again.length - body.length) + by}`);
    return latin1(first + shifted);
  },
  /** Spaces before the end of line of the subsection header (`0 7 \n`), as some producers write it. */
  'subsection-header-spaces': () => retable(build({ objects: objects() }), { spaces: true }),
  /** The `xref` keyword after a space on the line of the `endobj` before it (`endobj xref`). */
  'xref-after-space': () => retable(build({ objects: objects() }), { afterSpace: true }),
  /** In-use entries at offset 0 (`%PDF-`) for numbers that have no object and that nothing refers to. */
  'unused-entries-at-zero': () => retable(build({ objects: objects() }), { unused: [5, 7, 8] }),
  /** The three producer forms together. */
  'producer-forms-together': () => retable(build({ objects: objects() }), { spaces: true, unused: [5, 7, 8], afterSpace: true }),
  /** Every in-use entry one byte early, on the LF directly before its object's header (as some producers write it). */
  'entries-one-byte-early': () => rewriteTable(withInfo(), (_, start) => start - 1),
  /** The same before headers that follow CR LF: every entry on the CR. */
  'entries-early-on-cr-lf': () => rewriteTable(withInfo((t) => t.replace(/\n(\d+ \d+ obj)/g, '\r\n$1')), (_, start) => start - 2),
  /** An XMP metadata stream that cannot be decoded. */
  'metadata-undecodable': () => build({ objects: objects([{ num: 5, dict: '/Type /Metadata /Subtype /XML /Filter /FlateDecode', stream: 'this is not flate data' }], {}, '/Metadata 5 0 R') }),
} satisfies Record<string, () => Uint8Array>;

/** Kinds readers repair each in its own way: the stamp refuses them. */
export const REFUSED_REPAIR_KINDS = {
  /** No `startxref`: no section to attach to. */
  'no-startxref': () => patch(build({ objects: objects() }), 'startxref', 'startxreF'),
  /** The file cut after its table: no trailer. */
  'cut-before-trailer': () => {
    const t = text(build({ objects: objects() }));
    return latin1(t.slice(0, t.lastIndexOf('trailer')));
  },
  /** Every entry of the table leads elsewhere, and nothing else is wrong: readers each repair the table in their own way. */
  'entries-elsewhere': () => shiftEntries(build({ objects: objects([{ num: 5, body: '<< /Title (Info) >>' }]), trailer: '/Info 5 0 R' }), 2),
  /** Entries that lead elsewhere, and an object written twice. */
  'entries-elsewhere-and-two-definitions': () => shiftEntries(build({ objects: objects([{ num: 5, body: '<< /Title (First) >>' }, { num: 5, body: '<< /Title (Second) >>' }]), trailer: '/Info 5 0 R' }), 2),
  /** Entries that lead elsewhere, and an object no reader can parse. */
  'entries-elsewhere-and-unparsable-object': () => shiftEntries(build({ objects: objects([{ num: 5, body: '<< /Title (Info) /Broken 1 ) >>' }]), trailer: '/Info 5 0 R' }), 2),
  /** Entries that lead elsewhere, and a stream whose /Length is wrong. */
  'entries-elsewhere-and-stream-length': () => shiftEntries(build({ objects: objects([WRONG_LENGTH]), trailer: '/Extra 7 0 R' }), 2),
  /** An entry that leads to its object under another generation (the file is otherwise read without repair). */
  'entry-of-another-generation': () => {
    const bytes = build({ objects: objects() });
    const t = text(bytes);
    const at = t.indexOf('obj', t.indexOf('\n4 0 obj')) ;
    const offset = t.lastIndexOf('\n', at) + 1;
    return patch(bytes, `${String(offset).padStart(10, '0')} 00000 n`, `${String(offset).padStart(10, '0')} 00001 n`);
  },
  /** An entry that leads to the header of another object (`0 0 obj` where object 5 was): readers that check the number read null for 5. */
  'entry-leads-to-another-number': () => patch(build({ objects: objects([{ num: 5, body: '<< /Title (Info) >>' }]), trailer: '/Info 5 0 R' }), '\n5 0 obj', '\n0 0 obj'),
  /** An in-use entry at offset 0 for a number nothing defines but the trailer refers to: readers read it as they each repair. */
  'entry-at-zero-for-a-referenced-number': () => retable(build({ objects: objects(), trailer: '/Extra 7 0 R' }), { unused: [7] }),
  /** An in-use entry for a number nothing defines or refers to that leads to the header of another object. */
  'unused-entry-at-another-header': () => {
    const bytes = build({ objects: objects() });
    const t = text(bytes);
    const six = t.indexOf('\n6 0 obj') + 1;
    return patch(retable(bytes, { unused: [7] }), '0000000000 00000 n \ntrailer', `${String(six).padStart(10, '0')} 00000 n \ntrailer`);
  },
  /** Entries that lead elsewhere in a table whose subsection header has spaces before its end of line. */
  'entries-elsewhere-and-subsection-header-spaces': () => retable(shiftEntries(build({ objects: objects([{ num: 5, body: '<< /Title (Info) >>' }]), trailer: '/Info 5 0 R' }), 2), { spaces: true }),
  /** Entries that lead elsewhere in a table whose `xref` follows a space. */
  'entries-elsewhere-and-xref-after-space': () => retable(shiftEntries(build({ objects: objects([{ num: 5, body: '<< /Title (Info) >>' }]), trailer: '/Info 5 0 R' }), 2), { afterSpace: true }),
  /** Every in-use entry two bytes early (onto the `j` of the `endobj` before). */
  'entries-two-bytes-early': () => rewriteTable(withInfo(), (_, start) => start - 2),
  /** An entry one byte early onto a space, not an end of line, before its header. */
  'entry-early-on-a-space': () => rewriteTable(withInfo((t) => t.replace('\n5 0 obj', '\n 5 0 obj')), (n, start) => (n === 5 ? start - 1 : start)),
  /** An entry early onto two ends of line before its header. */
  'entry-early-on-two-ends-of-line': () => rewriteTable(withInfo((t) => t.replace('\n5 0 obj', '\n\n5 0 obj')), (n, start) => (n === 5 ? start - 2 : start)),
  /** An entry on the end of line before a comment that stands before its header. */
  'entry-early-past-a-comment': () => rewriteTable(withInfo((t) => t.replace('\n5 0 obj', '\n%c\n5 0 obj')), (n, start) => (n === 5 ? start - 4 : start)),
  /** An entry on the end of line before the header of another object. */
  'entry-early-to-another-number': () => {
    const t = withInfo();
    const six = t.indexOf('\n6 0 obj') + 1;
    return rewriteTable(t, (n, start) => (n === 5 ? six - 1 : start));
  },
  /** An entry on the end of line before its own header, under another generation. */
  'entry-early-under-another-generation': () => rewriteTable(withInfo(), (n, start) => (n === 5 ? start - 1 : start), (n) => (n === 5 ? 1 : 0)),
  /** Two trailers that name different catalogs, entries leading elsewhere. */
  'entries-elsewhere-and-trailers-disagree': () => {
    const t = text(shiftEntries(build({ objects: objects([{ num: 9, body: '<< /Type /Catalog /Pages 2 0 R >>' }]) }), 2));
    return latin1(`${t}trailer\n<< /Size 10 /Root 9 0 R >>\n`);
  },
  /** A cross-reference stream, found where startxref says, whose entries all lead elsewhere. */
  'stream-entries-elsewhere': () => {
    const t = text(build({ xref: 'stream', objects: objects() }));
    const header = t.indexOf('\n') + 1;
    const moved = `${t.slice(0, header)}%%\n${t.slice(header)}`;
    return latin1(moved.replace(/startxref\n(\d+)/, (_, n: string) => `startxref\n${Number(n) + 3}`));
  },
} satisfies Record<string, () => Uint8Array>;

export type SoundRepairKind = keyof typeof SOUND_REPAIR_KINDS;
export type RefusedRepairKind = keyof typeof REFUSED_REPAIR_KINDS;
