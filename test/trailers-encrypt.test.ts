// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Each trailer key is taken from the newest trailer of the cross-reference chain that has it. When the trailer
// the last `startxref` leads to drops /Encrypt, gives another one, or gives another file identifier than an
// older trailer of an encrypted file, the file is still read (and decrypted) as before, and it is reported as
// repaired. Files whose trailers agree, plain files whose identifier changes, and the trailers a linearizing
// writer leaves (only the first-page trailer has /Encrypt) are not. Every file is made in code.

import { open, type EmbeddedFiles, type Inspection, type Metadata } from '../src/index.ts';
import { appendUpdate, buildPdf, flate, latin1, text, type ObjectStream, type PdfObject } from './support/build.ts';

const NAME = 'invoice.xml';
const XML = '<?xml version="1.0" encoding="UTF-8"?><invoice><id>1</id></invoice>';
const PASSWORDS = { user: '', owner: 'owner' };

/** Catalog, page tree, page, document information, names, name-tree leaf, file specification. */
const CORE: ObjectStream['members'] = [
  { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Names 9 0 R >>' },
  { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
  { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> >>' },
  { num: 4, body: '<< /Title {{Invoice 1}} >>' },
  { num: 9, body: '<< /EmbeddedFiles 10 0 R >>' },
  { num: 10, body: `<< /Names [{{${NAME}}} 20 0 R] >>` },
  { num: 20, body: `<< /Type /Filespec /F {{${NAME}}} /UF {{${NAME}}} /EF << /F 21 0 R >> >>` },
];

/** The embedded file stream (21), always a direct object. */
const FILE: PdfObject = { num: 21, dict: `/Type /EmbeddedFile /Subtype /text#2Fxml /Params << /Size ${XML.length} >> /Filter /FlateDecode`, stream: flate(XML) };

interface Layout {
  /** The objects of CORE in an object stream (50), with a cross-reference stream; a table otherwise. */
  compress?: boolean;
  /** Further trailer entries. */
  trailer?: string;
}

/** The number the test builder gives the encryption dictionary: one past the highest object number. */
const encryptNum = (layout: Layout): number => (layout.compress ? 51 : 22);

/** The base file: one revision, plain or encrypted (AES-256, the one handler the test builder writes). */
function base(encrypted: boolean, layout: Layout = {}): Uint8Array {
  return buildPdf({
    objects: layout.compress ? [FILE] : [...CORE.map((m) => ({ num: m.num, body: m.body })), FILE],
    objectStreams: layout.compress ? [{ num: 50, members: CORE }] : [],
    xref: layout.compress ? 'stream' : 'table',
    trailer: `/Info 4 0 R ${layout.trailer ?? ''}`,
    encrypt: encrypted ? PASSWORDS : undefined,
  });
}

/** The /Encrypt reference and the first /ID string (as hex) the last trailer of an encrypted file gives. */
function keys(bytes: Uint8Array): { encrypt: string; id: string } {
  const all = [...text(bytes).matchAll(/\/Encrypt (\d+ 0 R) \/ID \[<([0-9a-f]+)> <[0-9a-f]+>\]/g)];
  const m = all.at(-1);
  if (!m) throw new Error('no /Encrypt and /ID');
  return { encrypt: m[1], id: m[2] };
}

/** The body of the encryption dictionary object of an encrypted file, as written. */
function encryptionDictionary(bytes: Uint8Array): string {
  const { encrypt } = keys(bytes);
  const m = new RegExp(`\\n${encrypt.split(' ')[0]} 0 obj\\n(<<[\\s\\S]*?>>)\\nendobj`).exec(text(bytes));
  if (!m) throw new Error('no encryption dictionary');
  return m[1];
}

/** `bytes` with an update appended that adds one unrelated object and has the trailer entries `trailer`. */
const update = (bytes: Uint8Array, trailer: string, xref: 'table' | 'stream' = 'table', objects: PdfObject[] = []): Uint8Array =>
  appendUpdate(bytes, { objects: [{ num: 70, body: '<< /Unrelated true >>' }, ...objects], xref, trailer });

/** `/ID` with both strings `first` (written as given). */
const idOf = (first: string): string => `/ID [${first} ${first}]`;

/** Bytes given as hex, as a literal string with every byte an octal escape. */
const literal = (hex: string): string =>
  `(${(hex.match(/../g) ?? []).map((h) => `\\${parseInt(h, 16).toString(8).padStart(3, '0')}`).join('')})`;

interface Report {
  inspection: Inspection;
  files: EmbeddedFiles;
  metadata: Metadata;
}

async function report(bytes: Uint8Array): Promise<Report> {
  const pdf = await open(bytes, { password: '' });
  return { inspection: pdf.inspect(), files: pdf.readEmbeddedFiles(), metadata: pdf.readMetadata() };
}

/** Everything `inspect()` reports but the structure. */
const content = (i: Inspection): Omit<Inspection, 'structure'> => {
  const { structure: _, ...rest } = i;
  return rest;
};

/** Everything read is what `from` gives (the encryption, every count, pages, metadata, the embedded files). */
function expectSameReading(r: Report, b: Report): void {
  expect(content(r.inspection)).toEqual(content(b.inspection));
  expect(r.inspection.pages).toBe(b.inspection.pages);
  expect(r.metadata).toEqual(b.metadata);
  expect(r.files.files).toEqual(b.files.files);
  expect(r.files.complete).toBe(b.files.complete);
}

/** Read as `from` is, and repaired (checked last, so that nothing else differs when it fails). */
async function expectRepaired(bytes: Uint8Array, from: Uint8Array): Promise<void> {
  const r = await report(bytes);
  expectSameReading(r, await report(from));
  expect(r.inspection.structure.repaired).toBe(true);
}

/** Read as `from` is, and not repaired. */
async function expectClean(bytes: Uint8Array, from: Uint8Array): Promise<void> {
  const r = await report(bytes);
  expectSameReading(r, await report(from));
  expect(r.inspection.structure.repaired).toBe(false);
}

describe('the base files', () => {
  for (const compress of [false, true]) {
    it(`encrypted, ${compress ? 'with an object stream' : 'with a table'}: decrypted, one page, one embedded file, metadata`, async () => {
      const r = await report(base(true, { compress }));
      expect(r.inspection.encrypted).toEqual({ revision: 6, userPassword: false });
      expect(r.inspection.structure.repaired).toBe(false);
      expect(r.inspection.pages).toBe(1);
      expect(r.metadata.info.Title).toBe('Invoice 1');
      expect(r.files.files.map((f) => [f.name, f.size, f.xml?.wellFormed])).toEqual([[NAME, XML.length, true]]);
      expect(r.files.complete).toBe(false);
    });
  }
});

describe('the trailer the last startxref leads to disagrees with an older one of an encrypted file: repaired, read as before', () => {
  for (const compress of [false, true]) {
    const layout = { compress };
    const kind = compress ? 'base with an object stream' : 'base with a table';

    for (const xref of ['table', 'stream'] as const) {
      it(`it drops /Encrypt, the update written as a ${xref === 'table' ? 'table' : 'cross-reference stream'} (${kind})`, () => {
        const b = base(true, layout);
        return expectRepaired(update(b, idOf(`<${keys(b).id}>`), xref), b);
      });
    }

    it(`/Encrypt null (${kind})`, () => {
      const b = base(true, layout);
      return expectRepaired(update(b, `/Encrypt null ${idOf(`<${keys(b).id}>`)}`), b);
    });

    it(`it names another encryption dictionary object, with the same entries (${kind})`, () => {
      const b = base(true, layout);
      const dictionary = encryptionDictionary(b);
      return expectRepaired(update(b, `/Encrypt 71 0 R ${idOf(`<${keys(b).id}>`)}`, 'table', [{ num: 71, body: dictionary }]), b);
    });

    it(`it gives the same dictionary directly, the older one by reference (${kind})`, () => {
      const b = base(true, layout);
      return expectRepaired(update(b, `/Encrypt ${encryptionDictionary(b)} ${idOf(`<${keys(b).id}>`)}`), b);
    });

    it(`it drops /ID (${kind})`, () => {
      const b = base(true, layout);
      return expectRepaired(update(b, `/Encrypt ${keys(b).encrypt}`), b);
    });

    it(`it gives another first /ID string (${kind}; revision 6 does not use the identifier, so the file opens)`, () => {
      const b = base(true, layout);
      const other = keys(b).id.replace(/^./, (c) => (c === '0' ? '1' : '0'));
      return expectRepaired(update(b, `/Encrypt ${keys(b).encrypt} ${idOf(`<${other}>`)}`), b);
    });

    it(`it gives an /ID whose first element is not a string (${kind})`, () => {
      const b = base(true, layout);
      return expectRepaired(update(b, `/Encrypt ${keys(b).encrypt} /ID [1 2]`), b);
    });
  }

  it('an update that drops /Encrypt and redefines the catalog, written plain, with a JavaScript open action', async () => {
    const b = base(true);
    const catalog = '<< /Type /Catalog /Pages 2 0 R /Names 9 0 R /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >>';
    const r = await report(update(b, idOf(`<${keys(b).id}>`), 'table', [{ num: 1, body: catalog }]));
    const was = await report(b);
    // Still read as encrypted, with the new catalog in force: its open action is counted.
    expect(r.inspection.encrypted).toEqual({ revision: 6, userPassword: false });
    expect(r.inspection.active).toEqual({ ...was.inspection.active, javascript: 1, openAction: 1 });
    expect(r.inspection.pages).toBe(1);
    expect(r.metadata).toEqual(was.metadata);
    expect(r.files.files).toEqual(was.files.files);
    expect(r.files.complete).toBe(false);
    expect(r.inspection.structure.repaired).toBe(true);
  });
});

describe('trailers that agree: not repaired', () => {
  for (const compress of [false, true]) {
    const layout = { compress };
    const kind = compress ? 'base with an object stream' : 'base with a table';

    it(`an encrypted file with one trailer (${kind})`, () => expectClean(base(true, layout), base(true, layout)));

    for (const xref of ['table', 'stream'] as const) {
      it(`an update that keeps /Encrypt and /ID, written as a ${xref === 'table' ? 'table' : 'cross-reference stream'} (${kind})`, () => {
        const b = base(true, layout);
        const { encrypt, id } = keys(b);
        return expectClean(update(b, `/Encrypt ${encrypt} ${idOf(`<${id}>`)}`, xref), b);
      });
    }

    it(`an update that keeps both, the identifier in upper-case hex (${kind})`, () => {
      const b = base(true, layout);
      const { encrypt, id } = keys(b);
      return expectClean(update(b, `/Encrypt ${encrypt} ${idOf(`<${id.toUpperCase()}>`)}`), b);
    });

    it(`an update that keeps both, the identifier as a literal string (${kind})`, () => {
      const b = base(true, layout);
      const { encrypt, id } = keys(b);
      return expectClean(update(b, `/Encrypt ${encrypt} ${idOf(literal(id))}`), b);
    });

    it(`the older trailer lacks /Encrypt: an update adds it (${kind})`, () => {
      // The base's /Encrypt overwritten with spaces: offsets and lengths stay as they are.
      const b = base(true, layout);
      const { encrypt, id } = keys(b);
      const unmarked = latin1(text(b).replace(`/Encrypt ${encrypt}`, ' '.repeat(`/Encrypt ${encrypt}`.length)));
      return expectClean(update(unmarked, `/Encrypt ${encrypt} ${idOf(`<${id}>`)}`), b);
    });

    it(`the older trailer lacks /ID (${kind})`, () => {
      const encrypt = `${encryptNum(layout)} 0 R`;
      const b = base(true, { ...layout, trailer: `/Encrypt ${encrypt}` });
      expect(text(b)).not.toContain('/ID');
      return expectClean(update(b, `/Encrypt ${encrypt} ${idOf(`<${'ab'.repeat(16)}>`)}`), b);
    });

    it(`a plain file whose update changes /ID (${kind})`, () => {
      const b = base(false, { ...layout, trailer: idOf(`<${'aa'.repeat(16)}>`) });
      return expectClean(update(b, idOf(`<${'bb'.repeat(16)}>`)), b);
    });

    it(`a plain file whose update drops /ID (${kind})`, () => {
      const b = base(false, { ...layout, trailer: idOf(`<${'aa'.repeat(16)}>`) });
      return expectClean(update(b, ''), b);
    });
  }
});

// The file is read as encrypted because its newest trailer says so, and an object stream written plain cannot be
// read then: the file is refused, as it was before.
describe('an update adds /Encrypt to a plain file whose objects are in an object stream', () => {
  for (const xref of ['table', 'stream'] as const) {
    it(`the update is written as a ${xref === 'table' ? 'table' : 'cross-reference stream'}: refused as damaged`, async () => {
      const encrypted = base(true, { compress: true });
      const { encrypt, id } = keys(encrypted);
      const num = Number(encrypt.split(' ')[0]);
      const bytes = update(base(false, { compress: true }), `/Encrypt ${encrypt} ${idOf(`<${id}>`)}`, xref, [
        { num, body: encryptionDictionary(encrypted) },
      ]);
      await expect(open(bytes, { password: '' })).rejects.toMatchObject({ code: 'DAMAGED' });
    });
  }
});

/**
 * The trailers a linearizing writer leaves: a linearization dictionary first, then the first-page section (whose
 * trailer has /Root, /Info, /Encrypt, /ID and /Prev), the objects, and the main section at the end (whose trailer
 * has /Size and /ID only); the last `startxref` leads to the first-page section. Both sections list every object;
 * both are tables, or (`compress`) both cross-reference streams, with CORE in an object stream.
 */
function linearized(encrypted: boolean, compress: boolean): Uint8Array {
  const id = `<${'5a'.repeat(16)}>`;
  const encrypt = encrypted ? `/Encrypt ${encryptNum({ compress })} 0 R ` : '';
  // The objects as the test builder writes them (encrypted or not), without its header and cross-reference section.
  const body = text(buildPdf({
    objects: compress ? [FILE] : [...CORE.map((m) => ({ num: m.num, body: m.body })), FILE],
    objectStreams: compress ? [{ num: 50, members: CORE }] : [],
    xref: 'none',
    encrypt: encrypted ? PASSWORDS : undefined,
  })).replace(/^%PDF-1\.7\n%\xe2\xe3\xcf\xd3\n/, '');
  const head = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const LIN = 90;
  const FIRST = 91;
  const MAIN = 92;
  // One past the highest number listed: the main cross-reference stream, or the linearization dictionary.
  const size = compress ? MAIN + 1 : LIN + 1;

  /** A cross-reference section at `at` listing `offsets` (number to offset) and object 0 as free. */
  const section = (offsets: Map<number, number>, at: number, num: number, trailer: string): string => {
    const nums = [0, ...[...offsets.keys()].sort((a, b) => a - b)];
    if (!compress) {
      let table = `xref\n0 1\n0000000000 65535 f \n`;
      for (const n of nums.slice(1)) table += `${n} 1\n${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`;
      return `${table}trailer\n<< /Size ${size} ${trailer} >>\n`;
    }
    const row = (type: number, second: number, third: number): string =>
      String.fromCharCode(type, (second >>> 24) & 255, (second >>> 16) & 255, (second >>> 8) & 255, second & 255, (third >>> 8) & 255, third & 255);
    const rows = new Map<number, string>([[0, row(0, 0, 65535)], [num, row(1, at, 0)]]);
    for (const n of nums.slice(1)) rows.set(n, row(1, offsets.get(n)!, 0));
    for (const [i, m] of CORE.entries()) rows.set(m.num, row(2, 50, i));
    const listed = [...rows.keys()].sort((a, b) => a - b);
    const data = listed.map((n) => rows.get(n)!).join('');
    const index = listed.map((n) => `${n} 1`).join(' ');
    return `${num} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Index [${index}] ${trailer} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
  };

  // Offsets depend on the lengths of what comes before them: assemble until they no longer change.
  let length = 0;
  let mainAt = 0;
  for (let round = 0; round < 8; round += 1) {
    const lin = `${LIN} 0 obj\n<< /Linearized 1 /L ${length} /H [0 1] /O 3 /E 1 /N 1 /T 1 >>\nendobj\n`;
    const firstAt = head.length + lin.length;
    const offsets = new Map<number, number>([[LIN, head.length]]);
    const firstGuess = section(new Map(), firstAt, FIRST, '');
    // The objects' offsets need the first section's length, which needs the offsets: settled in the loop too.
    const draft = (firstLength: number): Map<number, number> => {
      const out = new Map(offsets);
      for (const m of body.matchAll(/(?<=^|\n)(\d+) 0 obj\n/g)) out.set(Number(m[1]), firstAt + firstLength + m.index);
      return out;
    };
    let firstText = firstGuess;
    for (let inner = 0; inner < 8; inner += 1) {
      const next = section(draft(firstText.length + 'startxref\n0\n%%EOF\n'.length), firstAt, FIRST, `/Root 1 0 R /Info 4 0 R ${encrypt}${idOf(id)} /Prev ${mainAt}`);
      if (next.length === firstText.length) {
        firstText = next;
        break;
      }
      firstText = next;
    }
    const first = `${firstText}startxref\n0\n%%EOF\n`;
    const all = draft(first.length);
    const before = head + lin + first + body;
    const newMainAt = before.length;
    const main = section(all, newMainAt, MAIN, idOf(id));
    const file = `${before}${main}startxref\n${firstAt}\n%%EOF\n`;
    if (file.length === length && newMainAt === mainAt) return latin1(file);
    length = file.length;
    mainAt = newMainAt;
  }
  throw new Error('offsets did not settle');
}

describe('the trailers of a linearized file: only the first-page trailer has /Encrypt, both have /ID: not repaired', () => {
  for (const compress of [false, true]) {
    for (const encrypted of [true, false]) {
      it(`${encrypted ? 'encrypted' : 'not encrypted'}, ${compress ? 'with an object stream and cross-reference streams' : 'with tables'}`, async () => {
        const bytes = linearized(encrypted, compress);
        const r = await report(bytes);
        expect(r.inspection.structure.linearized).toBe(true);
        expect(r.inspection.encrypted).toEqual(encrypted ? { revision: 6, userPassword: false } : null);
        await expectClean(bytes, base(encrypted, { compress }));
      });
    }
  }
});

/** `b` with the /Encrypt entry of its trailer overwritten with spaces (offsets stay as they are). */
function blanked(b: Uint8Array): Uint8Array {
  const { encrypt } = keys(b);
  return latin1(text(b).replace(`/Encrypt ${encrypt}`, ' '.repeat(`/Encrypt ${encrypt}`.length)));
}

/** An update whose trailer gives the encryption dictionary `dictionary` directly, with the identifier `id`. */
const direct = (bytes: Uint8Array, dictionary: string, id: string, objects: PdfObject[] = []): Uint8Array =>
  appendUpdate(bytes, {
    objects: [{ num: 70, body: '<< /Unrelated true >>' }, ...objects],
    trailer: `/Encrypt ${dictionary} ${idOf(`<${id}>`)}`,
  });

/** An update as `update` makes it, with `junk` written between its objects and its cross-reference section. */
const update2 = (bytes: Uint8Array, trailer: string, junk: string): Uint8Array =>
  appendUpdate(bytes, { objects: [{ num: 70, body: '<< /Unrelated true >>' }], trailer, junk });

const STRAY = 'trailer\n<< /Size 99 /Encrypt 98 0 R >>\n';

describe('every trailer dictionary read counts, within fixed limits', () => {
  it('directly written dictionaries agree with each other but not with the older reference: repaired', async () => {
    const b = base(true);
    const dictionary = encryptionDictionary(b);
    const id = keys(b).id;
    const bytes = direct(direct(b, dictionary, id), dictionary, id);
    expect((await report(bytes)).inspection.structure.repaired).toBe(true);
  });

  it('only directly written dictionaries, written alike: not repaired', async () => {
    const b = base(true);
    const dictionary = encryptionDictionary(b);
    const id = keys(b).id;
    const bytes = direct(direct(blanked(b), dictionary, id), dictionary, id);
    const r = await report(bytes);
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.inspection.structure.repaired).toBe(false);
  });

  it('directly written dictionaries with their keys in another order: repaired', async () => {
    const b = base(true);
    const dictionary = encryptionDictionary(b);
    const id = keys(b).id;
    const reordered = dictionary.replace('<< /Filter /Standard /V 5', '<< /V 5 /Filter /Standard');
    expect(reordered).not.toBe(dictionary);
    const bytes = direct(direct(blanked(b), dictionary, id), reordered, id);
    expect((await report(bytes)).inspection.structure.repaired).toBe(true);
  });

  it('a stray trailer dictionary in the file that names another /Encrypt: repaired', async () => {
    const b = base(true);
    const { encrypt, id } = keys(b);
    const bytes = update2(b, `/Encrypt ${encrypt} ${idOf(`<${id}>`)}`, STRAY);
    expect((await report(bytes)).inspection.structure.repaired).toBe(true);
  });

  it('a stray trailer dictionary that gives the same /Encrypt: not repaired', async () => {
    const b = base(true);
    const { encrypt, id } = keys(b);
    const stray = `trailer\n<< /Size 99 /Encrypt ${encrypt} ${idOf(`<${id}>`)} >>\n`;
    const bytes = update2(b, `/Encrypt ${encrypt} ${idOf(`<${id}>`)}`, stray);
    expect((await report(bytes)).inspection.structure.repaired).toBe(false);
  });

  it('a stray trailer dictionary is a trailer dictionary the library reads, in a plain file too', async () => {
    const b = base(false);
    const r = await report(update2(b, '', STRAY));
    expect(r.inspection.encrypted).toBeNull();
    expect(r.inspection.structure.repaired).toBe(true);
  });

  // Every trailer dictionary the library reads counts, also bytes inside a stream that read as one; a plain file
  // that carries such text is marked, and nothing else about it changes.
  it('a plain file with an attachment, stored without a filter, whose text reads as a trailer with /Encrypt: repaired, counts unchanged', async () => {
    // (The reference names an object the file has: one that names none counts as unresolved, as before.)
    const notes = (word: string): string => `Notes.\ntrailer\n<< /Size 9 ${word} 4 0 R /ID [<00><00>] >>\nend of notes\n`;
    const plain = (word: string): Uint8Array => {
      const file: PdfObject = { num: 21, dict: `/Type /EmbeddedFile /Params << /Size ${notes(word).length} >>`, stream: notes(word) };
      return buildPdf({
        objects: [...CORE.map((m) => ({ num: m.num, body: m.body })), file],
        objectStreams: [],
        xref: 'table',
        trailer: '/Info 4 0 R',
      });
    };
    const a = await report(plain('/Encrypt'));
    const b = await report(plain('/Encrxxx'));
    expect(a.inspection.structure.repaired).toBe(true);
    expect(a.inspection.encrypted).toBeNull();
    expect(b.inspection.structure.repaired).toBe(false);
    expect(content(a.inspection)).toEqual(content(b.inspection));
    expect(a.inspection.pages).toBe(b.inspection.pages);
    expect(a.metadata).toEqual(b.metadata);
    expect(a.files.files.length).toBe(b.files.files.length);
    expect(a.files.files.map((f) => [f.name, f.size])).toEqual(b.files.files.map((f) => [f.name, f.size]));
  });

  it('a directly written /Encrypt beyond the limits is not compared: repaired', async () => {
    const b = base(true);
    const dictionary = encryptionDictionary(b);
    const long = dictionary.replace(/ >>$/, ` /Pad <${'00'.repeat(1000)}${' '.repeat(3000)}> >>`);
    const bytes = direct(blanked(b), long, keys(b).id);
    const r = await report(bytes);
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.inspection.structure.repaired).toBe(true);
  });

  // The limits are counted on what the newest trailer gives: strings by the bytes they are written in between
  // their delimiters (4,096 in all for one value), values by every value inside (256), depth by nesting (8, the
  // dictionary being 0). Each is tested on both sides of its limit.
  const NOT_MARKED = 'not repaired, still decrypted';

  it(`the first /ID string of a single trailer written in 4,096 bytes: ${NOT_MARKED}; in 4,097: repaired`, async () => {
    const b = base(true);
    const { id } = keys(b);
    const withId = (written: number): Uint8Array => latin1(text(b).replace(`<${id}>`, `<${id}${' '.repeat(written - id.length)}>`));
    const at = await report(withId(4096));
    expect(at.inspection.encrypted).not.toBeNull();
    expect(at.inspection.structure.repaired).toBe(false);
    const over = await report(withId(4097));
    expect(over.inspection.encrypted).not.toBeNull();
    expect(over.inspection.structure.repaired).toBe(true);
  });

  /** The same direct dictionary with `entry` added to it, as the only trailer entry of an update. */
  const withEntry = (entry: string): Uint8Array => {
    const b = base(true);
    return direct(blanked(b), encryptionDictionary(b).replace(/ >>$/, ` ${entry} >>`), keys(b).id);
  };

  it(`the strings of a direct /Encrypt written in 4,096 bytes together: ${NOT_MARKED}; in 4,097: repaired`, async () => {
    const dictionary = encryptionDictionary(base(true));
    const written = [...dictionary.matchAll(/<([0-9a-f]*)>/g)].reduce((sum, m) => sum + m[1].length, 0);
    expect(dictionary.includes('(')).toBe(false);
    const sized = (total: number): Uint8Array => withEntry(`/Pad <${' '.repeat(total - written)}>`);
    const at = await report(sized(4096));
    expect(at.inspection.encrypted).not.toBeNull();
    expect(at.inspection.structure.repaired).toBe(false);
    const over = await report(sized(4097));
    expect(over.inspection.encrypted).not.toBeNull();
    expect(over.inspection.structure.repaired).toBe(true);
  });

  it(`a direct /Encrypt holding 256 values: ${NOT_MARKED}; holding 257: repaired`, async () => {
    // The dictionary without /Pad holds 18 values; /Pad adds its array and its elements.
    const holding = (elements: number): Uint8Array => withEntry(`/Pad [${Array(elements).fill('0').join(' ')}]`);
    const at = await report(holding(237));
    expect(at.inspection.encrypted).not.toBeNull();
    expect(at.inspection.structure.repaired).toBe(false);
    const over = await report(holding(238));
    expect(over.inspection.encrypted).not.toBeNull();
    expect(over.inspection.structure.repaired).toBe(true);
  });

  it(`a direct /Encrypt with a value at depth 8: ${NOT_MARKED}; at depth 9: repaired`, async () => {
    // /Pad's array is at depth 1, so n nested arrays reach depth n.
    const nested = (depth: number): Uint8Array => withEntry(`/Pad ${'['.repeat(depth)}${']'.repeat(depth)}`);
    const at = await report(nested(8));
    expect(at.inspection.encrypted).not.toBeNull();
    expect(at.inspection.structure.repaired).toBe(false);
    const over = await report(nested(9));
    expect(over.inspection.encrypted).not.toBeNull();
    expect(over.inspection.structure.repaired).toBe(true);
  });

  it('2,000 stray trailers in stream data, and a huge string in the newest one: opens quickly, repaired', async () => {
    const b = base(true);
    const dictionary = encryptionDictionary(b);
    const id = keys(b).id;
    const stray = `trailer\n<< /Encrypt ${dictionary} ${idOf(`<${id}>`)} >>\n`.repeat(2000);
    const holder: PdfObject = { num: 90, dict: '', stream: stray };
    const padded = dictionary.replace(/\/O <([0-9a-f]+)>/, (_, h: string) => `/O <${h}${' '.repeat(200000)}>`);
    const bytes = direct(direct(blanked(b), dictionary, id, [holder]), padded, id);
    // The same calls on a small file without the stray trailers and the padding give the time to compare with.
    const timed = async (file: Uint8Array): Promise<{ r: Report; ms: number }> => {
      const start = performance.now();
      const r = await report(file);
      return { r, ms: performance.now() - start };
    };
    const small = await timed(direct(direct(blanked(b), dictionary, id), dictionary, id));
    const { r, ms } = await timed(bytes);
    expect(r.inspection.encrypted).not.toBeNull();
    expect(r.inspection.structure.repaired).toBe(true);
    expect(ms).toBeLessThan(small.ms + 1000);
  });
});
