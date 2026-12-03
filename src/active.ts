// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Active content, counted on parsed objects: dictionary keys and the names that are their values, never
// raw bytes.
//
// Readers can disagree about which definition an object number means: by cross-reference offset, by the
// number in an object header, by position in an object stream, by file order, by revision. Detection
// therefore considers every candidate: every definition is visited (every revision, replaced and hidden
// ones, those inside object streams, and members filed under the number their cross-reference entry gives),
// and a reference counts as active when any definition of the object it names makes it so. Structure
// reports (page count, metadata) use the one definition in force.
//
// What a reference can lead to is worked out once per object and kept, so the work stays linear in the size
// of the file however often an object is referred to.

import type { ActiveCounts } from './types.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from './values.ts';
import type { Definition, Reader } from './reader.ts';

/** The names that decide a kind, each a bit. */
const BIT: Record<string, number> = {
  JavaScript: 1 << 0,
  Launch: 1 << 1,
  URI: 1 << 2,
  SubmitForm: 1 << 3,
  ImportData: 1 << 4,
  GoToR: 1 << 5,
  GoToE: 1 << 6,
  Sound: 1 << 7,
  Movie: 1 << 8,
  Rendition: 1 << 9,
  RichMediaExecute: 1 << 10,
  RichMedia: 1 << 11,
  '3D': 1 << 12,
  U3D: 1 << 13,
  PRC: 1 << 14,
  Screen: 1 << 15,
  EmbeddedFile: 1 << 16,
  GoTo3DView: 1 << 17,
  Filespec: 1 << 18,
  Annot: 1 << 19,
};
const MEDIA_ACTIONS = BIT.Sound | BIT.Movie | BIT.Rendition;
const MEDIA_ANNOTATIONS = BIT.Sound | BIT.Movie | BIT.Screen;
const THREE_D = BIT['3D'] | BIT.U3D | BIT.PRC;
/**
 * Action types that are active content. GoTo, Named, Thread, SetOCGState, Hide, Trans and ResetForm only move
 * within the document or change what it shows, and an unknown type does nothing in a reader: none counts.
 */
const ACTIVE_ACTIONS =
  BIT.JavaScript | BIT.Launch | BIT.URI | BIT.SubmitForm | BIT.ImportData | BIT.GoToR | BIT.GoToE | MEDIA_ACTIONS | BIT.RichMediaExecute | BIT.GoTo3DView;

/** Keys whose value decides whether something is active: a reference there that leads nowhere is counted. */
const DECIDING = new Set(['S', 'A', 'AA', 'OpenAction', 'Next', 'JS', 'EF', 'XFA', 'AcroForm', 'RichMediaContent', '3DA', 'FS']);
/** Keys of a stream dictionary that decide how its data is read. */
const STRUCTURAL = new Set(['Length', 'Filter', 'DecodeParms', 'DP', 'N', 'First', 'W', 'Index', 'Size', 'Prev', 'XRefStm', 'Extends']);

/** What a value can end in, following references through every definition. */
interface Summary {
  mask: number;
  dict: boolean;
  nonNull: boolean;
  /** A loop, or a chain longer than maxDepth. */
  unresolved: boolean;
  /** A reference to an object defined nowhere. */
  dangling: boolean;
  /** A reference to an object one of whose definitions could not be parsed. */
  undecodable: boolean;
}

const none = (): Summary => ({ mask: 0, dict: false, nonNull: false, unresolved: false, dangling: false, undecodable: false });
const merge = (a: Summary, b: Summary): void => {
  a.mask |= b.mask;
  a.dict ||= b.dict;
  a.nonNull ||= b.nonNull;
  a.unresolved ||= b.unresolved;
  a.dangling ||= b.dangling;
  a.undecodable ||= b.undecodable;
};
const hole = (s: Summary): boolean => s.unresolved || s.dangling || s.undecodable;

export const emptyCounts = (): ActiveCounts => ({
  javascript: 0,
  launch: 0,
  uri: 0,
  submitForm: 0,
  importData: 0,
  embeddedFile: 0,
  xfa: 0,
  richMedia: 0,
  openAction: 0,
  additionalActions: 0,
  goToRemote: 0,
  goToEmbedded: 0,
  media: 0,
  threeD: 0,
  unresolved: 0,
});

/** Nodes visited between two yields. */
const STEP = 256;

