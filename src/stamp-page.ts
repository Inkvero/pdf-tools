// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The pages of a file as stamp() changes them: which page objects there are, the geometry each is drawn in, a walk
// over each page's contents that says how to wrap them, and the new version of each page.
//
// A page gets one new version (same object number, the generation in force) that keeps every key of the page in force
// except /Contents and /Resources. /Contents becomes [open, the original contents..., close, stamp]: `open` opens as
// many `q` as the original's `Q` run below its `q`, plus one, so that nothing the original does can pop it; `close`
// ends an open text object and closes every `q` still open, so the stamp is drawn in the page's initial graphics state.
// /Resources becomes a new direct dictionary: the resources in force copied shallowly, with /Font copied shallowly
// plus the stamp's font, and for the stamp's own colour space /ColorSpace the same way plus that space.
// Inherited /MediaBox, /CropBox and /Rotate are written on the version.

import { readPages, type PageNode } from './document.ts';
import type { PageGeometry } from './stamp-layout.ts';
import { damaged, limitError, PdfToolsError } from './errors.ts';
import type { Definition, Reader } from './reader.ts';
import { stringBytes } from './text.ts';
import { PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

export interface StampPage {
  /** The page object's number and generation; for a page written directly in /Kids, those of the node holding it. */
  num: number;
  gen: number;
  node: PageNode;
  /** The definition whose strings the page's direct values belong to (for a direct page, its node's). */
  holder: Definition | undefined;
  /** For a page written directly in /Kids: the node's object number and the page's index in its /Kids. */
  direct: { parent: number; index: number } | undefined;
}

/** The box readers use for a page without a usable media box (US Letter; pdf.js, poppler and MuPDF agree). */
export const DEFAULT_MEDIA_BOX: [number, number, number, number] = [0, 0, 612, 792];

/**
 * Every page of the page tree, in its order, each object once: a page listed in two /Kids gets one version. A page
 * written directly in /Kids is reached through the node whose /Kids holds it, which must itself be an object.
 */
export function* collectPages(reader: Reader, catalog: PdfDict, work: Work): Generator<void, StampPage[], void> {
  const leaves: PageNode[] = [];
  yield* readPages(reader, catalog, undefined, leaves);
  const pages: StampPage[] = [];
  const seen = new Map<number, PageNode>();
  const directSeen = new Set<PdfDict>();
  for (let i = 0; i < leaves.length; i += 1) {
    const leaf = leaves[i];
    if ((i & 1023) === 0) {
      work.checkpoint();
      yield;
    }
    // A stream among /Kids (an image, say) is no page to any reader: written again as a page, it would lose its data.
    if (leaf.node.stream) continue;
    checkResources(reader, leaf, i + 1);
    if (leaf.via instanceof PdfRef) {
      // A page object met again: its paths must agree (the first was checked against its /Parent already).
      const first = seen.get(leaf.via.num);
      if (first) {
        if (!sameInherited(reader, first, leaf)) throw pageTreeDamaged('twoPaths', i + 1);
        continue;
      }
      checkParent(reader, leaf, i + 1);
      seen.set(leaf.via.num, leaf);
      const holder = reader.inForce(leaf.via.num);
      pages.push({ num: leaf.via.num, gen: holder?.gen ?? leaf.via.gen, node: leaf, holder, direct: undefined });
      continue;
    }
    // A page written in its parent's /Kids: stamped through a new version of the parent.
    const parent = leaf.up;
    if (!parent || !(parent.via instanceof PdfRef)) throw damaged('a page that is neither an object nor in the /Kids of one');
    if (directSeen.has(leaf.node)) continue;
    checkParent(reader, leaf, i + 1);
    directSeen.add(leaf.node);
    const kids = reader.resolve(parent.node.get('Kids'));
    const index = Array.isArray(kids) ? kids.findIndex((k) => k === leaf.node) : -1;
    if (index < 0) throw damaged('a page that is neither an object nor in the /Kids of one');
    const holder = reader.inForce(parent.via.num);
    pages.push({ num: parent.via.num, gen: holder?.gen ?? parent.via.gen, node: leaf, holder, direct: { parent: parent.via.num, index } });
  }
  return pages;
}

// ---- page trees that readers read differently: refused (a closed list, see the errors of `stamp` in docs/api.md) ----

/** The reasons, in `details.reason`, of the page-tree refusals of `stamp`, by kind. */
export const PAGE_TREE_REASONS = {
  twoPaths: 'a page reached through two paths that give it different inherited attributes',
  parent: 'a page whose /Parent leads to other inherited attributes than the nodes that list it',
  resources: 'a page whose /Resources is not a dictionary while a node above it has one',
} as const;

const pageTreeDamaged = (kind: keyof typeof PAGE_TREE_REASONS, page: number): PdfToolsError =>
  new PdfToolsError('DAMAGED', `the file is damaged: ${PAGE_TREE_REASONS[kind]} (page ${page})`, { reason: PAGE_TREE_REASONS[kind], page });

/** The attributes a page inherits; two paths to one page object must give it the same. */
const INHERITED_KEYS = ['MediaBox', 'CropBox', 'Rotate', 'Resources'] as const;

/** The most /Parent links followed up from a page. */
const MAX_PARENT_CHAIN = 256;

/**
 * A page whose /Parent links lead to another inherited /MediaBox, /CropBox, /Rotate or /Resources than the nodes whose
 * /Kids reach it: readers that inherit through /Parent and those that inherit through /Kids then show the page
 * differently (a /Parent naming another node, a /Parent written as a dictionary, a root of the tree with a /Parent).
 * Only a value found through /Parent counts: a page or node without /Parent is not refused.
 */
function checkParent(reader: Reader, leaf: PageNode, page: number): void {
  for (const key of INHERITED_KEYS) {
    const found = throughParent(reader, leaf.node, key);
    if (found === undefined) continue;
    const kids = inherited(reader, leaf, key);
    if (kids === undefined || !sameValue(reader, found, kids.value, 0)) throw pageTreeDamaged('parent', page);
  }
}

/** The value of `key` on `dict` or the nearest dictionary its /Parent links lead to; null counts as absent. */
function throughParent(reader: Reader, dict: PdfDict, key: string): PdfValue | undefined {
  const met = new Set<PdfDict>();
  let d: PdfDict | undefined = dict;
  for (let n = 0; d && n < MAX_PARENT_CHAIN && !met.has(d); n += 1) {
    met.add(d);
    const value = d.get(key);
    if (value !== undefined && reader.resolve(value) !== null) return value;
    const up = reader.resolve(d.get('Parent'));
    d = up instanceof PdfDict ? up : undefined;
  }
  return undefined;
}

/** A page whose /Resources is not a dictionary while a node above has one: readers differ on whether it inherits them. */
function checkResources(reader: Reader, leaf: PageNode, page: number): void {
  const own = leaf.node.get('Resources');
  if (own === undefined || reader.resolve(own) instanceof PdfDict) return;
  for (let n = leaf.up; n; n = n.up) if (reader.resolve(n.node.get('Resources')) instanceof PdfDict) throw pageTreeDamaged('resources', page);
}

/** Whether two paths to one page object give it the same inherited /MediaBox, /CropBox, /Rotate and /Resources. */
function sameInherited(reader: Reader, a: PageNode, b: PageNode): boolean {
  for (const key of INHERITED_KEYS) {
    const x = inherited(reader, a, key);
    const y = inherited(reader, b, key);
    if (x === undefined || y === undefined) {
      if (x !== y) return false;
      continue;
    }
    if (!sameValue(reader, x.value, y.value, 0)) return false;
  }
  return true;
}

/** Equal values: one object by reference, or direct values written alike (references within compared by number). */
function sameValue(reader: Reader, a: PdfValue, b: PdfValue, depth: number): boolean {
  if (a === b) return true;
  if (a instanceof PdfRef && b instanceof PdfRef) return a.num === b.num && a.gen === b.gen;
  if (depth === 0) return sameValue(reader, reader.resolve(a), reader.resolve(b), 1);
  if (depth > 8 || a instanceof PdfRef || b instanceof PdfRef) return false;
  if (a instanceof PdfName && b instanceof PdfName) return a.name === b.name;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameValue(reader, v, b[i], depth + 1));
  if (a instanceof PdfDict && b instanceof PdfDict) {
    return !a.stream && !b.stream && a.entries.length === b.entries.length && a.entries.every(([k, v], i) => k === b.entries[i][0] && sameValue(reader, v, b.entries[i][1], depth + 1));
  }
  return false;
}

