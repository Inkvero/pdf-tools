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
  const checks = new TreeChecks(reader, work);
  /** For each node whose /Kids holds pages written directly: the index of each such page in it. */
  const kidIndex = new Map<PdfDict, Map<PdfDict, number>>();
  for (let i = 0; i < leaves.length; i += 1) {
    const leaf = leaves[i];
    if ((i & 1023) === 0) {
      work.checkpoint();
      yield;
    }
    // A stream among /Kids (an image, say) is no page to any reader: written again as a page, it would lose its data.
    if (leaf.node.stream) continue;
    // What the page inherits, found here in steps: a deep tree is walked up once per key, and later look-ups are kept.
    for (const key of INHERITED_KEYS) yield* checks.inherit(leaf, key);
    yield* checks.checkResources(leaf, i + 1);
    yield* checks.checkRegular(leaf, i + 1);
    // Without a usable media box, readers draw the page at their default size; beside a usable crop box some take
    // the crop box instead, and the default box the new version writes would bring in a crop box others ignored.
    if (!boxOf(reader, inherited(reader, leaf, 'MediaBox')?.value) && boxOf(reader, inherited(reader, leaf, 'CropBox')?.value)) throw pageTreeDamaged('cropWithoutMedia', i + 1);
    if (leaf.via instanceof PdfRef) {
      // A page object met again: its paths must agree (the first was checked against its /Parent already).
      const first = seen.get(leaf.via.num);
      if (first) {
        if (!(yield* checks.sameInherited(first, leaf))) throw pageTreeDamaged('twoPaths', i + 1);
        continue;
      }
      yield* checks.checkParent(leaf, i + 1);
      yield* checks.checkTypes(leaf, i + 1);
      seen.set(leaf.via.num, leaf);
      const holder = reader.inForce(leaf.via.num);
      pages.push({ num: leaf.via.num, gen: holder?.gen ?? leaf.via.gen, node: leaf, holder, direct: undefined });
      continue;
    }
    // A page written in its parent's /Kids: stamped through a new version of the parent.
    const parent = leaf.up;
    if (!parent || !(parent.via instanceof PdfRef)) throw damaged('a page that is neither an object nor in the /Kids of one');
    if (directSeen.has(leaf.node)) continue;
    yield* checks.checkParent(leaf, i + 1);
    yield* checks.checkTypes(leaf, i + 1);
    directSeen.add(leaf.node);
    let indexOf = kidIndex.get(parent.node);
    if (!indexOf) {
      indexOf = new Map();
      kidIndex.set(parent.node, indexOf);
      const kids = reader.resolve(parent.node.get('Kids'));
      if (Array.isArray(kids)) {
        for (let k = 0; k < kids.length; k += 1) {
          if (checks.due()) {
            work.checkpoint();
            yield;
          }
          const kid = kids[k];
          if (kid instanceof PdfDict && !indexOf.has(kid)) indexOf.set(kid, k);
        }
      }
    }
    const index = indexOf.get(leaf.node) ?? -1;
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
  irregular: 'a page that readers read differently',
  cropWithoutMedia: 'a page with a /CropBox but no usable /MediaBox',
  untyped: 'a page or page tree node without the /Type its place in the tree requires',
} as const;

const pageTreeDamaged = (kind: keyof typeof PAGE_TREE_REASONS, page: number): PdfToolsError =>
  new PdfToolsError('DAMAGED', `the file is damaged: ${PAGE_TREE_REASONS[kind]} (page ${page})`, { reason: PAGE_TREE_REASONS[kind], page });

/** The attributes a page inherits; two paths to one page object must give it the same. */
const INHERITED_KEYS = ['MediaBox', 'CropBox', 'Rotate', 'Resources'] as const;

/** The most /Parent links followed up from a page. */
const MAX_PARENT_CHAIN = 256;

/** What the /Parent links from a dictionary lead to for one key: the value and how many links away it is. */
interface ParentFound {
  links: number;
  value: PdfValue | undefined;
}
const NOT_FOUND: ParentFound = { links: Infinity, value: undefined };

