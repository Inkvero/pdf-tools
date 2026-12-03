// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The embedded files of the document in force: for each embedded file stream a file specification's /EF
// gives, its name, media type, relationship, decoded size, and whether the name tree and the catalog's /AF
// list it.
//
// Detection (active.ts) considers every candidate definition of every object, because readers disagree about
// which one an object number means. A description can follow only one reading: this one follows the document
// in force, and says whether it is `complete`, that is whether every other reader is bound to see the same.
// It is not when the files described are not exactly the files counted, when anything counted is unresolved,
// or when any object read on the way has more than one reading (another definition in another revision, a
// hidden one, a second reading of its syntax that differs), a key read is repeated, a name could be read two
// ways, a stream is claimed by two file specifications, or a stream cannot be decoded. Every such rule is
// conservative: when in doubt the report is not complete.

import { PdfToolsError } from './errors.ts';
import type { DecodeNotes } from './filters.ts';
import type { Definition, Reader } from './reader.ts';
import { plainText, stringBytes, textOf } from './text.ts';
import type { EmbeddedFile, EmbeddedFiles } from './types.ts';
import { isName, PdfDict, PdfKeyword, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import { checkXml } from './xml.ts';

/** Nodes visited between two yields. */
const STEP = 256;

/** Keys of a file specification that name the file for one platform, or relate it to other files or systems. */
const SPEC_OTHER = ['DOS', 'Mac', 'Unix', 'RF', 'FS'];
/** Keys of a stream dictionary that put its data in another file. */
const EXTERNAL_DATA = ['F', 'FFilter', 'FDecodeParms'];

/** Whether a media type is XML: `text/xml`, `application/xml`, or a type with the `+xml` suffix. */
const isXmlType = (type: string | null): boolean => {
  if (type === null) return false;
  const t = type.split(';')[0].trim().toLowerCase();
  return t === 'text/xml' || t === 'application/xml' || /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*\+xml$/.test(t);
};

/** Whether the bytes at `at` are `num gen obj`, written in digits with spaces, tabs or ends of line between. */
function plainHeader(b: Uint8Array, at: number, num: number, gen: number): boolean {
  const m = /^(\d+)[ \t\r\n]+(\d+)[ \t\r\n]+obj/.exec(Buffer.from(b.subarray(at, at + 64)).toString('latin1'));
  return m !== null && Number(m[1]) === num && Number(m[2]) === gen;
}

/** Byte order of two strings, as name-tree keys are sorted. */
const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Whether `data` past `n` is at most one end of line. A stream whose /Length is a reference is first read up
 * to `endstream`, with the end of line before it, and again with the length: both readings are the same data.
 */
const eolAfter = (data: Uint8Array, n: number): boolean => {
  const tail = data.subarray(n);
  return tail.length === 0 || (tail.length === 1 && (tail[0] === 0x0a || tail[0] === 0x0d)) || (tail.length === 2 && tail[0] === 0x0d && tail[1] === 0x0a);
};
/** `data` without one end of line at its end. */
const withoutEol = (data: Uint8Array): Uint8Array => {
  const n = data.length;
  if (n >= 2 && data[n - 2] === 0x0d && data[n - 1] === 0x0a) return data.subarray(0, n - 2);
  return n >= 1 && (data[n - 1] === 0x0a || data[n - 1] === 0x0d) ? data.subarray(0, n - 1) : data;
};

/** Whether two readings of a value are the same, entry for entry (stream data included). */
function same(a: PdfValue, b: PdfValue, depth = 0): boolean {
  if (a === b) return true;
  if (depth > 256) return false;
  if (a instanceof PdfRef) return b instanceof PdfRef && a.num === b.num && a.gen === b.gen;
  if (a instanceof PdfName) return b instanceof PdfName && a.name === b.name;
  if (a instanceof PdfKeyword) return b instanceof PdfKeyword && a.word === b.word;
  if (a instanceof PdfString) return b instanceof PdfString && bytesEqual(a.bytes(), b.bytes());
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i], depth + 1));
  if (a instanceof PdfDict) {
    if (!(b instanceof PdfDict) || a.entries.length !== b.entries.length) return false;
    if (!a.entries.every(([k, v], i) => k === b.entries[i][0] && same(v, b.entries[i][1], depth + 1))) return false;
    if (!a.stream || !b.stream) return !a.stream && !b.stream;
    // One reading may hold the end of line before `endstream`, the other not (never strip both: data that
    // itself ends in an end of line would then compare unequal). The decoded bytes are compared too, below.
    const x = a.stream.data;
    const y = b.stream.data;
    return bytesEqual(x, y) || bytesEqual(withoutEol(x), y) || bytesEqual(x, withoutEol(y));
  }
  return false;
}