/** The value of `key` on the page or the nearest node above it; a null value (or a reference to none) counts as absent. */
function inherited(reader: Reader, page: PageNode, key: string): { value: PdfValue; on: PageNode } | undefined {
  for (let n: PageNode | undefined = page; n; n = n.up) {
    const value = n.node.get(key);
    if (value !== undefined && reader.resolve(value) !== null) return { value, on: n };
  }
  return undefined;
}

function boxOf(reader: Reader, v: PdfValue | undefined): [number, number, number, number] | undefined {
  const a = reader.resolve(v);
  if (!Array.isArray(a) || a.length !== 4) return undefined;
  const n = a.map((x) => reader.resolve(x));
  if (!n.every((x): x is number => typeof x === 'number' && Number.isFinite(x))) return undefined;
  const box: [number, number, number, number] = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
  return box[2] > box[0] && box[3] > box[1] ? box : undefined;
}

/** The page's boxes, rotation and user unit as in force; undefined when it has no usable media box. */
export function geometryOf(reader: Reader, page: StampPage): PageGeometry | undefined {
  const media = boxOf(reader, inherited(reader, page.node, 'MediaBox')?.value);
  if (!media) return undefined;
  const crop = boxOf(reader, inherited(reader, page.node, 'CropBox')?.value);
  const r = reader.resolve(inherited(reader, page.node, 'Rotate')?.value);
  const rotate = typeof r === 'number' && Number.isInteger(r) && r % 90 === 0 ? ((r % 360) + 360) % 360 : 0;
  const u = reader.resolve(page.node.node.get('UserUnit'));
  const userUnit = typeof u === 'number' && Number.isFinite(u) && u > 0 ? u : 1;
  return { media, crop, rotate, userUnit };
}