/**
 * The page-tree checks of one call. Each dictionary's /Parent chain is followed once per key, each pair of values once
 * compared: a tree whose pages share nodes, chains or equal values costs no more than one whose pages do not. The work
 * is counted across the checks, with a step every 4,096 values or links.
 */
/** Whether `dict`'s /Type (resolved) is the name `name`. */
function typed(reader: Reader, dict: PdfDict, name: string): boolean {
  const t = reader.resolve(dict.get('Type'));
  return t instanceof PdfName && t.name === name;
}

class TreeChecks {
  private ticks = 0;
  private readonly parents = new Map<string, Map<PdfDict, ParentFound>>();
  private readonly equal = new Map<object, Set<object>>();
  /** The nodes found held by definitions every reader reads alike. */
  private readonly regular = new Set<PageNode>();
  /** The nodes below the root found typed /Pages. */
  private readonly typed = new Set<PageNode>();

  private readonly reader: Reader;
  private readonly work: Work;

  constructor(reader: Reader, work: Work) {
    this.reader = reader;
    this.work = work;
  }

  /** Whether a step is due: once every 4,096 calls. */
  due(): boolean {
    return (++this.ticks & 4095) === 0;
  }

  /**
   * A page whose /Parent links lead to another inherited /MediaBox, /CropBox, /Rotate or /Resources than the nodes
   * whose /Kids reach it: readers that inherit through /Parent and those that inherit through /Kids then show the page
   * differently (a /Parent naming another node, a /Parent written as a dictionary, a root of the tree with a /Parent).
   * Only a value found through /Parent counts: a page or node without /Parent is not refused.
   */
  *checkParent(leaf: PageNode, page: number): Generator<void, void, void> {
    for (const key of INHERITED_KEYS) {
      const found = yield* this.throughParent(leaf.node, key);
      if (found === undefined) continue;
      const kids = inherited(this.reader, leaf, key);
      if (kids === undefined || !(yield* this.sameValue(found, kids.value, 0))) throw pageTreeDamaged('parent', page);
    }
  }