/** A value as found: the value after its references were followed, and the definition that holds it. */
interface Found {
  value: PdfValue;
  holder: Definition | undefined;
}

interface Spec {
  dict: PdfDict;
  holder: Definition;
}

interface Entry {
  spec: Spec;
  file: EmbeddedFile;
  num: number;
}

/**
 * Describes the embedded files. Runs after the inspection is made: it reads `reader.repaired` as the
 * inspection reports it. `counted` holds the keys of the files detection counted (see countActive),
 * `unresolved` its unresolved count. Decoding counts against `maxStreamBytes` and `maxInflateBytes`; a file
 * that cannot be decoded within them, or is damaged, has the size null, and no further file is decoded.
 */
export function* describeEmbeddedFiles(reader: Reader, catalog: PdfDict, counted: ReadonlySet<string>, unresolved: number): Generator<void, EmbeddedFiles, void> {
  const { work } = reader;
  const maxDepth = work.limits.maxDepth;
  let complete = true;
  /** One rule of completeness is broken; each rule has a name, so that each can be tested on its own. */
  const incomplete = (_rule: string): void => {
    complete = false;
  };
  if (unresolved !== 0) incomplete('unresolved');
  // A file that had to be repaired is read from what a rebuilding reader finds, which another reader may not.
  if (reader.repaired) incomplete('repaired');
  // An object whose header and entry give different generations is missing for qpdf and pdf.js.
  if (reader.entryGenerationsDiffer()) incomplete('entry-generation');
  let nodes = 0;
  const tick = (): boolean => {
    nodes += 1;
    if ((nodes & 1023) === 0) work.checkpoint();
    return nodes % STEP === 0;
  };

  /** Object numbers read, with the generation each was referred to by: each must have one reading only. */
  const used = new Map<number, Set<number>>();
  const follow = (v: PdfValue | undefined, holder: Definition | undefined): Found => {
    let value: PdfValue = v ?? null;
    let h = holder;
    for (let hops = 0; value instanceof PdfRef; hops += 1) {
      let gens = used.get(value.num);
      if (!gens) used.set(value.num, (gens = new Set()));
      gens.add(value.gen);
      const d = hops < maxDepth ? reader.inForce(value.num) : undefined;
      // Defined nowhere, marked free, a loop or too long a chain: null here, maybe something elsewhere. (The
      // object is also a used one without a listed definition: 'not-listed' and 'one-definition' cover it.)
      if (!d) {
        incomplete('follow-missing');
        return { value: null, holder: undefined };
      }
      h = d;
      value = d.value;
    }
    return { value, holder: h };
  };
  /** The value of `key`, which must not be repeated (readers keep the first or the last). */
  const once = (d: PdfDict, key: string): PdfValue | undefined => {
    const all = d.all(key);
    if (all.length > 1) incomplete('repeated-key');
    return all.at(-1);
  };
  /** The bytes of a string found, decrypted; null for anything else. */
  const keyBytes = (f: Found): Uint8Array | null => (f.value instanceof PdfString ? stringBytes(reader, f.value, f.holder) : null);

  /**
   * The encryption dictionary, as readers that check it strictly read it: every entry of the type and size
   * its revision gives, every crypt filter named one that /CF defines; and an /EFF, if any, the same as
   * /StmF (readers that ignore /EFF decrypt embedded files with /StmF). This library reads more leniently.
   */
  const checkEncryption = (enc: PdfValue): void => {
    if (!(enc instanceof PdfDict)) {
      incomplete('encryption-dictionary');
      return;
    }
    const get = (key: string): PdfValue | undefined => {
      const v = once(enc, key);
      return v === undefined ? undefined : follow(v, undefined).value;
    };
    const num = (v: PdfValue | undefined): v is number => typeof v === 'number' && Number.isInteger(v);
    const str = (v: PdfValue | undefined, n: number): boolean => v instanceof PdfString && !v.irregular() && v.bytes().length === n;
    const v = get('V');
    const r = get('R');
    const ok =
      isName(get('Filter'), 'Standard') &&
      num(v) &&
      num(r) &&
      num(get('P')) &&
      // The version that goes with the revision (pdf.js derives the key from both).
      ((r === 2 && v === 1) || (r === 3 && (v === 1 || v === 2 || v === 3)) || (r === 4 && v === 4) || ((r === 5 || r === 6) && v === 5)) &&
      [get('EncryptMetadata')].every((x) => x === undefined || typeof x === 'boolean') &&
      // The key length in bits: 256 for version 5, else a multiple of 8 from 40 to 128 (pdf.js refuses others).
      [get('Length')].every((x) => x === undefined || (num(x) && (v === 5 ? x === 256 : x >= 40 && x <= 128 && x % 8 === 0))) &&
      (r >= 5
        ? str(get('O'), 48) && str(get('U'), 48) && str(get('OE'), 32) && str(get('UE'), 32) && (r === 5 || str(get('Perms'), 16))
        : str(get('O'), 32) && str(get('U'), 32));
    if (!ok) incomplete('encryption-dictionary');
    if (num(v) && v >= 4) {
      const cf = get('CF');
      for (const key of ['StmF', 'StrF', 'EFF']) {
        const f = get(key);
        if (f === undefined || isName(f, 'Identity')) continue;
        const def = f instanceof PdfName && cf instanceof PdfDict ? follow(cf.get(f.name), undefined).value : undefined;
        const cfm = def instanceof PdfDict ? follow(def.get('CFM'), undefined).value : undefined;
        if (!(cfm instanceof PdfName) || !['None', 'V2', 'AESV2', 'AESV3'].includes(cfm.name)) incomplete('encryption-dictionary');
      }
      const eff = get('EFF');
      if (eff !== undefined) {
        const stmf = get('StmF');
        if (!(eff instanceof PdfName) || !(stmf instanceof PdfName) || eff.name !== stmf.name) incomplete('eff');
      }
    }
  };

  /** Whether a structural stream has one /Length, a number (or a reference to one) that is the length of its data. */
  const lengthFits = (d: PdfDict): boolean => {
    const all = d.all('Length');
    const v = all.length === 1 ? reader.resolve(all[0]) : undefined;
    return typeof v === 'number' && d.stream !== undefined && eolAfter(d.stream.data, v) && v <= d.stream.data.length;
  };

  // ---- the catalog: the one the trailer names, named the same by every trailer ----
  const root = follow(reader.trailer.Root, undefined);
  // Covered by 'repaired' (another catalog stands in) and 'trailer-roots' (a direct /Root); kept so that the
  // description never reads another catalog than the trailer's.
  if (root.value !== catalog || !root.holder) incomplete('root-differs');
  const rootNum = reader.trailer.Root instanceof PdfRef ? reader.trailer.Root.num : undefined;
  for (const t of reader.trailerDicts()) {
    const roots = t.all('Root');
    if (roots.length > 1 || roots.some((r) => !(r instanceof PdfRef) || r.num !== rootNum)) incomplete('trailer-roots');
  }
  const catalogHolder = root.holder;
  // A catalog whose /Pages is not a page tree node: pdf.js and qpdf refuse the file.
  const pages = follow(once(catalog, 'Pages'), catalogHolder).value;
  if (!(pages instanceof PdfDict) || pages.stream || !isName(follow(once(pages, 'Type'), undefined).value, 'Pages')) incomplete('page-tree');

  // ---- encryption: every trailer names the same encryption dictionary, and, if there is one, the same first
  // /ID (the file key is made from it). Readers take the newest trailer, or merge the trailers key by key. ----
  const encrypts = new Set<string>();
  const ids = new Set<string>();
  for (const t of reader.trailerDicts()) {
    const e = t.all('Encrypt');
    const id = t.all('ID');
    if (e.length > 1) incomplete('trailer-encrypt');
    if (id.length > 1) incomplete('trailer-id');
    const ev = e.at(-1);
    encrypts.add(ev === undefined || ev === null ? '' : ev instanceof PdfRef ? `${ev.num} ${ev.gen}` : 'direct');
    const iv = id.at(-1);
    const first = Array.isArray(iv) ? iv[0] : undefined;
    // An /ID is an array of two strings; qpdf refuses one with a hex string it reads otherwise.
    if (iv !== undefined && (!Array.isArray(iv) || iv.length !== 2 || iv.some((x) => !(x instanceof PdfString) || x.irregular()))) incomplete('trailer-id');
    ids.add(first instanceof PdfString ? Buffer.from(first.bytes()).toString('hex') : iv === undefined ? '' : 'other');
  }
  if (encrypts.size > 1 || encrypts.has('direct')) incomplete('trailer-encrypt');
  if (reader.security && ids.size > 1) incomplete('trailer-id');
  if (reader.security) checkEncryption(follow(reader.trailer.Encrypt, undefined).value);
  // Cross-reference streams: data said to be in another file, or not as long as the entries declare, are
  // refused or read otherwise by strict readers.
  if (reader.xrefStreamSizes) incomplete('xref-stream');
  if (reader.trailerSyntax) incomplete('trailer-syntax');
  if (reader.xrefTableForm) incomplete('xref-table');
  const xrefDicts = new Set<PdfDict>();
  for (const t of reader.trailerDicts()) {
    if (!t.stream) continue;
    xrefDicts.add(t);
    if (EXTERNAL_DATA.some((k) => t.has(k)) || !lengthFits(t) || t.all('Type').length !== 1 || !isName(t.get('Type'), 'XRef')) incomplete('xref-stream');
  }
  // A cross-reference stream whose dictionary has syntax pdf.js and qpdf read differently (one pass over the
  // definitions, for every such stream at once).
  if (xrefDicts.size > 0) {
    for (const d of reader.defs) if (d.syntax && d.alternateOf && xrefDicts.has(d.alternateOf.value as PdfDict)) incomplete('xref-stream');
  }

  // ---- the /EmbeddedFiles name tree: each listing, with its key ----
  // Readers list the tree in order (pdf.js keeps one entry per key), or search it by /Limits; so the keys
  // must be unique (also once decoded), in order, and within the /Limits of every node above them.
  const listed = new Map<PdfDict, string[]>();
  const names = follow(once(catalog, 'Names'), catalogHolder);
  if (names.value instanceof PdfDict) {
    const tree = follow(once(names.value, 'EmbeddedFiles'), names.holder);
    if (tree.value !== null) {
      type Frame = { node: Found; depth: number } | { limits: [Uint8Array, Uint8Array]; from: number };
      const stack: Frame[] = [{ node: tree, depth: 0 }];
      const seen = new Set<PdfDict>();
      const keys: Uint8Array[] = [];
      const texts = new Set<string>();
      while (stack.length > 0) {
        if (tick()) yield;
        const frame = stack.pop()!;
        if ('limits' in frame) {
          const [lo, hi] = frame.limits;
          for (let k = frame.from; k < keys.length; k += 1) {
            if (compareBytes(lo, keys[k]) > 0 || compareBytes(keys[k], hi) > 0) incomplete('tree-limits');
          }
          continue;
        }
        const { node, depth } = frame;
        // Not a node, a node met twice (a loop, or one shared by two parents), or too deep: readers differ.
        if (!(node.value instanceof PdfDict) || seen.has(node.value) || depth > maxDepth) {
          incomplete('tree-node');
          continue;
        }
        seen.add(node.value);
        // /Limits: two strings in order, required below the root; checked when the node's subtree is done.
        const limits = once(node.value, 'Limits');
        if (limits !== undefined) {
          const l = follow(limits, node.holder);
          const lo = Array.isArray(l.value) && l.value.length === 2 ? keyBytes(follow(l.value[0], l.holder)) : null;
          const hi = Array.isArray(l.value) && l.value.length === 2 ? keyBytes(follow(l.value[1], l.holder)) : null;
          if (lo === null || hi === null || compareBytes(lo, hi) > 0) incomplete('tree-limits');
          else stack.push({ limits: [lo, hi], from: keys.length });
        } else if (depth > 0) {
          incomplete('tree-limits');
        }
        const kids = once(node.value, 'Kids');
        const items = once(node.value, 'Names');
        if (kids !== undefined && items !== undefined) incomplete('kids-and-names');
        if (kids !== undefined) {
          const list = follow(kids, node.holder);
          if (!Array.isArray(list.value)) incomplete('kids-not-array');
          else for (let i = list.value.length - 1; i >= 0; i -= 1) stack.push({ node: follow(list.value[i], list.holder), depth: depth + 1 });
        }
        if (items !== undefined) {
          const list = follow(items, node.holder);
          if (!Array.isArray(list.value) || list.value.length % 2 !== 0) {
            incomplete('names-not-pairs');
            continue;
          }
          for (let i = 0; i + 1 < list.value.length; i += 2) {
            if (tick()) yield;
            const keyFound = follow(list.value[i], list.holder);
            const bytes = keyBytes(keyFound);
            const spec = follow(list.value[i + 1], list.holder).value;
            if (bytes === null || !(spec instanceof PdfDict)) {
              incomplete('tree-entry');
              continue;
            }
            const key = textOf(bytes);
            // Covered by the key having to be the file name, whose text is checked the same way; kept so that
            // a key is never trusted on its own.
            if (!plainText(bytes) || (keyFound.value instanceof PdfString && keyFound.value.irregular())) incomplete('key-encoding');
            if (keys.length > 0 && compareBytes(keys[keys.length - 1], bytes) >= 0) incomplete('tree-order');
            if (texts.has(key)) incomplete('tree-duplicate');
            keys.push(bytes);
            texts.add(key);
            const listings = listed.get(spec) ?? [];
            listings.push(key);
            listed.set(spec, listings);
          }
        }
      }
    }
  } else if (names.value !== null) {
    incomplete('names-not-dict');
  }

  // ---- the catalog's /AF ----
  const associated = new Map<PdfDict, number>();
  const af = follow(once(catalog, 'AF'), catalogHolder);
  if (Array.isArray(af.value)) {
    for (const item of af.value) {
      if (tick()) yield;
      const spec = follow(item, af.holder).value;
      if (spec instanceof PdfDict) associated.set(spec, (associated.get(spec) ?? 0) + 1);
      else incomplete('af-item');
    }
  } else if (af.value !== null) {
    incomplete('af-not-array');
  }

  // ---- every dictionary with /EF: in the definitions in force; one anywhere else breaks completeness ----
  const specs: Spec[] = [];
  const specSeen = new Set<PdfDict>();
  // Without a file counted there is no stream to describe, and no walk is needed: a name tree or /AF that
  // lists something is then not complete (below).
  for (const def of counted.size > 0 ? reader.defs : []) {
    yield;
    // Further readings of a definition in force are compared with it below (every holder is a used object).
    if (def.alternateOf) continue;
    const inForce = reader.inForce(def.num) === def;
    const stack: PdfValue[] = [def.value];
    while (stack.length > 0) {
      if (tick()) yield;
      const v = stack.pop()!;
      if (v instanceof PdfRef) {
        // A reference whose generation is not its object's is null for readers that compare them.
        if (inForce) {
          const target = reader.inForce(v.num);
          if (target && target.gen !== v.gen) incomplete('reference-generation');
        }
      } else if (Array.isArray(v)) {
        for (const x of v) if (x !== null && typeof x === 'object') stack.push(x);
      } else if (v instanceof PdfDict) {
        if (v.has('EF')) {
          if (!inForce || specSeen.has(v)) incomplete('ef-elsewhere');
          else {
            specSeen.add(v);
            specs.push({ dict: v, holder: def });
          }
        }
        for (const [, x] of v.entries) if (x !== null && typeof x === 'object') stack.push(x);
      }
    }
  }

  // ---- each file specification, and each stream its /EF gives ----
  const entries: Entry[] = [];
  const owners = new Map<number, number>();
  let decoding = true;
  for (const spec of specs) {
    yield;
    const d = spec.dict;
    if (!used.has(spec.holder.num)) used.set(spec.holder.num, new Set([spec.holder.gen]));
    if (SPEC_OTHER.some((k) => d.has(k))) incomplete('spec-other-keys');
    const type = once(d, 'Type');
    if (type !== undefined) {
      const t = follow(type, spec.holder).value;
      if (!(t instanceof PdfName) || t.name !== 'Filespec') incomplete('spec-type');
    }
    const read = (key: string): string | null => {
      const raw = once(d, key);
      if (raw === undefined) return null;
      const found = follow(raw, spec.holder);
      const bytes = keyBytes(found);
      if (bytes === null) {
        if (found.value !== null) incomplete('name-not-string');
        return null;
      }
      if (!plainText(bytes) || (found.value instanceof PdfString && found.value.irregular())) incomplete('name-encoding');
      return textOf(bytes);
    };
    const uf = read('UF');
    const f = read('F');
    if (uf !== null && f !== null && uf !== f) incomplete('f-uf-names');
    const name = uf ?? f;
    if (name === null) incomplete('no-name');
    let relationship: string | null = null;
    const rel = once(d, 'AFRelationship');
    if (rel !== undefined) {
      const r = follow(rel, spec.holder).value;
      if (r instanceof PdfName) relationship = r.name;
      else if (r !== null) incomplete('rel-not-name');
    }
    const keys = listed.get(d);
    if (keys && (keys.length > 1 || keys[0] !== name)) incomplete('tree-key');
    const timesAssociated = associated.get(d) ?? 0;

    const ef = follow(once(d, 'EF'), spec.holder);
    if (!(ef.value instanceof PdfDict)) {
      incomplete('ef-not-dict');
      continue;
    }
    const nums: number[] = [];
    for (const [k] of ef.value.entries) if (k !== 'F' && k !== 'UF') incomplete('ef-other-keys');
    for (const key of ['UF', 'F']) {
      const v = once(ef.value, key);
      if (v === undefined || v === null) continue;
      // Covered by 'counted' (detection counts a direct value as a file of its own); kept as the reason.
      if (!(v instanceof PdfRef)) {
        incomplete('ef-direct');
        continue;
      }
      const target = follow(v, ef.holder);
      // Covered by 'counted' (detection counts the object referred to); kept as the reason.
      if (!(target.value instanceof PdfDict) || !target.value.stream || !target.holder) {
        incomplete('target-not-stream');
        continue;
      }
      // Covered by 'counted' (detection counts the first object of the chain, not the stream); kept as the reason.
      if (target.holder.num !== v.num) incomplete('ref-chain');
      if (nums.includes(target.holder.num)) continue;
      // /F and /UF leading to different streams: a reader shows one of them (pdf.js /UF), another the other.
      if (nums.length > 0) incomplete('f-uf-streams');
      nums.push(target.holder.num);
      const s = target.value;
      const def = target.holder;
      owners.set(def.num, (owners.get(def.num) ?? 0) + 1);

      if (EXTERNAL_DATA.some((k) => s.has(k))) incomplete('external-data');
      if (s.has('DecodeParms') && s.has('DP')) incomplete('dp-and-decodeparms');
      const sType = once(s, 'Type');
      if (sType !== undefined) {
        const t = follow(sType, def).value;
        if (!(t instanceof PdfName) || t.name !== 'EmbeddedFile') incomplete('stream-type');
      }
      let mediaType: string | null = null;
      const sub = once(s, 'Subtype');
      if (sub !== undefined) {
        const m = follow(sub, def).value;
        if (m instanceof PdfName) mediaType = m.name;
        else if (m !== null) incomplete('subtype-not-name');
      }
      // The extent of the data: readers that trust /Length and readers that look for `endstream` must agree.
      const length = follow(once(s, 'Length'), def).value;
      const data = s.stream!.data;
      const extent = typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 && length <= data.length && eolAfter(data, length);
      if (!extent) incomplete('extent');
      // Filters and their parameters are read through references: those objects are used too.
      const filterNames: string[] = [];
      for (const key of ['Filter', 'DecodeParms', 'DP']) {
        const fv = follow(once(s, key), def);
        const list = Array.isArray(fv.value) ? fv.value.map((x) => follow(x, fv.holder).value) : [fv.value];
        if (key === 'Filter') for (const x of list) if (x instanceof PdfName) filterNames.push(x.name);
      }
      // A /Crypt filter decides how the data is decrypted; readers apply it differently, or not at all.
      if (filterNames.includes('Crypt')) incomplete('crypt-filter');
      // /Filter written directly: a name, or an array of names (readers resolve references in it differently).
      const filter = once(s, 'Filter');
      if (filter !== undefined && filter !== null && !(filter instanceof PdfName) && !(Array.isArray(filter) && filter.every((x) => x instanceof PdfName))) {
        incomplete('filter-form');
      }
      // Decode parameters: readers apply them differently (partial rows, a shape that is not /Filter's, indirect
      // or non-integer values, /DP), and an embedded file never needs them. Only null, or an array of nulls.
      for (const key of ['DecodeParms', 'DP']) {
        const parms = once(s, key);
        if (parms !== undefined && parms !== null && !(Array.isArray(parms) && parms.every((x) => x === null))) incomplete('decode-parms');
      }
      let size: number | null = null;
      let xml: EmbeddedFile['xml'] = null;
      if (decoding) {
        try {
          // The data is decoded to be measured (and an XML file checked), and not kept.
          const notes: DecodeNotes = {};
          const read = extent ? data.subarray(0, length as number) : data;
          const decoded = reader.streamData(def, s, read, notes);
          if (notes.oddHex) incomplete('odd-hex');
          size = decoded.length;
          // Another reading of the stream (by /Length, or up to `endstream`) may hold one more end of line: for
          // filtered data the decoded bytes must be the same; unfiltered, the sizes differ by that end of line
          // for a reader that ignores /Length (a difference stated in the documentation).
          for (const alt of reader.definitionsOf(def.num)) {
            const other = alt.alternateOf && alt.value instanceof PdfDict ? alt.value.stream?.data : undefined;
            if (!other || bytesEqual(other, read) || filterNames.length === 0) continue;
            let same = false;
            try {
              same = bytesEqual(reader.streamData(def, s, other), decoded);
            } catch (error) {
              if (!(error instanceof PdfToolsError) || error.code === 'TIMEOUT' || error.code === 'ABORTED') throw error;
            }
            if (!same) incomplete('alternates');
          }
          if (isXmlType(mediaType)) xml = yield* checkXml(decoded, () => work.checkpoint());
        } catch (error) {
          const budget = error instanceof PdfToolsError && error.code === 'LIMIT_EXCEEDED' && (error.details.limit === 'maxStreamBytes' || error.details.limit === 'maxInflateBytes');
          if (!(error instanceof PdfToolsError) || (error.code !== 'DAMAGED' && !budget)) throw error;
          // A decoder that fails has done work the budget does not count: after one, nothing more is decoded,
          // so many such files cannot add up.
          decoding = false;
        }
      }
      if (size === null) incomplete('not-decoded');
      entries.push({
        spec,
        num: def.num,
        file: { name, mediaType, relationship, size, inNameTree: keys !== undefined, inAssociatedFiles: timesAssociated > 0, xml },
      });
    }
  }

  // ---- every listing leads to a file specification described above ----
  for (const spec of listed.keys()) if (!specSeen.has(spec)) incomplete('tree-not-described');
  for (const spec of associated.keys()) if (!specSeen.has(spec)) incomplete('af-not-described');

  // ---- each stream claimed by one file specification; the files described are the files counted ----
  for (const n of owners.values()) if (n > 1) incomplete('two-specs');
  const described = new Set(entries.map((e) => `n${e.num}`));
  if (described.size !== counted.size || [...counted].some((k) => !described.has(k))) incomplete('counted');

  // ---- every object read has one reading ----
  for (const [num, gens] of used) {
    if (tick()) yield;
    const defs = reader.definitionsOf(num);
    const primary = defs.filter((x) => !x.alternateOf);
    // A reader that follows the cross-reference chain must find this very definition, under one generation:
    // the one every reference, the object's header and its entry give.
    // Not listed always comes with a generation the entry does not give, or with repair: 'generation' and
    // 'repaired' cover it; kept as the reason.
    if (!reader.listedInForce(num)) incomplete('not-listed');
    const gen = [...gens][0];
    if (gens.size !== 1 || reader.inForce(num)?.gen !== gen || reader.entryGeneration(num) !== gen) incomplete('generation');
    if (primary.length !== 1) {
      incomplete('one-definition');
      continue;
    }
    // Covered by 'unresolved' (detection counts every undecodable definition); kept as the reason.
    if (primary[0].undecodable) incomplete('undecodable');
    // A header written as every reader reads it: the numbers, then `obj`, with only spaces, tabs and ends of line
    // between them (pdf.js takes a vertical tab or a form feed as part of a token).
    if (!primary[0].container && !plainHeader(reader.bytes, primary[0].offset, num, primary[0].gen)) incomplete('header');
    // Syntax pdf.js and qpdf read differently, even where both readings hold the same entries: qpdf may still
    // insert keys of its own or refuse the object.
    if (defs.some((x) => x.syntax)) incomplete('syntax');
    // The object stream that holds it: its data said to be in another file is not read by pdf.js.
    const container = primary[0].container?.value;
    if (container instanceof PdfDict && (EXTERNAL_DATA.some((k) => container.has(k)) || !lengthFits(container))) incomplete('object-stream');
    // A second reading that differs has so far always come with repair, an unresolved count or a repeated key;
    // kept, since nothing guarantees that.
    for (const alt of defs) if (alt.alternateOf && !same(alt.value, primary[0].value)) incomplete('alternates');
  }

  entries.sort((a, b) => a.num - b.num);
  return { files: entries.map((e) => e.file), complete };
}