// ---- the walk over a page's contents ---------------------------------------------------------------------------

/** How a page's contents are wrapped: the `q` to open before them, and what closes them. */
export interface ContentsWrap {
  /** How far the contents' `Q` run below their `q` (0 or more): so many more `q` are opened before ours. */
  extra: number;
  /** The `q` still open at the end (from the start of the contents; at least -extra). */
  open: number;
  /** Whether the contents end inside a text object (BT without ET). */
  inText: boolean;
}

/** The most `q` opened before a page's contents, and the most left open after them; contents that need more are `DAMAGED`. */
export const MAX_WRAP = 1024;
/** Content bytes walked between two checks of the time limit and the abort, each followed by a step. */
const WALK_STEP = 64 * 1024;

const isSpace = (c: number): boolean => c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
const isDelimiter = (c: number): boolean => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

/**
 * Walks the page's content streams in order, as one sequence (a token, string or inline image may run on from one
 * stream into the next, as readers read them), and counts `q` and `Q` outside strings, arrays, dictionaries and
 * inline images. Contents that end inside a string, an array, a dictionary or an inline image cannot be closed by what
 * follows them: `DAMAGED`. Each stream is decoded as the reading decodes it, under its limits.
 */
type LexMode = 'normal' | 'comment' | 'string' | 'hex' | 'image';