  /**
   * The value of `key` on `dict` or the nearest dictionary its /Parent links lead to, at most MAX_PARENT_CHAIN - 1
   * links away; null counts as absent. Each dictionary's distance to its nearest value is kept, so a chain is followed
   * once whatever number of pages lead into it.
   */
  private *throughParent(dict: PdfDict, key: string): Generator<void, PdfValue | undefined, void> {
    let memo = this.parents.get(key);
    if (!memo) {
      memo = new Map();
      this.parents.set(key, memo);
    }
    const path: PdfDict[] = [];
    const onPath = new Set<PdfDict>();
    let end: ParentFound = NOT_FOUND;
    for (let d: PdfDict | undefined = dict; d; ) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      const known = memo.get(d);
      if (known) {
        end = known;
        break;
      }
      // Met again on this chain (a loop) without a value: none of its dictionaries leads to one.
      if (onPath.has(d)) break;
      const value = d.get(key);
      if (value !== undefined && this.reader.resolve(value) !== null) {
        end = { links: 0, value };
        memo.set(d, end);
        break;
      }
      path.push(d);
      onPath.add(d);
      const up = this.reader.resolve(d.get('Parent'));
      d = up instanceof PdfDict ? up : undefined;
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      memo.set(path[i], end.value === undefined ? NOT_FOUND : { links: end.links + (path.length - i), value: end.value });
    }
    const found = memo.get(dict)!;
    return found.links < MAX_PARENT_CHAIN ? found.value : undefined;
  }

  /** A page whose /Resources is not a dictionary while a node above has one: readers differ on whether it inherits them. */
  /**
   * The page and every node above it that is an object of its own: none may be held by a definition of syntax readers
   * read differently (nor an object stream of such syntax), as the new version of the page or of its node would be
   * written as this reading reads it. Each node is looked at once.
   */
  *checkRegular(leaf: PageNode, page: number): Generator<void, void, void> {
    for (let n: PageNode | undefined = leaf; n && !this.regular.has(n); n = n.up) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      if (n.via instanceof PdfRef) {
        for (let d = this.reader.inForce(n.via.num); d; d = d.container) if (d.irregular) throw pageTreeDamaged('irregular', page);
      }
      this.regular.add(n);
    }
  }

  /**
   * A page that is a /Kids entry must be typed /Page, and every node between the root and it /Pages (a missing /Type
   * counts as another): readers that go by /Type take such an entry for something else, or skip it. The root is no
   * /Kids entry and is not looked at. Each node is looked at once.
   */
  *checkTypes(leaf: PageNode, page: number): Generator<void, void, void> {
    if (leaf.up && !typed(this.reader, leaf.node, 'Page')) throw pageTreeDamaged('untyped', page);
    for (let n = leaf.up; n?.up && !this.typed.has(n); n = n.up) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      if (!typed(this.reader, n.node, 'Pages')) throw pageTreeDamaged('untyped', page);
      this.typed.add(n);
    }
  }

  *checkResources(leaf: PageNode, page: number): Generator<void, void, void> {
    const own = leaf.node.get('Resources');
    if (own === undefined || this.reader.resolve(own) instanceof PdfDict) return;
    const path: PageNode[] = [];
    let above = false;
    for (let n = leaf.up; n; n = n.up) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      const known = resourcesAbove.get(n);
      if (known !== undefined) {
        above = known;
        break;
      }
      path.push(n);
      if (this.reader.resolve(n.node.get('Resources')) instanceof PdfDict) {
        above = true;
        break;
      }
    }
    for (let i = 0; i < path.length; i += 1) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      resourcesAbove.set(path[i], above);
    }
    if (above) throw pageTreeDamaged('resources', page);
  }

  /** `inherited` in steps: what it finds for the page and each node on the way is kept for later look-ups. */
  *inherit(page: PageNode, key: string): Generator<void, void, void> {
    const path: PageNode[] = [];
    let found: Inherited | null = null;
    for (let n: PageNode | undefined = page; n; n = n.up) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      const known = inheritedMemo.get(n)?.get(key);
      if (known !== undefined) {
        found = known;
        break;
      }
      path.push(n);
      const value = n.node.get(key);
      if (value !== undefined && this.reader.resolve(value) !== null) {
        found = { value, on: n };
        break;
      }
    }
    for (let i = 0; i < path.length; i += 1) {
      if (this.due()) {
        this.work.checkpoint();
        yield;
      }
      keep(path[i], key, found);
    }
  }

  /** Whether two paths to one page object give it the same inherited /MediaBox, /CropBox, /Rotate and /Resources. */
  *sameInherited(a: PageNode, b: PageNode): Generator<void, boolean, void> {
    for (const key of INHERITED_KEYS) {
      const x = inherited(this.reader, a, key);
      const y = inherited(this.reader, b, key);
      if (x === undefined || y === undefined) {
        if (x !== y) return false;
        continue;
      }
      if (!(yield* this.sameValue(x.value, y.value, 0))) return false;
    }
    return true;
  }

  /**
   * Equal values: one object by reference, or direct values written alike (references within compared by number).
   * Two values found equal are not compared again.
   */
  private *sameValue(a: PdfValue, b: PdfValue, depth: number): Generator<void, boolean, void> {
    if (this.due()) {
      this.work.checkpoint();
      yield;
    }
    if (a === b) return true;
    if (a instanceof PdfRef && b instanceof PdfRef) return a.num === b.num && a.gen === b.gen;
    if (depth === 0) {
      const x = this.reader.resolve(a);
      const y = this.reader.resolve(b);
      if (x === y) return true;
      const pair = typeof x === 'object' && x !== null && typeof y === 'object' && y !== null;
      if (pair && (this.equal.get(x)?.has(y) || this.equal.get(y)?.has(x))) return true;
      const same = yield* this.sameValue(x, y, 1);
      if (same && pair) {
        let set = this.equal.get(x);
        if (!set) {
          set = new Set();
          this.equal.set(x, set);
        }
        set.add(y);
      }
      return same;
    }
    if (depth > 8 || a instanceof PdfRef || b instanceof PdfRef) return false;
    if (a instanceof PdfName && b instanceof PdfName) return a.name === b.name;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) if (!(yield* this.sameValue(a[i], b[i], depth + 1))) return false;
      return true;
    }
    if (a instanceof PdfDict && b instanceof PdfDict) {
      if (a.stream || b.stream || a.entries.length !== b.entries.length) return false;
      for (let i = 0; i < a.entries.length; i += 1) {
        const [k, v] = a.entries[i];
        if (k !== b.entries[i][0] || !(yield* this.sameValue(v, b.entries[i][1], depth + 1))) return false;
      }
      return true;
    }
    return false;
  }
}

