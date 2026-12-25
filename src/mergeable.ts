// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The form of an input a merge accepts, decided in advance: every entry of the catalog and of a page dictionary
// is in a table below, as kept, left out (and reported), or refused; a key in no table is refused. What the
// pages reach is checked object by object as it is copied (see `InputRules`). Nothing is repaired: an input
// outside the form is refused with `NOT_MERGEABLE` (or `DAMAGED`, `ENCRYPTED`), never changed into it.
//
// The checks run in a fixed order, so an input outside the form in several ways is always refused for the same
// one: encryption; damage the reading found; signatures; active content; the catalog's entries; that there are
// pages; each page; then each object the pages reach, in the order the copy reaches them.

import type { Analysis, PageNode } from './document.ts';
import { damaged, notMergeable, PdfToolsError } from './errors.ts';
import { wholeObject } from './page-image.ts';
import type { Definition, Reader } from './reader.ts';
import type { ActiveKind, MergeClaim, MergeDrop, MergeDropKind, MergeDropReason } from './types.ts';
import { isName, PdfDict, PdfName, PdfRef, PdfString, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

/** What is done with one entry of a dictionary. */
type Rule =
  /** Copied as it is (a page's inherited attributes are also made explicit on it). */
  | { do: 'keep' }
  /** Left out of the result and reported. */
  | { do: 'drop'; kind: MergeDropKind; reason: MergeDropReason }
  /** The input is refused, with this reason (and the key named). */
  | { do: 'refuse'; reason: string }
  /** Decided by what the entry holds (see `readCatalog`). */
  | { do: 'look' };

const keep: Rule = { do: 'keep' };
const drop = (kind: MergeDropKind, reason: MergeDropReason = 'document-level'): Rule => ({ do: 'drop', kind, reason });
const refuse = (reason: string): Rule => ({ do: 'refuse', reason });
const look: Rule = { do: 'look' };

/** Every key of the catalog (ISO 32000-2, table 29), and what a merge does with it. */
export const CATALOG_KEYS: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  // The merged file's own catalog takes the place of each input's.
  ['Type', keep],
  // The pages, under the merged page tree.
  ['Pages', keep],
  // The merged file has a version and extensions of its own.
  ['Version', drop('version')],
  ['Extensions', drop('version')],
  // Document-level navigation and settings a merged print file does not carry.
  ['PageLabels', drop('page-labels')],
  ['Dests', drop('named-destinations')],
  ['Outlines', drop('outline')],
  ['Threads', drop('threads')],
  ['ViewerPreferences', drop('viewer-settings')],
  ['PageLayout', drop('viewer-settings')],
  ['PageMode', drop('viewer-settings')],
  ['PieceInfo', drop('application-data')],
  // Each name tree is left out (attachments named); an empty one without a report entry. A script is refused
  // before as active content.
  ['Names', look],
  // A destination or a go-to action is left out; any other action refused.
  ['OpenAction', look],
  // Attachments: their names are reported.
  ['AF', drop('attachments')],
  // The logical structure is not carried: the result is not tagged (marked content stays in the pages).
  ['StructTreeRoot', drop('structure', 'structure')],
  ['MarkInfo', drop('structure', 'structure')],
  // The document's metadata: a merged file that claims PDF/A has XMP metadata of its own. Its output intents and
  // language: a merged file that claims PDF/A carries the first input's output intent, and any merged file the
  // language every input has; what it does not carry is reported (see `Findings.dropped`).
  ['Metadata', drop('metadata')],
  ['OutputIntents', drop('output-intents')],
  ['Lang', drop('language')],
  // A form: its fields merge by name, and dropping its widgets loses what they show (an empty form is left out).
  ['AcroForm', look],
  ['NeedsRendering', refuse('form')],
  // Actions on opening, closing or printing the document.
  ['AA', refuse('action')],
  // Optional content: leaving it out changes what is shown.
  ['OCProperties', refuse('optional-content')],
  // Signatures and what goes with them: a merge breaks a signature.
  ['Perms', refuse('signature')],
  ['DSS', refuse('signature')],
  ['Legal', refuse('signature')],
  // The base of relative links: without it, links kept would lead elsewhere.
  ['URI', refuse('catalog-key')],
  // A portfolio (its content is its files), what a reader must support, document parts, web capture data.
  ['Collection', refuse('catalog-key')],
  ['Requirements', refuse('catalog-key')],
  ['DPartRoot', refuse('catalog-key')],
  ['SpiderInfo', refuse('catalog-key')],
]);

