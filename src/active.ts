// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Active content, counted on parsed objects: dictionary keys and the names that are their values, never
// raw bytes. Every definition is visited (every revision, replaced and hidden ones, and those inside object
// streams), and every dictionary nested in it. References in the values that decide a kind (/S, /Subtype,
// /Type, /OpenAction, /AA, /EF) are followed through every definition of the object referred to, so a
// value hidden behind a chain of references, or in an earlier revision, still counts.

import type { ActiveCounts } from './types.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from './values.ts';
import type { Definition, Reader } from './reader.ts';

const MEDIA_ACTIONS = new Set(['Sound', 'Movie', 'Rendition']);
const THREE_D = new Set(['3D', 'U3D', 'PRC']);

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
});

/** Counts the active content of every definition the reader holds. */
export function* countActive(reader: Reader): Generator<void, ActiveCounts, void> {
  const counts = emptyCounts();
  const files = new Set<string>();
  let anonymous = 0;

  const names = (d: PdfDict, key: string): { names: Set<string>; unresolved: boolean } => {
    const values = d.all(key);
    if (values.length === 0) return { names: new Set(), unresolved: false };
    const r = reader.resolveAll(values);
    const out = new Set<string>();
    for (const v of r.values) if (v instanceof PdfName) out.add(v.name);
    return { names: out, unresolved: r.unresolved };
  };

  const visitDict = (d: PdfDict, owner: Definition): void => {
    const s = names(d, 'S');
    const sub = names(d, 'Subtype');
    const S = s.names;
    // An action whose type cannot be resolved (a reference loop, or a chain longer than maxDepth) is
    // counted as JavaScript, the most dangerous kind: it can only be a crafted file.
    if (S.has('JavaScript') || d.has('JS') || s.unresolved) counts.javascript += 1;
    if (S.has('Launch')) counts.launch += 1;
    if (S.has('URI')) counts.uri += 1;
    if (S.has('SubmitForm')) counts.submitForm += 1;
    if (S.has('ImportData')) counts.importData += 1;
    if (S.has('GoToR')) counts.goToRemote += 1;
    if (S.has('GoToE')) counts.goToEmbedded += 1;
    if ([...S].some((n) => MEDIA_ACTIONS.has(n))) counts.media += 1;
    if (sub.names.has('RichMedia') || S.has('RichMediaExecute')) counts.richMedia += 1;
    if ([...sub.names].some((n) => THREE_D.has(n)) || d.has('OnInstantiate')) counts.threeD += 1;
    if (d.has('XFA')) counts.xfa += 1;
    if (d.has('OpenAction')) {
      // A destination (an array) only opens a page; an action dictionary is counted.
      const r = reader.resolveAll(d.all('OpenAction'));
      if (r.unresolved || r.values.some((v) => v instanceof PdfDict)) counts.openAction += 1;
    }
    if (d.has('AA')) {
      const r = reader.resolveAll(d.all('AA'));
      if (r.unresolved || r.values.some((v) => v !== null)) counts.additionalActions += 1;
    }
    if (d.stream && names(d, 'Type').names.has('EmbeddedFile')) files.add(`n${owner.num}`);
    if (d.has('EF')) {
      const r = reader.resolveAll(d.all('EF'));
      let found = false;
      for (const ef of r.values) {
        if (!(ef instanceof PdfDict)) continue;
        for (const [, f] of ef.entries) {
          if (f === null) continue;
          files.add(f instanceof PdfRef ? `n${f.num}` : `a${(anonymous += 1)}`);
          found = true;
        }
      }
      if (!found && (r.unresolved || r.values.some((v) => v !== null))) files.add(`a${(anonymous += 1)}`);
    }
  };

  for (const def of reader.defs) {
    yield;
    const stack: PdfValue[] = [def.value];
    while (stack.length > 0) {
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
