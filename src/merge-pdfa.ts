// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Whether a merged file claims PDF/A-2b, and what it then carries. The claim is kept when every input allows it:
//
// - its XMP metadata claims PDF/A part 2, conformance A, B or U (as `inspect()` reads the claim);
// - it is not a PDF 2.0 file (its header or its catalog's `/Version`);
// - its catalog has exactly one output intent, with `/S /GTS_PDFA1` and an ICC profile that can be decoded;
// - that output intent, and everything it reaches, is within the form a merge accepts (it is copied as the pages'
//   objects are; one outside it is left out, and the input merged as it would be without the claim);
// - its decoded profile and its `/OutputConditionIdentifier` are those of the first input.
//
// The first input that breaks the rule decides, with the first of these reasons that applies to it. The merged file
// then carries the first input's output intent, copied as the objects the pages reach are, a new XMP packet that
// claims PDF/A-2b and names this package, and `/Lang` when every input has the same one. The claim is carried, not
// validated: nothing here looks at what the pages draw. Each input's facts depend on that input alone, and the
// decision is a fold over the inputs in order, so it can be made again over any list of them.

import { createHash } from 'node:crypto';
import type { Analysis } from './document.ts';
import { PdfToolsError } from './errors.ts';
import { decode, filtersOfSteps } from './filters.ts';
import { streamData } from './mergeable.ts';
import { pdfuaClaim } from './pdfa.ts';
import type { Reader } from './reader.ts';
import type { MergeClaim, MergePdfaReason } from './types.ts';
import { isName, PdfDict, PdfString, type PdfValue } from './values.ts';
import { PRODUCER } from './version.ts';
import type { Work } from './work.ts';

/** What one input brings to the decision. */
export interface PdfaFacts {
  /** Why the input alone does not allow the claim; undefined when it does. */
  breaks: MergePdfaReason | undefined;
  /** The SHA-256 of its decoded ICC profile (hex), when it allows the claim. */
  profile: string;
  /** Its `/OutputConditionIdentifier`, as bytes (one character each), or null when it has none. */
  condition: string | null;
  /** Its output intent as its catalog's `/OutputIntents` holds it (a reference or a dictionary), when it allows the claim. */
  intent: PdfValue | undefined;
}

/** The decision as it stands after some inputs. */
export interface PdfaState {
  /** Inputs folded in. */
  count: number;
  /** The first input's facts. */
  first: PdfaFacts | undefined;
  /** Why no claim is kept, and the input that decided it (null: the caller's option); undefined while it is kept. */
  broken: { reason: MergePdfaReason; input: number | null } | undefined;
  /** The `/Lang` every input has so far (as bytes, one character each), or null once one has another or none. */
  lang: string | null;
}

/** The decision before any input: with `pdfa: 'drop'`, no claim. */
export function startPdfa(option: 'keep' | 'drop'): PdfaState {
  return { count: 0, first: undefined, broken: option === 'drop' ? { reason: 'not-requested', input: null } : undefined, lang: null };
}

/** The decision with one more input. */
export function foldPdfa(state: PdfaState, facts: PdfaFacts, lang: string | null): PdfaState {
  const index = state.count;
  let { broken } = state;
  const first = state.first ?? facts;
  if (broken === undefined) {
    if (facts.breaks !== undefined) broken = { reason: facts.breaks, input: index };
    else if (facts.profile !== first.profile) broken = { reason: 'other-profile', input: index };
    else if (facts.condition !== first.condition) broken = { reason: 'other-condition', input: index };
  }
  return { count: index + 1, first, broken, lang: index === 0 ? lang : state.lang !== null && lang === state.lang ? lang : null };
}

/** The facts of an input when no claim can be kept whatever it holds (`pdfa: 'drop'`). */
export const NO_FACTS: PdfaFacts = { breaks: 'not-requested', profile: '', condition: null, intent: undefined };

const bytesOf = (s: PdfString): string => Buffer.from(s.bytes()).toString('latin1');

/** Bytes of a profile hashed between two steps. */
const HASH_STEP = 64 * 1024;