/** For each node: whether it or a node above it has a /Resources dictionary. */
const resourcesAbove = new WeakMap<PageNode, boolean>();

interface Inherited {
  value: PdfValue;
  on: PageNode;
}

/** For each node and key: what `inherited` gives (null: nothing). */
const inheritedMemo = new WeakMap<PageNode, Map<string, Inherited | null>>();

/**
 * The value of `key` on the page or the nearest node above it; a null value (or a reference to none) counts as absent.
 * Kept for each node on the way, so a deep tree is walked up once per key, not once per page.
 */
function inherited(reader: Reader, page: PageNode, key: string): Inherited | undefined {
  const path: PageNode[] = [];
  let found: Inherited | null = null;
  for (let n: PageNode | undefined = page; n; n = n.up) {
    const known = inheritedMemo.get(n)?.get(key);
    if (known !== undefined) {
      found = known;
      break;
    }
    path.push(n);
    const value = n.node.get(key);
    if (value !== undefined && reader.resolve(value) !== null) {
      found = { value, on: n };
      break;
    }
  }
  for (const n of path) keep(n, key, found);
  return found ?? undefined;
}

/** Keeps what `inherited` found for `key` for a node. */
function keep(n: PageNode, key: string, found: Inherited | null): void {
  let memo = inheritedMemo.get(n);
  if (!memo) {
    memo = new Map();
    inheritedMemo.set(n, memo);
  }
  memo.set(key, found);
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
  /** The marked-content sequences (BMC, BDC) still open at the end: closed before the stamp, so none can hide it. */
  marked: number;
}

