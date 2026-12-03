// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Active content, counted on parsed objects: dictionary keys and the names that are their values, never
// raw bytes. Every definition is visited (every revision, replaced and hidden ones, and those inside object
// streams), and every dictionary nested in it. References in the values that decide a kind (/S, /Subtype,
// /Type, /OpenAction, /AA, /EF) are followed through every definition of the object referred to, so a
// value hidden behind a chain of references, or in an earlier revision, still counts.
//
// What a reference leads to is worked out once per object and kept (a summary: which names of interest it
// can end in, whether it can end in a dictionary or in anything but null, whether it cannot be resolved),
// so the work stays linear in the size of the file however often an object is referred to.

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
};
const MEDIA_ACTIONS = BIT.Sound | BIT.Movie | BIT.Rendition;
const MEDIA_ANNOTATIONS = BIT.Sound | BIT.Movie | BIT.Screen;
const THREE_D = BIT['3D'] | BIT.U3D | BIT.PRC;

/** What a value can end in, following references. */
interface Summary {
  mask: number;
  dict: boolean;
  nonNull: boolean;
  unresolved: boolean;
}

const none = (): Summary => ({ mask: 0, dict: false, nonNull: false, unresolved: false });
const merge = (a: Summary, b: Summary): void => {
  a.mask |= b.mask;
  a.dict ||= b.dict;
  a.nonNull ||= b.nonNull;
  a.unresolved ||= b.unresolved;
};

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
  const files = new Set<string>();
  let anonymous = 0;

  // ---- summaries of references, one per object ----
  const summaries = new Map<number, Summary>();
  const open = new Set<number>();
  let expanded = 0;
  const tick = (): void => {
    expanded += 1;
    if ((expanded & 1023) === 0) work.checkpoint();
  };

  const ofRef = (num: number, depth: number): Summary => {
    const known = summaries.get(num);
    if (known) return known;
    // A loop, or a chain longer than maxDepth, cannot be resolved.
    if (open.has(num) || depth > maxDepth) return { ...none(), unresolved: true };
    open.add(num);
    const s = none();
    const defs = reader.definitionsOf(num);
    for (const d of defs) {
      tick();
      merge(s, ofValue(d.value, depth + 1));
    }
    open.delete(num);
    summaries.set(num, s);
    return s;
  };

  const ofValue = (v: PdfValue | undefined, depth: number): Summary => {
    if (v instanceof PdfRef) return ofRef(v.num, depth);
    if (v === null || v === undefined) return none();
    if (v instanceof PdfName) return { mask: BIT[v.name] ?? 0, dict: false, nonNull: true, unresolved: false };
    return { mask: 0, dict: v instanceof PdfDict, nonNull: true, unresolved: false };
  };

  const ofKey = (d: PdfDict, key: string): Summary => {
    const s = none();
    for (const [k, v] of d.entries) if (k === key) merge(s, ofValue(v, 0));
    return s;
  };

  // ---- embedded files: the targets of /EF entries, each once ----
  const efIds = new Map<number, string[]>();
  const efOpen = new Set<number>();
  const added = new Set<number>();

  const idsOfDict = (ef: PdfDict, prefix: string, out: string[]): void => {
    ef.entries.forEach(([, f], i) => {
      if (f === null) return;
      out.push(f instanceof PdfRef ? `n${f.num}` : `${prefix}:${i}`);
    });
  };

  const idsOfRef = (num: number, depth: number): string[] => {
    const known = efIds.get(num);
    if (known) return known;
    if (efOpen.has(num) || depth > maxDepth) return [`u${num}`];
    efOpen.add(num);
    const out: string[] = [];
    reader.definitionsOf(num).forEach((d, i) => {
      tick();
      const v = d.value;
      if (v instanceof PdfDict) idsOfDict(v, `a${num}:${i}`, out);
      else if (v instanceof PdfRef) out.push(...idsOfRef(v.num, depth + 1));
      else if (v !== null) out.push(`x${num}:${i}`);
    });
    efOpen.delete(num);
    efIds.set(num, out);
    return out;
  };

  const addEmbeddedFiles = (d: PdfDict): void => {
    for (const [k, v] of d.entries) {
      if (k !== 'EF') continue;
      if (v instanceof PdfDict) {
        const ids: string[] = [];
        idsOfDict(v, `d${(anonymous += 1)}`, ids);
        for (const id of ids) files.add(id);
      } else if (v instanceof PdfRef) {
        if (added.has(v.num)) continue;
        added.add(v.num);
        for (const id of idsOfRef(v.num, 0)) files.add(id);
      } else if (v !== null) {
        files.add(`d${(anonymous += 1)}`);
      }
    }
  };

  const visitDict = (d: PdfDict, owner: Definition): void => {
    const s = ofKey(d, 'S');
    const sub = ofKey(d, 'Subtype');
    const S = s.mask;
    // An action whose type cannot be resolved (a reference loop, or a chain longer than maxDepth) is
    // counted as JavaScript, the most dangerous kind: it can only be a crafted file.
    if (S & BIT.JavaScript || d.has('JS') || s.unresolved) counts.javascript += 1;
    if (S & BIT.Launch) counts.launch += 1;
    if (S & BIT.URI) counts.uri += 1;
    if (S & BIT.SubmitForm) counts.submitForm += 1;
    if (S & BIT.ImportData) counts.importData += 1;
    if (S & BIT.GoToR) counts.goToRemote += 1;
    if (S & BIT.GoToE) counts.goToEmbedded += 1;
    if (S & MEDIA_ACTIONS || sub.mask & MEDIA_ANNOTATIONS) counts.media += 1;
    if (sub.mask & BIT.RichMedia || S & BIT.RichMediaExecute) counts.richMedia += 1;
    if (sub.mask & THREE_D || d.has('OnInstantiate')) counts.threeD += 1;
    if (d.has('XFA')) counts.xfa += 1;
    if (d.has('OpenAction')) {
      // A destination (an array) only opens a page; an action dictionary is counted.
      const o = ofKey(d, 'OpenAction');
      if (o.unresolved || o.dict) counts.openAction += 1;
    }
    if (d.has('AA')) {
      const a = ofKey(d, 'AA');
      if (a.unresolved || a.nonNull) counts.additionalActions += 1;
    }
    if (d.stream && ofKey(d, 'Type').mask & BIT.EmbeddedFile) files.add(`n${owner.num}`);
    addEmbeddedFiles(d);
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
      }
    }
  }
  counts.embeddedFile = files.size;
  return counts;
}