export function* walkContents(reader: Reader, page: StampPage, work: Work): Generator<void, ContentsWrap, void> {
  const streams = contentsOf(reader, page.node.node.get('Contents'));
  let depth = 0;
  let lowest = 0;
  let inText = false;
  // Lexical state carried from one stream to the next.
  let mode: LexMode = 'normal';
  let parens = 0;
  let escape = false;
  let nesting = 0; // arrays and dictionaries
  let token = '';
  let imageDict = false; // between BI and ID
  let eiState = 0; // inline image data: 0 data, 1 after white space, 2 after "E", 3 after "EI"
  const operator = (word: string): void => {
    if (nesting > 0) return;
    if (imageDict) {
      if (word === 'ID') {
        imageDict = false;
        mode = 'image';
        eiState = -1; // the one white space byte after ID
      }
      return;
    }
    if (word === 'q') depth += 1;
    else if (word === 'Q') {
      depth -= 1;
      if (depth < lowest) lowest = depth;
    } else if (word === 'BT') inText = true;
    else if (word === 'ET') inText = false;
    else if (word === 'BI') imageDict = true;
  };
  const endToken = (): void => {
    if (token === '') return;
    if (!/^[+\-.\d]/.test(token)) operator(token);
    token = '';
  };
  let walked = 0;
  for (const ref of streams) {
    const { value, definition } = reader.resolveWithDefinition(ref);
    if (!(value instanceof PdfDict) || !value.stream) continue;
    const data = yield* reader.streamData(definition, value);
    for (let i = 0; i < data.length; i += 1) {
      if ((++walked & (WALK_STEP - 1)) === 0) {
        work.checkpoint();
        yield;
      }
      const c = data[i];
      // `mode` is also set in `operator`, which narrowing does not follow.
      switch (mode as LexMode) {
        case 'comment':
          if (c === 0x0a || c === 0x0d) mode = 'normal';
          continue;
        case 'string':
          if (escape) escape = false;
          else if (c === 0x5c) escape = true;
          else if (c === 0x28) parens += 1;
          else if (c === 0x29 && --parens === 0) mode = 'normal';
          continue;
        case 'hex':
          if (c === 0x3e) mode = 'normal';
          continue;
        case 'image':
          // The data ends at "EI" with white space before it and white space (or the end of the contents) after it.
          if (eiState === -1) eiState = 0; // the white space byte after ID
          else if (eiState === 3 && isSpace(c)) {
            mode = 'normal';
            eiState = 0;
          } else if (isSpace(c)) eiState = 1;
          else if (eiState === 1 && c === 0x45) eiState = 2;
          else if (eiState === 2 && c === 0x49) eiState = 3;
          else eiState = 0;
          continue;
        default:
          break;
      }
      if (isSpace(c)) {
        endToken();
        continue;
      }
      if (isDelimiter(c)) {
        endToken();
        if (c === 0x25) mode = 'comment';
        else if (c === 0x28) {
          mode = 'string';
          parens = 1;
        } else if (c === 0x3c) {
          if (data[i + 1] === 0x3c) {
            nesting += 1;
            i += 1;
          } else mode = 'hex';
        } else if (c === 0x3e) {
          if (data[i + 1] === 0x3e) i += 1;
          if (nesting > 0) nesting -= 1;
        } else if (c === 0x5b) nesting += 1;
        else if (c === 0x5d && nesting > 0) nesting -= 1;
        else if (c === 0x2f) token = '/'; // a name: never an operator
        continue;
      }
      if (token.length < 16) token += String.fromCharCode(c);
      else if (!token.startsWith('/')) token = '/'; // a long word: not an operator we count
    }
    // A stream boundary ends a token for the readers that join streams with white space, and the next stream we write
    // starts with an end of line in any case.
    endToken();
  }
  if ((mode as LexMode) === 'image' && eiState === 3) mode = 'normal';
  if (mode === 'comment') mode = 'normal';
  if (mode !== 'normal' || nesting > 0 || imageDict) throw damaged('page contents that cannot be ended');
  const extra = -lowest;
  if (extra > MAX_WRAP || depth > MAX_WRAP) throw damaged('page contents that leave more graphics states unbalanced than can be wrapped');
  return { extra, open: depth, inText };
}