/** The most `q` opened before a page's contents, and the most left open after them; contents that need more are `DAMAGED`. */
export const MAX_WRAP = 1024;
/** Content bytes walked between two checks of the time limit and the abort, each followed by a step (and every 1,024 streams). */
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
  let marked = 0;
  // Lexical state carried from one stream to the next.
  let mode: LexMode = 'normal';
  let parens = 0;
  let escape = false;
  let nesting = 0; // arrays and dictionaries
  let token = '';
  let imageDict = false; // between BI and ID
  let eiState = 0; // inline image data: 0 data, 1 after white space, 2 after "E", 3 after "EI"
  // The inline image being walked: the words of its dictionary, then what its data shows of where it ends.
  let imageWords: string[] = [];
  let image = newImageEnd(undefined);
  // After an inline image's EI: the next word must be an operator or an operand, as pdf.js requires to end it there.
  let afterImage = false;
  let longWord = false;
  // At a stream boundary: what the stream ended in ('open': a comment, string or inline image; 'word': a word that a
  // reader joining the streams would join with the next one), checked against the next stream's first byte.
  let edge: 'open' | 'word' | undefined;
  const operator = (word: string): void => {
    if (nesting > 0) return;
    if (imageDict) {
      if (word === 'ID') {
        imageDict = false;
        mode = 'image';
        eiState = -1; // the one white space byte after ID
        image = newImageEnd(expectedEnd(reader, page, imageWords));
        imageWords = [];
      }
      return;
    }
    if (word === 'q') depth += 1;
    else if (word === 'Q') {
      depth -= 1;
      if (depth < lowest) lowest = depth;
    } else if (word === 'BT') inText = true;
    else if (word === 'ET') inText = false;
    else if (word === 'BMC' || word === 'BDC') marked += 1;
    else if (word === 'EMC' && marked > 0) marked -= 1; // an EMC with nothing open: readers ignore it
    else if (word === 'BI') imageDict = true;
  };
  const endToken = (): void => {
    if (token === '') return;
    const name = token.startsWith('/');
    // Every word outside arrays and dictionaries must be one word to every reader (see `readAlike`).
    if (!name && nesting === 0 && (longWord || !readAlike(token))) throw damaged(READ_DIFFERENTLY);
    if (afterImage) {
      afterImage = false;
      if (!(name || NUMBER.test(token) || token === 'true' || token === 'false' || token === 'null' || OPERATORS.has(token))) throw damaged(READ_DIFFERENTLY);
    }
    if (imageDict) imageWords.push(token);
    if (!name && !NUMBER_START.test(token)) operator(token);
    token = '';
    longWord = false;
  };
  /** A delimiter that starts or ends something: after an image's EI, only the start of an operand may follow. */
  const delimiterAfterImage = (c: number): void => {
    if (!afterImage || c === 0x25) return; // a comment: the next word decides
    afterImage = false;
    if (!(c === 0x2f || c === 0x28 || c === 0x3c || c === 0x5b)) throw damaged(READ_DIFFERENTLY);
  };
  let walked = 0;
  let streamsWalked = 0;
  for (const ref of streams) {
    // Streams are counted as well as bytes: many empty streams take time to resolve and decode too.
    if ((++streamsWalked & 1023) === 0) {
      work.checkpoint();
      yield;
    }
    const { value, definition } = reader.resolveWithDefinition(ref);
    if (!(value instanceof PdfDict) || !value.stream) continue;
    // A /Length that is not the length of the data: pdf.js and MuPDF end the data at `endstream`, poppler reads the
    // bytes /Length gives (and on into what follows), so readers do not split the stream alike.
    if (!lengthFits(reader.resolve(value.get('Length')), value.stream.data)) throw damaged(READ_DIFFERENTLY);
    const data = yield* reader.streamData(definition, value);
    // What the stream before ended in: readers that join the streams (poppler) and readers that put an end of line
    // between them (pdf.js) read on differently.
    if (edge === 'open' || (edge === 'word' && data.length > 0 && !isSpace(data[0]) && !isDelimiter(data[0]))) throw damaged(READ_DIFFERENTLY);
    if (data.length > 0) edge = undefined;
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
          if (eiState === 3 && isSpace(c)) {
            mode = 'normal';
            eiState = 0;
            // pdf.js ends the data only at EI followed by a space or an end of line.
            if (c !== 0x20 && c !== 0x0a && c !== 0x0d) throw damaged(READ_DIFFERENTLY);
            imageEnded(image);
            afterImage = true;
            continue;
          }
          imageByte(image, c);
          if (eiState === -1) eiState = 0; // the white space byte after ID
          else if (isSpace(c)) eiState = 1;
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
        // ID must be followed by one white space byte, where the data starts; readers differ on anything else.
        if (imageDict && nesting === 0 && token === 'ID') throw damaged(READ_DIFFERENTLY);
        // A ")" outside a string: pdf.js stops reading the page there, the others read on.
        if (c === 0x29) throw damaged(READ_DIFFERENTLY);
        endToken();
        delimiterAfterImage(c);
        if (imageDict) {
          const marker = imageMarker(c, data[i + 1]);
          if (marker) imageWords.push(marker);
        }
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
      if (token.length <= MAX_WORD) token += String.fromCharCode(c);
      else longWord = true;
    }
    // The stream's end: a comment, string or inline image still open, or a word, would run on into the next stream for
    // some readers and not for others. Our own streams start with an end of line, so the last one ends cleanly.
    if (data.length > 0) edge = (mode as LexMode) !== 'normal' ? 'open' : token !== '' ? 'word' : undefined;
    endToken();
  }
  if ((mode as LexMode) === 'image' && eiState === 3) {
    mode = 'normal';
    imageEnded(image);
  }
  if (mode === 'comment') mode = 'normal';
  if (mode !== 'normal' || nesting > 0 || imageDict) throw damaged('page contents that cannot be ended');
  const extra = -lowest;
  if (extra > MAX_WRAP || depth > MAX_WRAP) throw damaged('page contents that leave more graphics states unbalanced than can be wrapped');
  if (marked > MAX_WRAP) throw damaged('page contents that leave more graphics states unbalanced than can be wrapped');
  return { extra, open: depth, inText, marked };
}