/** Every key of a page dictionary (ISO 32000-2, table 31), and what a merge does with it. */
export const PAGE_KEYS: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['Type', keep],
  // Written anew: it leads to the merged page tree.
  ['Parent', keep],
  ['LastModified', keep],
  // Inherited attributes, made explicit on each page.
  ['Resources', keep],
  ['MediaBox', keep],
  ['CropBox', keep],
  ['Rotate', keep],
  // What the page shows and how it is shown, printed and navigated within itself.
  ['BleedBox', keep],
  ['TrimBox', keep],
  ['ArtBox', keep],
  ['BoxColorInfo', keep],
  ['Contents', keep],
  ['Group', keep],
  ['Annots', keep],
  ['Tabs', keep],
  ['UserUnit', keep],
  ['VP', keep],
  ['Dur', keep],
  ['Trans', keep],
  ['ID', keep],
  ['PZ', keep],
  ['TemplateInstantiated', keep],
  // Page data no print needs (page XMP can hold personal data).
  ['Thumb', drop('thumbnails', 'page-data')],
  ['B', drop('beads', 'page-data')],
  ['PieceInfo', drop('application-data', 'page-data')],
  ['Metadata', drop('page-metadata', 'page-data')],
  ['AF', drop('attachments', 'page-data')],
  // The page's place in the logical structure, which is not carried.
  ['StructParents', drop('structure', 'structure')],
  // Actions when the page opens or closes.
  ['AA', refuse('action')],
  // Links to other pages' separations, navigation steps, page-level output intents and document parts.
  ['SeparationInfo', refuse('page-key')],
  ['PresSteps', refuse('page-key')],
  ['OutputIntents', refuse('page-key')],
  ['DPart', refuse('page-key')],
]);

/** The page entries the copy leaves out (besides `/Parent`, which it writes anew). */
export const PAGE_DROPS: ReadonlySet<string> = new Set([...PAGE_KEYS].filter(([, r]) => r.do === 'drop').map(([k]) => k));

/**
 * Active content that refuses an input: every kind counted but links (`uriOther` counts some of the same links as
 * `uri`), embedded files and the open action (decided on its own).
 */
const ACCEPTED_ACTIVE = new Set<ActiveKind>(['uri', 'uriOther', 'embeddedFile', 'openAction']);

/** What a reference into the catalog or a page tree node does, from what the pages reach: refused. */
const PAGE_TREE_REFERENCE: 'refuse' | 'null' = 'refuse';

/** The order of the report's entries. */
const KIND_ORDER: readonly MergeDropKind[] = [
  'outline', 'page-labels', 'named-destinations', 'attachments', 'name-trees', 'viewer-settings', 'document-info', 'open-action', 'structure', 'metadata',
  'output-intents', 'language', 'version', 'threads', 'application-data', 'thumbnails', 'page-metadata', 'beads', 'link-destinations',
];
const REASON_ORDER: readonly MergeDropReason[] = ['document-level', 'structure', 'page-data', 'named-destination'];

/** What the merged file carries of the entries an input's catalog holds, known only once every input is in. */
export interface Carried {
  /** An output intent equal to the input's (the merged file claims PDF/A). */
  outputIntents: boolean;
  /** The input's `/Lang` (every input has the same one). */
  language: boolean;
}

/** What a merge leaves out of one input, as it is found. */
export class Findings {
  private readonly counts = new Map<string, number>();
  /** The names of the input's embedded files. */
  attachments: (string | null)[] = [];
  /** Definitions an update replaced. */
  replaced = 0;
  /** The claims besides PDF/A its XMP metadata makes. */
  claims: MergeClaim[] = [];