/** The content streams of /Contents, in order: a reference that resolves to an array is replaced by its elements. */
export function contentsOf(reader: Reader, contents: PdfValue | undefined): PdfValue[] {
  if (contents === undefined || contents === null) return [];
  const resolved = reader.resolve(contents);
  if (Array.isArray(resolved)) return resolved;
  return [contents];
}

/** The text of the stream opened before a page's contents: one `q` for us and `extra` more. */
export const openStream = (wrap: ContentsWrap): string => `\n${Array.from({ length: wrap.extra + 1 }, () => 'q').join(' ')}\n`;

/** The text of the stream after a page's contents: ends an open text object, closes every `q` still open. */
export const closeStream = (wrap: ContentsWrap): string =>
  `\n${wrap.inText ? 'ET\n' : ''}${Array.from({ length: 1 + wrap.extra + wrap.open }, () => 'Q').join(' ')}\n`;

// ---- the new version of a page ----------------------------------------------------------------------------------

/** Says, once every 1,024 calls, that a step is due: copies of a page's dictionaries give one that often. */
const stepEvery = (): (() => boolean) => {
  let n = 0;
  return () => (++n & 1023) === 0;
};

/** `v` with every direct string made plain (decrypted with `holder`'s key in an encrypted file), with a step when `due`. */
function* plain(reader: Reader, v: PdfValue, holder: Definition | undefined, due: () => boolean): Generator<void, PdfValue, void> {
  if (!reader.security) return v;
  if (due()) yield;
  if (v instanceof PdfString) {
    const bytes = stringBytes(reader, v, holder);
    return new PdfString(() => bytes, undefined, bytes.length);
  }
  if (Array.isArray(v)) {
    const out: PdfValue[] = [];
    for (const x of v) out.push(yield* plain(reader, x, holder, due));
    return out;
  }
  if (v instanceof PdfDict && !v.stream) return new PdfDict(yield* plainEntries(reader, v.entries, holder, due));
  return v;
}

/** Entries with their values made plain, with a step when `due` (also for a file that is not encrypted). */
function* plainEntries(reader: Reader, entries: readonly [string, PdfValue][], holder: Definition | undefined, due: () => boolean): Generator<void, [string, PdfValue][], void> {
  const out: [string, PdfValue][] = [];
  for (const [k, x] of entries) {
    if (due()) yield;
    out.push([k, yield* plain(reader, x, holder, due)]);
  }
  return out;
}

/** The definition that holds a node's direct values: the node's own object, or that of the nearest object above. */
function holderOf(reader: Reader, node: PageNode | undefined): Definition | undefined {
  for (let n = node; n; n = n.up) if (n.via instanceof PdfRef) return reader.inForce(n.via.num);
  return undefined;
}

/** The name of the stamp's font in /Font: /IvStamp, or /IvStamp1, /IvStamp2... when that is taken. */
export function* fontNameFor(fonts: PdfDict | undefined): Generator<void, string, void> {
  return yield* nameFor(fonts);
}

/** The stamp's name in a resource dictionary (/Font, /ColorSpace): /IvStamp, or /IvStamp1, /IvStamp2... when taken. */
function* nameFor(named: PdfDict | undefined): Generator<void, string, void> {
  const due = stepEvery();
  const taken = new Set<string>();
  for (const [k] of named?.entries ?? []) {
    if (due()) yield;
    taken.add(k);
  }
  if (!taken.has('IvStamp')) return 'IvStamp';
  // At most one more name to try than the dictionary has entries.
  for (let i = 1; ; i += 1) {
    if (due()) yield;
    if (!taken.has(`IvStamp${i}`)) return `IvStamp${i}`;
  }
}