// ---- where an inline image ends ------------------------------------------------------------------------------

/** The `details.reason` of page contents that some reader would split into other operators, or end elsewhere. */
export const READ_DIFFERENTLY = 'page contents that readers read differently';

/** The longest word every reader reads as one (pdf.js stops at a longer one). */
const MAX_WORD = 128;

/** A number every reader reads alike: digits with at most one point, after at most one sign. */
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const NUMBER_START = /^[+\-.\d]/;

/** The words pdf.js's lexer knows, prefixes included, which it does not split further (its operator map). */
const LEXED = new Set(['BM', 'BD', 'fa', 'fal', 'fals', 'false', 'nu', 'nul', 'null', 'true']);

/**
 * Whether every reader reads `word` (not a name) as one word: a number of the plain form, or a word that pdf.js does
 * not split. pdf.js ends a word where the text so far is a known operator and the next byte would make none ("qq" is
 * q and q, "nq" is n and q), and reads a byte outside ASCII before a printable one as a word of its own; poppler and
 * MuPDF read the whole word, and differ from each other on a number written against letters ("1q"). Such words are
 * refused, as is a number with a second point or sign and a word longer than 128 bytes.
 */
function readAlike(word: string): boolean {
  if (NUMBER_START.test(word)) return NUMBER.test(word);
  if (word.length > MAX_WORD) return false;
  const first = word.charCodeAt(0);
  if ((first < 0x20 || first > 0x7f) && word.length > 1 && word.charCodeAt(1) >= 0x20 && word.charCodeAt(1) <= 0x7f) return false;
  let text = word[0];
  for (let i = 1; i < word.length; i += 1) {
    const known = OPERATORS.has(text) || LEXED.has(text);
    if (known && !OPERATORS.has(text + word[i]) && !LEXED.has(text + word[i])) return false;
    text += word[i];
  }
  return true;
}

/** The operators of page content (ISO 32000-2, Annex A), as pdf.js knows them. */
const OPERATORS = new Set(
  ('b B b* B* BDC BI BMC BT BX c cm CS cs d d0 d1 Do DP EI EMC ET EX f F f* G g gs h i ID j J K k l m M MP n q Q re RG rg ri s S ' +
    "SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y ' \"").split(' '),
);

/** Where the readers that do not search for EI end an inline image's data. */
type ExpectedEnd = { length: number } | { mark: 'hex' | 'a85' | 'dct' } | undefined;

/**
 * What the walk has seen of an inline image's data, byte by byte (the data is not kept): enough to say, when its EI
 * is reached, whether the readers that end it otherwise end it there too.
 */
interface ImageEnd {
  expected: ExpectedEnd;
  /** Bytes seen (the data, then the walk's "EI"). */
  n: number;
  /** The two bytes before the current one. */
  b1: number;
  b2: number;
  /** "EI" followed by white space met in the data. */
  earlyEi: boolean;
  /** The indexes of the last three bytes that are not white space. */
  last: [number, number, number];
  /** The index of the end mark: the first ">" (ASCIIHex), the ">" of the first "~>" (ASCII85), the D9 of the first FF D9 (DCT). */
  mark: number;
}

const newImageEnd = (expected: ExpectedEnd): ImageEnd => ({ expected, n: 0, b1: -1, b2: -1, earlyEi: false, last: [-1, -1, -1], mark: -1 });

function imageByte(im: ImageEnd, c: number): void {
  if (im.b2 === 0x45 && im.b1 === 0x49 && isSpace(c)) im.earlyEi = true;
  if (!isSpace(c)) im.last = [im.n, im.last[0], im.last[1]];
  if (im.mark < 0 && im.expected && 'mark' in im.expected) {
    const m = im.expected.mark;
    // ASCIIHex ends at ">", ASCII85 at "~>", a JPEG at its EOI marker (FF D9).
    if ((m === 'hex' && c === 0x3e) || (m === 'a85' && c === 0x3e && im.b1 === 0x7e) || (m === 'dct' && c === 0xd9 && im.b1 === 0xff)) im.mark = im.n;
  }
  im.b2 = im.b1;
  im.b1 = c;
  im.n += 1;
}