/**
 * What an input brings to the decision: the first reason it breaks the rule, or its decoded profile's hash, its
 * condition and its output intent. The profile is decoded under the input's limits (a limit passed is the input's
 * error); one that cannot be decoded is `no-profile`. (Whether the output intent is within the accepted form is
 * found when it is copied: `bad-output-intent`.)
 */
export function* readPdfaFacts(reader: Reader, analysis: Analysis, catalog: PdfDict, work: Work): Generator<void, PdfaFacts, void> {
  const none = (breaks: MergePdfaReason): PdfaFacts => ({ breaks, profile: '', condition: null, intent: undefined });
  const { pdfa: claim, version } = analysis.inspection;
  if (claim === null) return none('no-claim');
  if (claim.part !== 2) return none('other-part');
  if (claim.conformance !== 'A' && claim.conformance !== 'B' && claim.conformance !== 'U') return none('other-conformance');
  if (Number(version.split('.')[0]) >= 2) return none('pdf-2.0');
  const list = reader.resolve(catalog.get('OutputIntents'));
  if (!Array.isArray(list) || list.length === 0) return none('no-output-intent');
  if (list.length > 1) return none('several-output-intents');
  const intent = reader.resolve(list[0]);
  if (!(intent instanceof PdfDict) || !isName(reader.resolve(intent.get('S')), 'GTS_PDFA1')) return none('no-output-intent');
  const profile = reader.resolve(intent.get('DestOutputProfile'));
  if (!(profile instanceof PdfDict) || !profile.stream) return none('no-profile');
  let decoded: Uint8Array;
  try {
    // The data the stream's /Length gives, then its filters, read in steps, then decoded. (An encrypted input is
    // refused before this: its data needs no decryption.)
    const data = streamData(reader, profile);
    const { names, parms } = yield* filtersOfSteps(profile, (v) => reader.resolve(v), work);
    decoded = yield* decode(data, names, parms, work);
  } catch (error) {
    if (error instanceof PdfToolsError && error.code === 'DAMAGED') return none('no-profile');
    throw error;
  }
  const hash = createHash('sha256');
  for (let at = 0; at < decoded.length; at += HASH_STEP) {
    hash.update(decoded.subarray(at, Math.min(decoded.length, at + HASH_STEP)));
    work.checkpoint();
    yield;
  }
  const condition = reader.resolve(intent.get('OutputConditionIdentifier'));
  return { breaks: undefined, profile: hash.digest('hex'), condition: condition instanceof PdfString ? bytesOf(condition) : null, intent: list[0] };
}

/** The input's `/Lang` as bytes (one character each), or null when it has none that is a string. */
export function readLang(reader: Reader, catalog: PdfDict): string | null {
  const lang = reader.resolve(catalog.get('Lang'));
  return lang instanceof PdfString ? bytesOf(lang) : null;
}

/** The claims besides PDF/A the input's XMP metadata makes, in the order of `MergeClaim`. */
export function* readClaims(analysis: Analysis, work: Work): Generator<void, MergeClaim[], void> {
  const claims: MergeClaim[] = [];
  const { eInvoice } = analysis.metadata;
  if (analysis.packet !== null && (yield* pdfuaClaim(analysis.packet, () => work.checkpoint())) !== null) claims.push('pdf-ua');
  if (eInvoice !== null) claims.push('e-invoice');
  return claims;
}

/**
 * The XMP packet of a merged file that claims PDF/A-2b: the claim, the format and this package as the producer;
 * nothing else (no date: there is no clock). UTF-8, written unfiltered.
 */
export const XMP_PACKET: Uint8Array = new TextEncoder().encode(
  [
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">',
    '<pdfaid:part>2</pdfaid:part>',
    '<pdfaid:conformance>B</pdfaid:conformance>',
    '<dc:format>application/pdf</dc:format>',
    `<pdf:Producer>${PRODUCER.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pdf:Producer>`,
    '</rdf:Description>',
    '</rdf:RDF>',
    '</x:xmpmeta>',
    '<?xpacket end="r"?>',
  ].join('\n'),
);

/** The dictionary of the XMP packet's stream. */
export const XMP_DICT = `<</Type/Metadata/Subtype/XML/Length ${XMP_PACKET.length}>>`;