  add(kind: MergeDropKind, reason: MergeDropReason, n = 1): void {
    const key = `${kind} ${reason}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + n);
  }

  /** Adds the entries left out that `other` noted. */
  absorb(other: Findings): void {
    for (const [key, n] of other.counts) this.counts.set(key, (this.counts.get(key) ?? 0) + n);
  }

  /** The entries, in the fixed order of kinds, then of reasons, without those the merged file carries. */
  dropped(carried: Carried = { outputIntents: false, language: false }): MergeDrop[] {
    const out: MergeDrop[] = [];
    for (const kind of KIND_ORDER) {
      if ((kind === 'output-intents' && carried.outputIntents) || (kind === 'language' && carried.language)) continue;
      for (const reason of REASON_ORDER) {
        const count = this.counts.get(`${kind} ${reason}`);
        if (count !== undefined) out.push({ kind, reason, count });
      }
    }
    return out;
  }
}

/** A dictionary with a key written twice: readers keep the first or the last. */
function repeatedKey(d: PdfDict): boolean {
  if (d.entries.length < 2) return false;
  const seen = new Set<string>();
  for (const [k] of d.entries) {
    if (seen.has(k)) return true;
    seen.add(k);
  }
  return false;
}

/**
 * Whether a definition has one reading only: it can be decoded, its syntax is read alike by every reader, no
 * reader reads its syntax otherwise, and (for an object in an object stream) the same holds for that stream.
 * Further readings with another stream length are left to `streamData`, which takes the length in force.
 *
 * With `passed`, the look through the definitions of a number, which depends on the number alone, is made once for
 * each number: `passed` holds the numbers whose definitions were looked through and found to have one reading, and
 * those passed here are added. (Many objects of one object stream share its number.)
 */
export function checkDefinition(reader: Reader, d: Definition, passed?: Set<number>): void {
  for (let def: Definition | undefined = d; def; def = def.container) {
    if (def.undecodable) throw damaged('undecodable object');
    if (def.irregular) throw damaged('irregular syntax');
    if (passed?.has(def.num)) continue;
    for (const other of reader.definitionsOf(def.num)) {
      if (other.alternateOf !== undefined && (other.syntax || other.irregular)) throw damaged('more than one reading');
    }
    passed?.add(def.num);
  }
}

/**
 * A reference must name the generation of the definition in force for its number: readers that check the
 * generation find no object where this reading finds one.
 */
export function checkReference(ref: PdfRef, d: Definition): void {
  if (d.gen !== ref.gen) throw damaged('wrong generation');
}

/**
 * `v` with references followed to the definitions in force, as `Reader.resolveWithDefinition` follows them, each
 * reference on the way checked by `checkReference`.
 */
export function resolveChecked(reader: Reader, v: PdfValue | undefined): { value: PdfValue; definition: Definition | undefined } {
  let definition: Definition | undefined;
  let value: PdfValue = v ?? null;
  for (let hops = 0; value instanceof PdfRef; hops += 1) {
    if (hops >= reader.work.limits.maxDepth) return { value: null, definition: undefined };
    definition = reader.inForce(value.num);
    if (definition !== undefined) checkReference(value, definition);
    value = definition ? definition.value : null;
  }
  return { value, definition };
}

/**
 * The data a stream's `/Length` gives: a whole number written in the dictionary, which must be the data's length,
 * or a reference to a whole number, after which the data may hold one end of line before `endstream` (left out
 * here). Any other `/Length` gives data whose extent readers find differently. `passed` as `checkDefinition` takes it.
 */
export function streamData(reader: Reader, dict: PdfDict, passed?: Set<number>): Uint8Array {
  const { data } = dict.stream!;
  const declared = dict.get('Length');
  if (typeof declared === 'number') {
    if (dict.reals?.includes('Length') || declared !== data.length) throw damaged('stream length');
    return data;
  }
  if (!(declared instanceof PdfRef)) throw damaged('stream length');
  const { value, definition } = resolveChecked(reader, declared);
  if (definition !== undefined) checkDefinition(reader, definition, passed);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > data.length) throw damaged('stream length');
  const rest = data.length - value;
  const endOfLine = (rest === 1 && (data[value] === 0x0a || data[value] === 0x0d)) || (rest === 2 && data[value] === 0x0d && data[value + 1] === 0x0a);
  if (rest !== 0 && !endOfLine) throw damaged('stream length');
  return rest === 0 ? data : data.subarray(0, value);
}

/** Whether the root of a name tree (an entry of `/Names`, resolved) lists nothing: no `/Kids`, and `/Names` absent or empty. */
function emptyTree(reader: Reader, t: PdfDict): boolean {
  const kids = reader.resolve(t.get('Kids'));
  const names = reader.resolve(t.get('Names'));
  return (kids === null || (Array.isArray(kids) && kids.length === 0)) && (names === null || (Array.isArray(names) && names.length === 0));
}

/** The kind of each name tree of `/Names`; any other is reported as a name tree. */
const NAME_TREES: ReadonlyMap<string, MergeDropKind> = new Map([
  ['Dests', 'named-destinations'],
  ['EmbeddedFiles', 'attachments'],
]);

/** Whether a destination is a page of the input: an array whose first element leads to one of its pages. */
function toPage(reader: Reader, pages: ReadonlySet<PdfDict>, dest: PdfValue): boolean {
  if (!Array.isArray(dest) || dest.length === 0 || !(dest[0] instanceof PdfRef)) return false;
  const page = reader.resolve(dest[0]);
  return page instanceof PdfDict && pages.has(page);
}

/** A named destination: a name or a string. */
const named = (v: PdfValue): boolean => v instanceof PdfName || v instanceof PdfString;

/** The attributes a page inherits from the nodes of the page tree above it, which the copy writes on each page. */
export const INHERITED: readonly string[] = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

/** An inherited attribute where it is given: its value as written there, and the page or node that holds it. */
export interface Given {
  value: PdfValue;
  holder: PageNode;
}

/**
 * For each page, and each node of the page tree above one: the attributes of INHERITED, in that order, each as given
 * on it or on the nearest node above it that gives it (undefined when none does).
 */
export type Inheritance = ReadonlyMap<PageNode, readonly (Given | undefined)[]>;

/** Entries the checks of the whole input look at between two steps (a dictionary looked into counts as all of its entries). */
const LOOK_STEP = 4096;

/**
 * Counts the entries a check of the whole input looks at, for its steps: `due(n)`, called before `n` more are looked
 * at, is true (after a checkpoint) when they would take the count since the last step past LOOK_STEP, and the step then
 * comes before them. So a step looks at LOOK_STEP entries at most, or at one larger dictionary alone.
 */
function looks(work: Work): (n: number) => boolean {
  let looked = 0;
  return (n: number): boolean => {
    const due = looked > 0 && looked + n > LOOK_STEP;
    if (due) {
      work.checkpoint();
      looked = 0;
    }
    looked += n;
    return due;
  };
}

/** Whether `node` gives `key`: it holds it, as a value that is not null and not a reference that leads to nothing. */
const gives = (reader: Reader, node: PdfDict, key: string): boolean => node.has(key) && reader.resolve(node.get(key)) !== null;

/**
 * The inherited attributes of every page and of each node above one, worked out once for each node from the node
 * above it, so that a deep tree costs one look at each node however many pages it has. A step per 1,024 nodes, and
 * one when the entries of the nodes looked into since the last step pass LOOK_STEP (see `looks`).
 */
export function* inheritance(reader: Reader, leaves: readonly PageNode[], work: Work): Generator<void, Inheritance, void> {
  const memo = new Map<PageNode, readonly (Given | undefined)[]>();
  const none: readonly (Given | undefined)[] = INHERITED.map(() => undefined);
  const path: PageNode[] = [];
  let steps = 0;
  const due = looks(work);
  for (const leaf of leaves) {
    for (let n: PageNode | undefined = leaf; n !== undefined && !memo.has(n); n = n.up) {
      path.push(n);
      if ((++steps & 1023) === 0) {
        work.checkpoint();
        yield;
      }
    }
    // From the top down: each node's attributes are those above it, with the ones it gives itself in their place.
    while (path.length > 0) {
      const n = path.pop()!;
      // (Each attribute is looked up in the node's entries.)
      if (due(n.node.entries.length)) yield;
      const above = n.up === undefined ? none : memo.get(n.up)!;
      let own: (Given | undefined)[] | undefined;
      for (let i = 0; i < INHERITED.length; i += 1) {
        if (gives(reader, n.node, INHERITED[i])) (own ??= above.slice())[i] = { value: n.node.get(INHERITED[i])!, holder: n };
      }
      memo.set(n, own ?? above);
      if ((++steps & 1023) === 0) {
        work.checkpoint();
        yield;
      }
    }
  }
  return memo;
}

/** Whether a box is four numbers (directly, or each by a reference). */
function fourNumbers(reader: Reader, v: PdfValue): boolean {
  const box = reader.resolve(v);
  return Array.isArray(box) && box.length === 4 && box.every((x) => {
    const n = reader.resolve(x);
    return typeof n === 'number' && Number.isFinite(n);
  });
}

/**
 * Whether a rotation is a whole multiple of 90 written in digits: directly in the dictionary that holds it, or as
 * the whole of the object a reference leads to. `90.0` is not: readers read it as 90 or as 0.
 */
function quarterTurns(reader: Reader, given: Given): boolean {
  const written = given.value;
  let value: PdfValue;
  if (written instanceof PdfRef) {
    const { value: v, definition } = reader.resolveWithDefinition(written);
    if (definition === undefined || !wholeObject(reader, definition)) return false;
    value = v;
  } else {
    if (given.holder.node.reals?.includes('Rotate')) return false;
    value = written;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value % 90 === 0;
}

/**
 * Checks the document as a whole, before its pages are copied, and finds what is left out of it: encryption,
 * damage, signatures, active content, the catalog's entries, the Info dictionary, that there are pages, and each
 * page's entries and the attributes it has or inherits. Throws for an input outside the form. Gives the findings,
 * and the inherited attributes of the pages for the copy.
 */
export function* checkDocument(
  reader: Reader,
  analysis: Analysis,
  catalog: PdfDict,
  leaves: readonly PageNode[],
  regular: boolean,
  work: Work,
): Generator<void, { findings: Findings; inherited: Inheritance }, void> {
  const { inspection } = analysis;
  // The strings and streams of an encrypted file would be copied still encrypted.
  if (inspection.encrypted) throw new PdfToolsError('ENCRYPTED', 'an encrypted file cannot be merged', { revision: inspection.encrypted.revision });
  if (inspection.structure.repaired) throw damaged('repaired file');
  if (inspection.structure.hiddenObjects > 0) throw damaged('hidden objects');
  // (An object that cannot be decoded is also counted as unresolved active content: named here as what it is.)
  if (reader.undecodable.size > 0) throw damaged('undecodable object');
  if (!regular) throw damaged('irregular page tree');
  // The catalog and every node of the page tree decide which pages there are: each has one reading.
  const { definition: root } = resolveChecked(reader, reader.trailer.Root);
  if (root !== undefined) checkDefinition(reader, root);
  if (repeatedKey(catalog)) throw damaged('more than one reading');
  const nodes = new Set<PageNode>();
  let walked = 0;
  for (const leaf of leaves) {
    for (let n: PageNode | undefined = leaf; n && !nodes.has(n); n = n.up) {
      nodes.add(n);
      if ((++walked & 4095) === 0) yield;
    }
  }
  for (const n of nodes) {
    yield;
    if (n.via instanceof PdfRef) {
      const { definition } = resolveChecked(reader, n.via);
      if (definition !== undefined) checkDefinition(reader, definition);
    }
    if (repeatedKey(n.node)) throw damaged('more than one reading');
  }

  // A signature anywhere in the file, in any revision: a signature value, or a signature field. Each definition is
  // counted for the steps, and a dictionary as all of its entries besides.
  const scanned = looks(work);
  for (const d of reader.defs) {
    const v = d.value;
    if (scanned(v instanceof PdfDict ? 1 + v.entries.length : 1)) yield;
    if (!(v instanceof PdfDict)) continue;
    if (v.has('ByteRange') || isName(v.get('FT'), 'Sig') || isName(v.get('Type'), 'Sig') || isName(v.get('Type'), 'DocTimeStamp')) throw notMergeable('signature');
  }
  for (const [kind, n] of Object.entries(inspection.active) as [ActiveKind, number][]) {
    if (n > 0 && !ACCEPTED_ACTIVE.has(kind)) throw notMergeable('active-content');
  }

  const findings = new Findings();
  findings.attachments = analysis.embeddedFiles.files.map((f) => f.name);
  findings.replaced = inspection.structure.shadowedObjects;
  for (const [key, value] of catalog.entries) {
    const rule = CATALOG_KEYS.get(key);
    if (rule === undefined) throw notMergeable('catalog-key');
    if (rule.do === 'refuse') throw notMergeable(rule.reason, key);
    if (rule.do === 'drop') findings.add(rule.kind, rule.reason);
    if (rule.do !== 'look') continue;
    const v = reader.resolve(value);
    if (key === 'Names') {
      if (!(v instanceof PdfDict)) continue;
      const kinds = new Set<MergeDropKind>();
      // Each tree's root is looked into once, however many entries lead to it; a step after every LOOK_STEP entries.
      const empty = new Map<PdfDict, boolean>();
      const due = looks(work);
      for (const [tree, t] of v.entries) {
        if (due(1)) yield;
        if (tree === 'Type') continue;
        const root = reader.resolve(t);
        let none: boolean;
        if (root instanceof PdfDict) {
          let known = empty.get(root);
          if (known === undefined) {
            if (due(root.entries.length)) yield;
            known = emptyTree(reader, root);
            empty.set(root, known);
          }
          none = known;
        } else {
          none = root === null;
        }
        if (!none) kinds.add(NAME_TREES.get(tree) ?? 'name-trees');
      }
      for (const kind of kinds) findings.add(kind, 'document-level');
    } else if (key === 'OpenAction') {
      // A destination, or a go-to action with nothing after it, is left out; anything else is an action refused.
      if (v === null) continue;
      if (!Array.isArray(v) && !named(v) && !(v instanceof PdfDict && isName(reader.resolve(v.get('S')), 'GoTo') && !v.has('Next'))) throw notMergeable('action');
      findings.add('open-action', 'document-level');
    } else if (key === 'AcroForm') {
      // A form with no field is left out, without an entry: nothing is lost.
      if (v === null) continue;
      const fields = v instanceof PdfDict ? reader.resolve(v.get('Fields')) : undefined;
      if (!(v instanceof PdfDict) || v.has('XFA') || !(fields === null || (Array.isArray(fields) && fields.length === 0))) throw notMergeable('form');
    }
  }
  if (reader.resolve(reader.trailer.Info) instanceof PdfDict) findings.add('document-info', 'document-level');
  // A merged file without pages is one that readers refuse.
  if (leaves.length === 0) throw notMergeable('no-pages');

  const inherited = yield* inheritance(reader, leaves, work);
  for (const leaf of leaves) {
    yield;
    const page = leaf.node;
    if (repeatedKey(page)) throw damaged('more than one reading');
    for (const [key] of page.entries) {
      const rule = PAGE_KEYS.get(key);
      if (rule === undefined) throw notMergeable('page-key');
      if (rule.do === 'refuse') throw notMergeable(rule.reason, key);
      if (rule.do === 'drop') findings.add(rule.kind, rule.reason);
    }
    // The attributes in force, each the nearest one given on the page or above it. A reader skips one of the wrong
    // form and takes one from further up, or none, each in its own way; the merged page, which has nothing above it,
    // would be read otherwise. The media box must be given, as four numbers; resources, a crop box and a rotation
    // need not be, but when given they are a dictionary, four numbers, and a whole multiple of 90 written in digits.
    const [resources, mediaBox, cropBox, rotate] = inherited.get(leaf)!;
    if (mediaBox === undefined || !fourNumbers(reader, mediaBox.value)) throw damaged('no media box');
    if (resources !== undefined) {
      const r = reader.resolve(resources.value);
      if (!(r instanceof PdfDict) || r.stream !== undefined) throw damaged('page attribute');
    }
    if (cropBox !== undefined && !fourNumbers(reader, cropBox.value)) throw damaged('page attribute');
    if (rotate !== undefined && !quarterTurns(reader, rotate)) throw damaged('page attribute');
  }
  return { findings, inherited };
}

/** Values the checks in steps look at between two steps (each element of an array, each entry of a dictionary). */
const WALK_STEP = 4096;
/** A container that holds no container and has at most this many entries is checked at once, in one step. */
const FLAT_AT_ONCE = 1024;

/** The entries of a container that holds no container and has at most FLAT_AT_ONCE of them; -1 for any other. */
function flatSize(v: PdfValue[] | PdfDict): number {
  if (Array.isArray(v)) {
    if (v.length > FLAT_AT_ONCE) return -1;
    for (let i = 0; i < v.length; i += 1) if (Array.isArray(v[i]) || v[i] instanceof PdfDict) return -1;
    return v.length;
  }
  const { entries } = v;
  if (entries.length > FLAT_AT_ONCE) return -1;
  for (let i = 0; i < entries.length; i += 1) if (Array.isArray(entries[i][1]) || entries[i][1] instanceof PdfDict) return -1;
  return entries.length;
}

/**
 * A container being checked in steps, as `value` and `dict` hold it in their loops: the array or the dictionary (with
 * the entries it skips and those it leaves out), the next entry to look at, and its value made so far (undefined while
 * nothing changed).
 */
interface Walking {
  array: PdfValue[] | undefined;
  dict: PdfDict | undefined;
  skip: ReadonlySet<string> | undefined;
  leave: Set<string> | undefined;
  i: number;
  out: PdfValue[] | undefined;
  entries: [string, PdfValue][] | undefined;
}

/** What `next` gives at the end of a container, and for an entry that is not checked (written as it is or left out). */
const DONE = Symbol('done');
const SKIP = Symbol('skip');

/**
 * The next entry of `f` to check, a container: for an array, its next element that is one; for a dictionary, its next
 * entry's value, as `dict` takes it (an entry left out or skipped, or one that holds no container, is put at once:
 * SKIP). DONE at the end. `put` gives back the value made for the container returned.
 */
function next(f: Walking): PdfValue[] | PdfDict | typeof DONE | typeof SKIP {
  if (f.array !== undefined) {
    const v = f.array;
    if (f.i >= v.length) return DONE;
    const x = v[f.i];
    if (Array.isArray(x) || x instanceof PdfDict) return x;
    f.i += 1;
    return SKIP;
  }
  const d = f.dict!;
  if (f.i >= d.entries.length) return DONE;
  const i = f.i;
  const [k, x] = d.entries[i];
  if (f.leave!.has(k)) {
    f.entries ??= d.entries.slice(0, i);
    f.i += 1;
    return SKIP;
  }
  // (A page's /Parent is written anew, and the entries it leaves out are not copied.)
  if ((f.skip !== undefined && (f.skip.has(k) || k === 'Parent')) || (!Array.isArray(x) && !(x instanceof PdfDict))) {
    f.entries?.push(d.entries[i]);
    f.i += 1;
    return SKIP;
  }
  return x;
}

/** The value `y` made for the container `next` gave last, put in `f`'s value as `value` and `dict` put it. */
function put(f: Walking, y: PdfValue): void {
  const i = f.i;
  f.i += 1;
  if (f.array !== undefined) {
    if (y !== f.array[i]) (f.out ??= f.array.slice())[i] = y;
    return;
  }
  const d = f.dict!;
  const entry = d.entries[i];
  if (y !== entry[1]) f.entries ??= d.entries.slice(0, i);
  f.entries?.push(y === entry[1] ? entry : [entry[0], y]);
}

/** `d` itself when no entry changed (`entries` undefined), else a new dictionary of `entries` with `d`'s stream data. */
function withEntries(d: PdfDict, entries: [string, PdfValue][] | undefined): PdfValue {
  if (entries === undefined) return d;
  const out = new PdfDict(entries);
  out.stream = d.stream;
  out.reals = d.reals;
  return out;
}

/**
 * The checks of each object the pages reach, as the copy reaches it, and the value it writes: the object's own,
 * or one with entries left out. Every dictionary in it is checked, also those written inside another object:
 *
 * - a reference whose generation is not that of the definition in force for its number: damaged;
 * - a key written twice, or a reference to the catalog or a page tree node: refused;
 * - optional content (`/OC`, an optional content group), a signature, a form field or widget, an attachment (a
 *   file specification with embedded files, an embedded file, a file attachment annotation), additional actions
 *   (`/AA`): refused;
 * - associated files (`/AF`): left out, the files named;
 * - an annotation: kept without actions; a link with a destination or a go-to action to a page of the input, or a
 *   link to the web, as it is; a link to a named destination without it (reported); any other action refused.
 *
 * Each check is also made in steps (`objectSteps`, `pageSteps`), as the copy makes them: the same checks of the same
 * values in the same order, the same value made, with a checkpoint and a step after every WALK_STEP values looked at,
 * so that one large value, or many checked one after another, never hold the event loop long.
 */
export class InputRules {
  private readonly reader: Reader;
  private readonly pages: ReadonlySet<PdfDict>;
  private readonly findings: Findings;
  /** Values the checks in steps have looked at since their last step. */
  private looked = 0;
  /** The numbers whose definitions were looked through (see `checkDefinition`): each once, for objects and stream lengths alike. */
  private readonly passed = new Set<number>();

  constructor(reader: Reader, leaves: readonly PageNode[], findings: Findings) {
    this.reader = reader;
    this.pages = new Set(leaves.map((l) => l.node));
    this.findings = findings;
  }

  /** Each reference the copy follows, before the definition it leads to is used. */
  reference(ref: PdfRef, d: Definition): void {
    checkReference(ref, d);
  }

  /** Each definition the copy reaches, before its value is used. */
  definition(d: Definition): void {
    checkDefinition(this.reader, d, this.passed);
  }

  /** A reference to the catalog or to a page tree node above the pages: refused. */
  cut(): void {
    if (PAGE_TREE_REFERENCE === 'refuse') throw notMergeable('page-tree-reference');
  }

  /** The value to write for an object the pages reach. */
  object(value: PdfValue): PdfValue {
    return this.value(value);
  }

  /** As `object`, in steps. */
  objectSteps(value: PdfValue): Generator<void, PdfValue, void> {
    return this.walkSteps(value, undefined);
  }

  /** The value to write for a page: its entries left out by the table are not looked at (the copy leaves them out). */
  page(page: PdfDict): PdfDict {
    return this.dict(page, PAGE_DROPS) as PdfDict;
  }

  /** As `page`, in steps. */
  *pageSteps(page: PdfDict): Generator<void, PdfDict, void> {
    return (yield* this.walkSteps(page, PAGE_DROPS)) as PdfDict;
  }

  /** A stream's data, as the `/Length` in force gives it. */
  data(dict: PdfDict): Uint8Array {
    return streamData(this.reader, dict, this.passed);
  }

  private value(v: PdfValue): PdfValue {
    if (Array.isArray(v)) {
      let out: PdfValue[] | undefined;
      for (let i = 0; i < v.length; i += 1) {
        const x = v[i];
        if (!Array.isArray(x) && !(x instanceof PdfDict)) continue;
        const y = this.value(x);
        if (y !== x) (out ??= v.slice())[i] = y;
      }
      return out ?? v;
    }
    if (v instanceof PdfDict) return this.dict(v, undefined);
    return v;
  }

  private dict(d: PdfDict, skip: ReadonlySet<string> | undefined): PdfValue {
    const leave = this.ownEntries(d, skip);
    // The entries, with the dictionaries in them checked; a new dictionary only where something changed.
    let entries: [string, PdfValue][] | undefined;
    for (let i = 0; i < d.entries.length; i += 1) {
      const [k, x] = d.entries[i];
      if (leave.has(k)) {
        entries ??= d.entries.slice(0, i);
        continue;
      }
      // (A page's /Parent is written anew, and the entries it leaves out are not copied.)
      if ((skip !== undefined && (skip.has(k) || k === 'Parent')) || (!Array.isArray(x) && !(x instanceof PdfDict))) {
        entries?.push(d.entries[i]);
        continue;
      }
      const y = this.value(x);
      if (y !== x) entries ??= d.entries.slice(0, i);
      entries?.push(y === x ? d.entries[i] : [k, y]);
    }
    return withEntries(d, entries);
  }

  /** The checks of a dictionary's own entries, before the values in it are checked: gives the entries to leave out. */
  private ownEntries(d: PdfDict, skip: ReadonlySet<string> | undefined): Set<string> {
    if (repeatedKey(d)) throw damaged('more than one reading');
    return this.ownKeys(d, skip, d);
  }

  /**
   * As `ownEntries`, in steps, for a large dictionary: its entries are gone through once, with a checkpoint and a step
   * after every WALK_STEP, a key written twice found as `repeatedKey` finds it and each key's value noted; the keys are
   * then looked up among those (with no key written twice, a key's one value is what `get` gives).
   */
  private *ownEntriesSteps(d: PdfDict, skip: ReadonlySet<string> | undefined): Generator<void, Set<string>, void> {
    const values = new Map<string, PdfValue>();
    const { entries } = d;
    for (let i = 0; i < entries.length; i += 1) {
      if (i > 0 && i % WALK_STEP === 0) {
        this.reader.work.checkpoint();
        yield;
      }
      const [k, v] = entries[i];
      if (values.has(k)) throw damaged('more than one reading');
      values.set(k, v);
    }
    return this.ownKeys(d, skip, values);
  }

  /** The keys of `d` the accepted form refuses, and those to leave out, looked up in `keys` (`d`, or its entries by key). */
  private ownKeys(d: PdfDict, skip: ReadonlySet<string> | undefined, keys: { has(key: string): boolean; get(key: string): PdfValue | undefined }): Set<string> {
    const { reader } = this;
    const type = reader.resolve(keys.get('Type'));
    if (keys.has('OC') || isName(type, 'OCG') || isName(type, 'OCMD')) throw notMergeable('optional-content');
    if (keys.has('ByteRange') || isName(type, 'Sig') || isName(type, 'DocTimeStamp')) throw notMergeable('signature');
    if (keys.has('FT')) throw notMergeable('form');
    if (keys.has('EF') || isName(type, 'EmbeddedFile')) throw notMergeable('attachment');
    if (keys.has('AA')) throw notMergeable('action');
    const leave = new Set<string>();
    if (keys.has('AF') && skip === undefined) {
      leave.add('AF');
      this.findings.add('attachments', 'page-data');
    }
    if (isName(type, 'Annot') || (keys.has('Subtype') && keys.has('Rect') && !d.stream)) this.annotation(d, leave);
    return leave;
  }

  // The same checks in steps: `value` and `dict` as they are above, each value counted as it is looked at, the
  // containers being checked kept on a stack of their own (a value may be nested far deeper than the call stack
  // allows a generator to go). A container that holds no container and has at most FLAT_AT_ONCE entries is checked
  // by `value` at once.

  /** Counts `n` more values looked at; true, after a checkpoint, when a step is due. */
  private due(n: number): boolean {
    this.looked += n;
    if (this.looked < WALK_STEP) return false;
    this.looked = 0;
    this.reader.work.checkpoint();
    return true;
  }

  /** As `value` of `root` (as `dict(root, skip)` for a dictionary), in steps. */
  private *walkSteps(root: PdfValue, skip: ReadonlySet<string> | undefined): Generator<void, PdfValue, void> {
    if (!Array.isArray(root) && !(root instanceof PdfDict)) return root;
    const stack: Walking[] = [];
    // The container to start on next (with the entries its dictionary skips), and the value a container just
    // finished gave, for the one below it on the stack.
    let opening: PdfValue[] | PdfDict | undefined = root;
    let skipping = skip;
    let made: PdfValue | undefined;
    for (;;) {
      if (opening !== undefined) {
        if (Array.isArray(opening)) {
          stack.push({ array: opening, dict: undefined, skip: undefined, leave: undefined, i: 0, out: undefined, entries: undefined });
        } else {
          if (this.due(opening.entries.length)) yield;
          // (A large dictionary's own checks in steps of their own.)
          const leave = opening.entries.length > WALK_STEP ? yield* this.ownEntriesSteps(opening, skipping) : this.ownEntries(opening, skipping);
          stack.push({ array: undefined, dict: opening, skip: skipping, leave, i: 0, out: undefined, entries: undefined });
        }
        opening = undefined;
        skipping = undefined;
      }
      const f = stack[stack.length - 1];
      if (made !== undefined) {
        put(f, made);
        made = undefined;
      }
      // Its entries from `f.i` on, until one is a container to check in steps.
      while (opening === undefined) {
        const x = next(f);
        if (x === DONE) break;
        if (this.due(1)) yield;
        if (x === SKIP) continue;
        const n = flatSize(x);
        if (n < 0) {
          opening = x;
          break;
        }
        if (this.due(n)) yield;
        put(f, this.value(x));
      }
      if (opening !== undefined) continue;
      stack.pop();
      const value = f.array !== undefined ? (f.out ?? f.array) : withEntries(f.dict!, f.entries);
      if (stack.length === 0) return value;
      made = value;
    }
  }

  /**
   * `d`, a dictionary that a check looks through although the walk does not count it there (an annotation's action,
   * an object of its own): the look is counted as all of its entries, so that many annotations that share one large
   * action still give steps.
   */
  private scan(d: PdfDict): PdfDict {
    this.looked += d.entries.length;
    return d;
  }

  /** An annotation's rules; the entries to leave out are added to `leave`. */
  private annotation(d: PdfDict, leave: Set<string>): void {
    const { reader } = this;
    const subtype = reader.resolve(d.get('Subtype'));
    if (isName(subtype, 'Widget')) throw notMergeable('form');
    if (isName(subtype, 'FileAttachment')) throw notMergeable('attachment');
    const link = isName(subtype, 'Link');
    if (d.has('A')) {
      if (!link) throw notMergeable('action');
      const a = reader.resolve(d.get('A'));
      if (!(a instanceof PdfDict) || this.scan(a).has('Next')) throw notMergeable('action');
      const s = reader.resolve(this.scan(a).get('S'));
      if (isName(s, 'GoTo')) {
        const dest = reader.resolve(this.scan(a).get('D'));
        if (named(dest)) leave.add('A');
        else if (!toPage(reader, this.pages, dest) || this.scan(a).has('SD')) throw notMergeable('action');
      } else if (!isName(s, 'URI')) {
        throw notMergeable('action');
      }
    }
    if (d.has('Dest')) {
      if (!link) throw notMergeable('action');
      const dest = reader.resolve(d.get('Dest'));
      if (named(dest)) leave.add('Dest');
      else if (!toPage(reader, this.pages, dest)) throw notMergeable('action');
    }
    if (leave.has('A') || leave.has('Dest')) this.findings.add('link-destinations', 'named-destination');
  }
}