/**
 * At the walk's end of an inline image (its "EI", the last two bytes seen): refused when the data holds "EI" and white
 * space before it, or when the length from width and height, or the filter's end mark, ends the data elsewhere: only
 * white space may lie between that end and the walk's "EI".
 */
function imageEnded(im: ImageEnd): void {
  const e = im.n - 2; // the index of the E
  const before = im.last[2]; // the last byte before "EI" that is not white space
  if (im.earlyEi) throw damaged(READ_DIFFERENTLY);
  const x = im.expected;
  if (!x) return;
  if ('length' in x) {
    if (x.length > e || before >= x.length) throw damaged(READ_DIFFERENTLY);
  } else if (im.mark < 0 || im.mark >= e || before > im.mark) throw damaged(READ_DIFFERENTLY);
}

/** A delimiter in an inline image's dictionary, as a word that keeps the dictionary's shape (none for the others). */
function imageMarker(c: number, next: number | undefined): string | undefined {
  if (c === 0x3c) return next === 0x3c ? '<<' : '<hex>';
  if (c === 0x3e) return next === 0x3e ? '>>' : undefined;
  if (c === 0x28) return '(string)';
  if (c === 0x5b) return '[';
  if (c === 0x5d) return ']';
  return undefined;
}

const KEYS: Record<string, string> = { W: 'W', Width: 'W', H: 'H', Height: 'H', BPC: 'BPC', BitsPerComponen: 'BPC', BitsPerComponent: 'BPC', CS: 'CS', ColorSpace: 'CS', F: 'F', Filter: 'F', IM: 'IM', ImageMask: 'IM' };
const DEVICE_COMPONENTS: Record<string, number> = { G: 1, DeviceGray: 1, CalGray: 1, RGB: 3, DeviceRGB: 3, CalRGB: 3, Lab: 3, CMYK: 4, DeviceCMYK: 4 };

/**
 * Where the readers that do not search for EI end an inline image, from the words of its dictionary: the length from
 * width, height, bits and components for unfiltered data, the end mark for ASCIIHex and ASCII85 data; undefined where
 * neither applies or cannot be known.
 */