/** Whether the page has /Contents (an empty array counts: it is kept, wrapped). */
export const hasContents = (page: StampPage): boolean => {
  const c = page.node.node.get('Contents');
  return c !== undefined && c !== null;
};

/** The resources in force for a page and their /Font, each with the definition that holds its direct strings. */
function resourcesOf(reader: Reader, page: StampPage): { resDict: PdfDict | undefined; resHolder: Definition | undefined; fonts: PdfDict | undefined; fontHolder: Definition | undefined } {
  const resIn = inherited(reader, page.node, 'Resources');
  const res = resIn ? reader.resolveWithDefinition(resIn.value) : undefined;
  const resHolder = res?.definition ?? holderOf(reader, resIn?.on);
  const resDict = res?.value instanceof PdfDict ? res.value : undefined;
  const { dict: fonts, holder: fontHolder } = subResource(reader, resDict, resHolder, 'Font');
  return { resDict, resHolder, fonts, fontHolder };
}

/** A dictionary of the resources (/Font, /ColorSpace) with the definition that holds its direct strings. */
function subResource(reader: Reader, resDict: PdfDict | undefined, resHolder: Definition | undefined, key: string): { dict: PdfDict | undefined; holder: Definition | undefined } {
  const found = resDict ? reader.resolveWithDefinition(resDict.get(key)) : undefined;
  return { dict: found?.value instanceof PdfDict ? found.value : undefined, holder: found?.definition ?? resHolder };
}

/** The name the stamp's font takes in the page's new /Font. */
export function* fontNameOf(reader: Reader, page: StampPage): Generator<void, string, void> {
  return yield* fontNameFor(resourcesOf(reader, page).fonts);
}

const DEFAULT_KEY = { gray: 'DefaultGray', rgb: 'DefaultRGB', cmyk: 'DefaultCMYK' } as const;

/**
 * Whether the page's resources in force give a default colour space (/DefaultGray, /DefaultRGB, /DefaultCMYK) for the
 * device space `space`: one that a reader would draw the stamp's device colour in. A key whose value is null (or a
 * reference to nothing) gives none.
 */
export function defaultCatches(reader: Reader, page: StampPage, space: 'gray' | 'rgb' | 'cmyk'): boolean {
  const { resDict, resHolder } = resourcesOf(reader, page);
  const spaces = subResource(reader, resDict, resHolder, 'ColorSpace').dict;
  const value = spaces?.get(DEFAULT_KEY[space]);
  return value !== undefined && reader.resolve(value) !== null;
}

/** The name the stamp's colour space takes in the page's new /ColorSpace. */
export function* colourSpaceNameOf(reader: Reader, page: StampPage): Generator<void, string, void> {
  const { resDict, resHolder } = resourcesOf(reader, page);
  return yield* nameFor(subResource(reader, resDict, resHolder, 'ColorSpace').dict);
}

/**
 * The new version of a page: every key of the page in force kept, except /Contents (wrapped, the stamp after) and
 * /Resources (a new direct dictionary with the stamp's font, and its colour space when `parts.colourSpace` is given);
 * inherited boxes and rotation written on it, and the media box readers default to when it has none. Strings are held
 * plain. A step every 1,024 entries or values copied.
 */
