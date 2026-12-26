// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What the stamp's report says about the file itself: whether it was repaired or is encrypted, whether it is signed
// or certified with no changes allowed, which kinds of active content it holds, whether it claims PDF/A, and the
// colour space of its PDF/A output intent (which the stamp's colour follows; a calibrated one when the file claims
// PDF/A without such an intent). Nothing here changes what is written.

import type { Analysis } from './document.ts';
import type { Reader } from './reader.ts';
import type { StampIntent } from './stamp-layout.ts';
import type { ActiveKind, StampReport } from './types.ts';
import { isName, PdfDict, PdfRef, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

export type StampFacts = Omit<StampReport, 'pages' | 'lines' | 'truncated' | 'replaced'> & { intent: StampIntent };

/** The order `activeContent` lists the kinds in: that of `ActiveKind`. */
const KIND_ORDER = {
  javascript: 0,
  launch: 1,
  uri: 2,
  uriOther: 3,
  submitForm: 4,
  importData: 5,
  embeddedFile: 6,
  xfa: 7,
  richMedia: 8,
  openAction: 9,
  additionalActions: 10,
  goToRemote: 11,
  goToEmbedded: 12,
  media: 13,
  threeD: 14,
  unresolved: 15,
} satisfies Record<ActiveKind, number>;

/** Output intents looked at: more than any file has. */
const MAX_INTENTS = 64;
/** Entries of a signature's /Reference looked at: more than any signature has. */
const MAX_REFERENCES = 64;
/** Form fields walked between two turns of the event loop (each one checks the time limit and the abort). */
const FIELD_STEP = 256;

export function* stampFacts(reader: Reader, catalog: PdfDict, analysis: Analysis, work: Work): Generator<void, StampFacts, void> {
  const { inspection } = analysis;
  const activeContent = (Object.keys(KIND_ORDER) as ActiveKind[]).sort((a, b) => KIND_ORDER[a] - KIND_ORDER[b]).filter((k) => inspection.active[k] > 0);
  const certifiedNoChanges = certifiesNoChanges(reader, catalog);
  const signed = catalog.has('Perms') || certifiedNoChanges || (yield* hasSignedField(reader, catalog, work));
  return {
    repaired: inspection.structure.repaired,
    encrypted: inspection.encrypted !== null,
    signed,
    certifiedNoChanges,
    activeContent,
    pdfaClaim: inspection.pdfa !== null,
    // A device colour in a PDF/A file needs a PDF/A output intent; without one the stamp's colour is calibrated.
    intent: inspection.pdfa !== null && pdfaIntent(reader, catalog) === undefined ? 'calibrated' : intentSpace(reader, catalog),
  };
}

/**
 * Whether a field under the catalog's `/AcroForm /Fields` is a signature field (`/FT /Sig`, on it or inherited from a
 * parent field) with a value (`/V`). The tree is walked through `/Kids`, each object once, at most `maxDepth` levels
 * deep (deeper fields are not looked at), with a check of the time limit and the abort per field.
 */
function* hasSignedField(reader: Reader, catalog: PdfDict, work: Work): Generator<void, boolean, void> {
  const form = reader.resolve(catalog.get('AcroForm'));
  if (!(form instanceof PdfDict)) return false;
  const top = reader.resolve(form.get('Fields'));
  if (!Array.isArray(top)) return false;
  const seen = new Set<number>();
  const seenDirect = new Set<PdfDict>();
  const stack: { v: PdfValue; sig: boolean; depth: number }[] = [];
  for (let i = top.length - 1; i >= 0; i -= 1) stack.push({ v: top[i], sig: false, depth: 1 });
  let walked = 0;
  while (stack.length > 0) {
    work.checkpoint();
    if ((++walked & (FIELD_STEP - 1)) === 0) yield;
    const { v, sig: inheritedSig, depth } = stack.pop()!;
    if (v instanceof PdfRef) {
      if (seen.has(v.num)) continue;
      seen.add(v.num);
    }
    const field = reader.resolve(v);
    if (!(field instanceof PdfDict)) continue;
    if (!(v instanceof PdfRef)) {
      if (seenDirect.has(field)) continue;
      seenDirect.add(field);
    }
    const sig = field.has('FT') ? isName(reader.resolve(field.get('FT')), 'Sig') : inheritedSig;
    if (sig && reader.resolve(field.get('V')) !== null) return true;
    if (depth >= work.limits.maxDepth) continue;
    const kids = reader.resolve(field.get('Kids'));
    if (Array.isArray(kids)) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push({ v: kids[i], sig, depth: depth + 1 });
  }
  return false;
}

/**
 * Whether the catalog's `/Perms /DocMDP` signature certifies the file with no changes allowed: an entry of its
 * `/Reference` with `/TransformMethod /DocMDP` whose `/TransformParams /P` is 1 (a missing `/P` means 2).
 */
function certifiesNoChanges(reader: Reader, catalog: PdfDict): boolean {
  const perms = reader.resolve(catalog.get('Perms'));
  if (!(perms instanceof PdfDict)) return false;
  const signature = reader.resolve(perms.get('DocMDP'));
  if (!(signature instanceof PdfDict)) return false;
  const references = reader.resolve(signature.get('Reference'));
  if (!Array.isArray(references)) return false;
  for (const item of references.slice(0, MAX_REFERENCES)) {
    const reference = reader.resolve(item);
    if (!(reference instanceof PdfDict) || !isName(reader.resolve(reference.get('TransformMethod')), 'DocMDP')) continue;
    const params = reader.resolve(reference.get('TransformParams'));
    const p = params instanceof PdfDict ? reader.resolve(params.get('P')) : undefined;
    return (p ?? 2) === 1;
  }
  return false;
}

/**
 * The colour space of the file's PDF/A output intent (the first `/S /GTS_PDFA1` entry of the catalog's
 * `/OutputIntents`), from its profile's `/N`: 1 gray, 3 RGB, 4 CMYK. Undefined when there is none or it says something
 * else: the stamp is then drawn in DeviceRGB.
 */
export function intentSpace(reader: Reader, catalog: PdfDict): 'gray' | 'rgb' | 'cmyk' | undefined {
  const intent = pdfaIntent(reader, catalog);
  if (!intent) return undefined;
  const profile = reader.resolve(intent.get('DestOutputProfile'));
  const n = profile instanceof PdfDict ? reader.resolve(profile.get('N')) : undefined;
  return n === 1 ? 'gray' : n === 3 ? 'rgb' : n === 4 ? 'cmyk' : undefined;
}

/** The file's PDF/A output intent: the first `/S /GTS_PDFA1` entry of the catalog's `/OutputIntents`. */
function pdfaIntent(reader: Reader, catalog: PdfDict): PdfDict | undefined {
  const list = reader.resolve(catalog.get('OutputIntents'));
  if (!Array.isArray(list)) return undefined;
  for (const item of list.slice(0, MAX_INTENTS)) {
    const intent = reader.resolve(item);
    if (intent instanceof PdfDict && isName(reader.resolve(intent.get('S')), 'GTS_PDFA1')) return intent;
  }
  return undefined;
}