function expectedEnd(reader: Reader, page: StampPage, words: string[]): ExpectedEnd {
  const values = new Map<string, string | string[]>();
  for (let i = 0; i < words.length - 1; ) {
    const key = words[i];
    i += 1;
    if (!key.startsWith('/')) continue;
    const name = KEYS[key.slice(1)];
    const open = words[i];
    let value: string | string[] | undefined;
    if (open === '[' || open === '<<') {
      const close = open === '[' ? ']' : '>>';
      const list: string[] = [];
      let depth = 0;
      for (; i < words.length; i += 1) {
        if (words[i] === open) depth += 1;
        else if (words[i] === close && --depth === 0) break;
        else if (depth === 1) list.push(words[i]);
      }
      i += 1;
      value = open === '[' ? list : undefined;
    } else {
      value = open;
      i += 1;
    }
    if (name && value !== undefined && !values.has(name)) values.set(name, value);
  }
  const filter = values.get('F');
  const first = Array.isArray(filter) ? filter[0] : filter;
  if (first !== undefined) {
    if (first === '/AHx' || first === '/ASCIIHexDecode') return { mark: 'hex' };
    if (first === '/A85' || first === '/ASCII85Decode') return { mark: 'a85' };
    if (first === '/DCT' || first === '/DCTDecode') return { mark: 'dct' };
    return undefined;
  }
  const whole = (v: string | string[] | undefined): number | undefined => {
    const n = typeof v === 'string' ? Number(v) : NaN;
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const width = whole(values.get('W'));
  const height = whole(values.get('H'));
  const mask = values.get('IM') === 'true';
  const bits = mask ? 1 : whole(values.get('BPC'));
  const components = mask ? 1 : componentsOf(reader, page, values.get('CS'));
  if (!width || !height || !bits || ![1, 2, 4, 8, 16].includes(bits) || !components) return undefined;
  return { length: Math.ceil((width * components * bits) / 8) * height };
}

/** The components of an inline image's colour space: a device or calibrated space, an indexed one, or a resource. */
function componentsOf(reader: Reader, page: StampPage, cs: string | string[] | undefined): number | undefined {
  if (Array.isArray(cs)) return cs[0] === '/I' || cs[0] === '/Indexed' ? 1 : cs[0] ? DEVICE_COMPONENTS[cs[0].slice(1)] : undefined;
  if (cs === undefined || !cs.startsWith('/')) return undefined;
  const own = DEVICE_COMPONENTS[cs.slice(1)];
  if (own) return own;
  const { resDict } = resourcesOf(reader, page);
  const spaces = reader.resolve(resDict?.get('ColorSpace'));
  return spaces instanceof PdfDict ? resourceComponents(reader, reader.resolve(spaces.get(cs.slice(1)))) : undefined;
}

/** The components of a colour space resource; undefined for a pattern or what cannot be known. */
function resourceComponents(reader: Reader, space: PdfValue): number | undefined {
  if (space instanceof PdfName) return DEVICE_COMPONENTS[space.name];
  if (!Array.isArray(space)) return undefined;
  const family = reader.resolve(space[0]);
  if (!(family instanceof PdfName)) return undefined;
  if (family.name === 'Indexed' || family.name === 'I' || family.name === 'Separation') return 1;
  if (family.name === 'DeviceN') {
    const names = reader.resolve(space[1]);
    return Array.isArray(names) && names.length > 0 ? names.length : undefined;
  }
  if (family.name === 'ICCBased') {
    const stream = reader.resolve(space[1]);
    const n = stream instanceof PdfDict ? reader.resolve(stream.get('N')) : undefined;
    return n === 1 || n === 3 || n === 4 ? n : undefined;
  }
  return DEVICE_COMPONENTS[family.name];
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
  `\n${wrap.inText ? 'ET\n' : ''}${wrap.marked > 0 ? `${Array.from({ length: wrap.marked }, () => 'EMC').join(' ')}\n` : ''}${Array.from({ length: 1 + wrap.extra + wrap.open }, () => 'Q').join(' ')}\n`;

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

/**
 * Whether a stream's /Length (resolved) ends its data where every reader ends it: the length of the data, or of the
 * data without the one end of line before `endstream` (the reading keeps that end of line when it found the end by
 * looking for `endstream`, as for a /Length by reference not known when the stream was read). Exact, and no scan.
 */
function lengthFits(length: unknown, data: Uint8Array): boolean {
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return false;
  const extra = data.length - length;
  if (extra === 0) return true;
  if (extra === 1) return data[length] === 0x0a || data[length] === 0x0d;
  return extra === 2 && data[length] === 0x0d && data[length + 1] === 0x0a;
}

/** The `DAMAGED` reason for a page whose resources, or their /Font, readers read differently. */
export const RESOURCES_READ_DIFFERENTLY = 'page resources that readers read differently';

/**
 * The resources in force for a page and their /Font, each with the definition that holds its direct strings. The
 * new version of the page copies them into one dictionary, as this reading reads them: resources or a /Font that is
 * a stream (where readers want a dictionary, and the reading took the stream's dictionary), or that a definition of
 * syntax readers read differently holds, are `DAMAGED` (`RESOURCES_READ_DIFFERENTLY`).
 */
function resourcesOf(reader: Reader, page: StampPage): { resDict: PdfDict | undefined; resHolder: Definition | undefined; fonts: PdfDict | undefined; fontHolder: Definition | undefined } {
  const resIn = inherited(reader, page.node, 'Resources');
  const res = resIn ? reader.resolveWithDefinition(resIn.value) : undefined;
  const resHolder = res?.definition ?? holderOf(reader, resIn?.on);
  const resDict = res?.value instanceof PdfDict ? res.value : undefined;
  if (resDict && (resDict.stream || resHolder?.irregular)) throw damaged(RESOURCES_READ_DIFFERENTLY);
  const { dict: fonts, holder: fontHolder } = subResource(reader, resDict, resHolder, 'Font');
  if (fonts && (fonts.stream || fontHolder?.irregular)) throw damaged(RESOURCES_READ_DIFFERENTLY);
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