/** Counts the active content of every definition the reader holds. */
export function* countActive(reader: Reader): Generator<void, ActiveCounts, void> {
  const { work } = reader;
  const maxDepth = work.limits.maxDepth;
  const counts = emptyCounts();
  let expanded = 0;
  const tick = (): void => {
    expanded += 1;
    if ((expanded & 1023) === 0) work.checkpoint();
  };

  // ---- summaries of references, one per object ----
  const summaries = new Map<number, Summary>();
  const open = new Set<number>();
  const ofRef = (num: number, depth: number): Summary => {
    const known = summaries.get(num);
    if (known) return known;
    if (open.has(num) || depth > maxDepth) return { ...none(), unresolved: true };
    open.add(num);
    const s = none();
    const defs = reader.definitionsOf(num);
    if (defs.length === 0) s.dangling = true;
    for (const d of defs) {
      tick();
      if (d.undecodable) s.undecodable = true;
      else merge(s, ofValue(d.value, depth + 1));
    }
    open.delete(num);
    summaries.set(num, s);
    return s;
  };
  const ofValue = (v: PdfValue | undefined, depth: number): Summary => {
    if (v instanceof PdfRef) return ofRef(v.num, depth);
    if (v === null || v === undefined) return none();
    if (v instanceof PdfName) return { ...none(), mask: BIT[v.name] ?? 0, nonNull: true };
    return { ...none(), dict: v instanceof PdfDict, nonNull: true };
  };
  const ofKey = (d: PdfDict, key: string): Summary => {
    const s = none();
    for (const [k, v] of d.entries) if (k === key) merge(s, ofValue(v, 0));
    return s;
  };

  // ---- memoised questions about what a reference leads to (any candidate definition) ----
  /** Memoises `ask` per object over every definition of it; a loop or too deep a chain answers `whenOpen`. */
  const memo = (ask: (v: PdfValue, depth: number) => boolean, whenOpen: boolean) => {
    const known = new Map<number, boolean>();
    const asking = new Set<number>();
    const viaRef = (num: number, depth: number): boolean => {
      const k = known.get(num);
      if (k !== undefined) return k;
      if (asking.has(num) || depth > maxDepth) return whenOpen;
      asking.add(num);
      let answer = false;
      for (const d of reader.definitionsOf(num)) {
        tick();
        if (!d.undecodable && value(d.value, depth + 1)) {
          answer = true;
          break;
        }
      }
      asking.delete(num);
      known.set(num, answer);
      return answer;
    };
    const value = (v: PdfValue, depth: number): boolean => (v instanceof PdfRef ? viaRef(v.num, depth) : ask(v, depth));
    return value;
  };

  /** Whether an action (with its /Next chain) is active: an active type, a script, or a type that cannot be followed. */
  const activeAction: (v: PdfValue, depth: number) => boolean = memo((v, depth) => {
    if (Array.isArray(v)) return v.some((x) => activeAction(x, depth + 1));
    if (!(v instanceof PdfDict)) return false;
    const s = ofKey(v, 'S');
    if (s.mask & ACTIVE_ACTIONS || hole(s) || v.has('JS')) return true;
    return v.all('Next').some((n) => activeAction(n, depth + 1));
  }, false);

  /** Whether an additional-actions dictionary holds an active action. */
  const activeAA = memo((v) => v instanceof PdfDict && v.entries.some(([, x]) => activeAction(x, 0)), false);

  /** Whether an additional-actions dictionary holds an entry that cannot be followed. */
  const holeInAA = memo((v) => v instanceof PdfDict && v.entries.some(([, x]) => hole(ofValue(x, 0))), true);

  /** Whether a name tree (/JavaScript, /EmbeddedFiles) has a node or value that cannot be followed. */
  const holeInTree: (v: PdfValue, depth: number) => boolean = memo((v, depth) => {
    if (!(v instanceof PdfDict)) return false;
    for (const key of ['Kids', 'Names']) {
      for (const list of v.all(key)) {
        const items = list instanceof PdfRef ? [list] : Array.isArray(list) ? list : [];
        for (const x of items) {
          if (hole(ofValue(x, 0))) return true;
          if (key === 'Kids' && holeInTree(x, depth + 1)) return true;
        }
      }
    }
    return false;
  }, true);

  // ---- embedded files: the targets of /EF entries, each once, each object followed once ----
  const files = new Set<string>();
  let anonymous = 0;
  const followed = new Set<number>();
  const addFiles = (v: PdfValue, depth: number, key: string): void => {
    if (v instanceof PdfRef) {
      if (followed.has(v.num)) return;
      followed.add(v.num);
      if (depth > maxDepth) {
        files.add(`u${v.num}`);
        return;
      }
      reader.definitionsOf(v.num).forEach((d, i) => {
        tick();
        if (!d.undecodable) addFiles(d.value, depth + 1, `${v.num}:${i}`);
      });
    } else if (v instanceof PdfDict) {
      v.entries.forEach(([, f], i) => {
        tick();
        if (f === null) return;
        files.add(f instanceof PdfRef ? `n${f.num}` : `a${key}:${i}`);
      });
    } else if (v !== null) {
      files.add(`x${key}`);
    }
  };

  const undecodableSeen = new Set<number>();

  const visitDict = (d: PdfDict, owner: Definition): void => {
    const s = ofKey(d, 'S');
    const sub = ofKey(d, 'Subtype');
    const type = ofKey(d, 'Type');
    const S = s.mask;
    if (S & BIT.JavaScript || d.has('JS')) counts.javascript += 1;
    if (S & BIT.Launch) counts.launch += 1;
    if (S & BIT.URI) counts.uri += 1;
    if (S & BIT.SubmitForm) counts.submitForm += 1;
    if (S & BIT.ImportData) counts.importData += 1;
    if (S & BIT.GoToR) counts.goToRemote += 1;
    if (S & BIT.GoToE) counts.goToEmbedded += 1;
    if (S & MEDIA_ACTIONS || sub.mask & MEDIA_ANNOTATIONS) counts.media += 1;
    if (sub.mask & BIT.RichMedia || S & BIT.RichMediaExecute) counts.richMedia += 1;
    if (sub.mask & THREE_D || S & BIT.GoTo3DView || d.has('OnInstantiate')) counts.threeD += 1;
    if (d.has('XFA')) counts.xfa += 1;
    if (d.has('OpenAction') && d.all('OpenAction').some((v) => activeAction(v, 0))) counts.openAction += 1;
    if (d.has('AA') && d.all('AA').some((v) => activeAA(v, 0))) counts.additionalActions += 1;
    if (d.stream && type.mask & BIT.EmbeddedFile) files.add(`n${owner.num}`);
    for (const v of d.all('EF')) addFiles(v, 0, `e${(anonymous += 1)}`);

    // A reference in a deciding position that cannot be followed: counted once for the dictionary.
    const annotation = type.mask & BIT.Annot || d.has('Rect');
    const filespec = type.mask & BIT.Filespec || d.has('EF') || d.has('UF');
    let unresolved = false;
    for (const [k, v] of d.entries) {
      if (v === null || typeof v !== 'object') continue;
      const deciding =
        DECIDING.has(k) ||
        (k === 'Subtype' && annotation) ||
        (k === 'F' && filespec) ||
        (d.stream !== undefined && STRUCTURAL.has(k));
      if (deciding && hole(ofValue(v, 0))) unresolved = true;
      if (k === 'AA' && holeInAA(v, 0)) unresolved = true;
      if ((k === 'JavaScript' || k === 'EmbeddedFiles') && (hole(ofValue(v, 0)) || holeInTree(v, 0))) unresolved = true;
    }
    if (unresolved) counts.unresolved += 1;
  };

  let nodes = 0;
  for (const def of reader.defs) {
    yield;
    const stack: PdfValue[] = [def.value];
    while (stack.length > 0) {
      nodes += 1;
      if (nodes % STEP === 0) yield;
      const v = stack.pop()!;
      if (Array.isArray(v)) {
        for (const x of v) if (x !== null && typeof x === 'object') stack.push(x);
      } else if (v instanceof PdfDict) {
        visitDict(v, def);
        for (const [, x] of v.entries) if (x !== null && typeof x === 'object') stack.push(x);
      } else if (v instanceof PdfRef && reader.undecodable.has(v.num) && !undecodableSeen.has(v.num)) {
        // An object that exists but cannot be parsed, referred to from anywhere: a reader that parses it
        // leniently may find an action in it.
        undecodableSeen.add(v.num);
        counts.unresolved += 1;
      }
    }
  }
  counts.embeddedFile = files.size;
  return counts;
}