export function* pageVersion(
  reader: Reader,
  page: StampPage,
  parts: { open: PdfRef; close: PdfRef; stamp: PdfRef; font: PdfRef; colourSpace?: PdfValue | undefined },
  geometry: PageGeometry | undefined,
): Generator<void, { dict: PdfDict; fontName: string }, void> {
  const due = stepEvery();
  const node = page.node;
  const own = node.node;
  const ownHolder = holderOf(reader, node);
  const kept = own.entries.filter(([k]) => k !== 'Contents' && k !== 'Resources' && !(k === 'MediaBox' && !geometry)); // an unusable box is replaced below
  const entries = yield* plainEntries(reader, kept, ownHolder, due);
  for (const key of ['MediaBox', 'CropBox', 'Rotate'] as const) {
    if (own.has(key) || (key === 'MediaBox' && !geometry)) continue;
    const found = inherited(reader, node, key);
    if (found) entries.push([key, yield* plain(reader, found.value, holderOf(reader, found.on), due)]);
  }
  if (!geometry) entries.push(['MediaBox', [...DEFAULT_MEDIA_BOX]]);

  // Resources: those in force, copied shallowly, /Font copied shallowly with the stamp's font.
  const { resDict, resHolder, fonts, fontHolder } = resourcesOf(reader, page);
  const fontName = yield* fontNameFor(fonts);
  const fontEntries = yield* plainEntries(reader, fonts?.entries ?? [], fontHolder, due);
  fontEntries.push([fontName, parts.font]);
  const replaced = (k: string): boolean => k === 'Font' || (parts.colourSpace !== undefined && k === 'ColorSpace');
  const resEntries = yield* plainEntries(reader, (resDict?.entries ?? []).filter(([k]) => !replaced(k)), resHolder, due);
  resEntries.push(['Font', new PdfDict(fontEntries)]);
  if (parts.colourSpace !== undefined) {
    // /ColorSpace the same way, with the stamp's colour space under a name it does not have.
    const { dict: spaces, holder: spaceHolder } = subResource(reader, resDict, resHolder, 'ColorSpace');
    const spaceEntries = yield* plainEntries(reader, spaces?.entries ?? [], spaceHolder, due);
    spaceEntries.push([yield* nameFor(spaces), parts.colourSpace]);
    resEntries.push(['ColorSpace', new PdfDict(spaceEntries)]);
  }
  entries.push(['Resources', new PdfDict(resEntries)]);

  const originals: PdfValue[] = [];
  for (const v of contentsOf(reader, own.get('Contents'))) originals.push(yield* plain(reader, v, ownHolder, due));
  entries.push(['Contents', hasContents(page) ? [parts.open, ...originals, parts.close, parts.stamp] : [parts.stamp]]);
  return { dict: new PdfDict(entries), fontName };
}

/** The new version of the node holding direct pages: its /Kids with each direct page replaced by its version. */
export function* nodeVersion(reader: Reader, parent: PageNode, versions: ReadonlyMap<number, PdfDict>): Generator<void, PdfDict, void> {
  const due = stepEvery();
  const holder = holderOf(reader, parent);
  const kids = reader.resolve(parent.node.get('Kids'));
  const list: PdfValue[] = [];
  if (Array.isArray(kids)) {
    for (let i = 0; i < kids.length; i += 1) {
      if (due()) yield;
      list.push(versions.get(i) ?? (yield* plain(reader, kids[i], holder, due)));
    }
  }
  const entries: [string, PdfValue][] = [];
  for (const [k, v] of parent.node.entries) entries.push([k, k === 'Kids' ? list : yield* plain(reader, v, holder, due)]);
  return new PdfDict(entries);
}

/**
 * Refuses a new page or node version that the reading would refuse: one with more values than `maxObjectValues`,
 * counted as the reading counts them (every value, arrays and dictionaries included, keys not). Merged resources of
 * several objects can pass the limit together though each was within it. Stops counting at the limit.
 */
export function* checkObjectValues(value: PdfValue, work: Work): Generator<void, void, void> {
  const limit = work.limits.maxObjectValues;
  let count = 0;
  const stack: PdfValue[] = [value];
  while (stack.length > 0) {
    const v = stack.pop()!;
    count += 1;
    if (count > limit) throw limitError('maxObjectValues', limit, 'a stamped page would have more values than one object may have');
    if ((count & 1023) === 0) {
      work.checkpoint();
      yield;
    }
    if (Array.isArray(v)) for (const x of v) stack.push(x);
    else if (v instanceof PdfDict && !v.stream) for (const [, x] of v.entries) stack.push(x);
  }
}
