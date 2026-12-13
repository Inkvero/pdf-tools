// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What one call of `readPageImage` gave, and how it compares with the independent reader of the same bytes
// (page-image-reference.ts) and with the checker of the model the file was built from (page-image-model.mjs).

import { PdfToolsError, readPageImage, type PageImage } from '../../src/index.ts';
import type { ModelVerdict } from './page-image-model.mjs';
import { oracle as reference, type OracleAnswer } from './page-image-reference.ts';

export type Outcome = { result: PageImage } | { error: PdfToolsError };

/** The call's result, or the `PdfToolsError` it rejected with; anything else thrown is passed on. */
export async function outcomeOf(bytes: Uint8Array, options: Record<string, unknown>): Promise<Outcome> {
  try {
    return { result: await readPageImage(bytes, options) };
  } catch (error) {
    if (error instanceof PdfToolsError) return { error };
    throw error;
  }
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && Buffer.compare(a, b) === 0;

/** The reference reader's answer for a call with a valid page index, or undefined for an invalid one. */
export function referenceOf(bytes: Uint8Array, options: Record<string, unknown>): OracleAnswer | undefined {
  const index = options.pageIndex === undefined ? 0 : options.pageIndex;
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return undefined;
  return reference(bytes, index);
}

/**
 * Why the outcome is wrong against the reference reader's answer, or '' when it is right. An accepted page must
 * carry exactly what the reference found, the stored bytes included; a refusal must carry the reference's reason
 * and detail; where the reference is unsure, the library must not accept.
 */
export function againstReference(outcome: Outcome, answer: OracleAnswer, bytes: Uint8Array): string {
  // Damage the reference names (compressed content that is not one whole stream) must be the error, not a result.
  if (!answer.ok && answer.reason === 'DAMAGED') {
    if ('error' in outcome) return outcome.error.code === 'DAMAGED' ? '' : `the reference says damaged, the library threw ${outcome.error.code}`;
    return `the reference says damaged (${answer.why}), the library ${outcome.result.ok ? 'accepts' : `refuses: ${outcome.result.reason}`}`;
  }
  if ('error' in outcome) return answer.ok ? `the reference accepts, the library threw ${outcome.error.code}` : '';
  const r = outcome.result;
  if (answer.ok) {
    if (!r.ok) return `the reference accepts, the library refuses: ${r.reason}/${r.detail ?? '-'}`;
    const stored = bytes.subarray(answer.image.start, answer.image.end);
    const fields =
      r.pageIndex === answer.pageIndex &&
      r.rotate === answer.rotate &&
      r.image.width === answer.image.width &&
      r.image.height === answer.image.height &&
      r.image.components === answer.image.components &&
      r.image.colorSpace === answer.image.colorSpace &&
      r.image.filter === 'DCTDecode' &&
      JSON.stringify(r.mask) === JSON.stringify(answer.mask);
    if (!fields) return 'accepted by both, but the description differs';
    return same(r.image.data, stored) ? '' : 'accepted by both, but the bytes differ';
  }
  if (r.ok) return `a false accept: the reference says ${answer.reason}/${answer.detail ?? '-'} (${answer.why})`;
  if (answer.reason === 'ORACLE_UNSURE') return '';
  if (r.reason !== answer.reason || (r.detail ?? null) !== (answer.detail ?? null)) {
    return `the library says ${r.reason}/${r.detail ?? '-'}, the reference ${answer.reason}/${answer.detail ?? '-'} (${answer.why})`;
  }
  return '';
}

/** Why the outcome is wrong against the model's verdict, or ''. */
export function againstModel(outcome: Outcome, verdict: ModelVerdict): string {
  if ('error' in outcome || !outcome.result.ok) return '';
  const r = outcome.result;
  if (verdict.inForm === false) return `a false accept: the model says ${verdict.why ?? 'outside the form'}`;
  const e = verdict.expected;
  if (!e) return 'accepted, but the model gives nothing to compare with';
  const fields =
    r.pageIndex === e.pageIndex &&
    r.rotate === e.rotate &&
    r.image.width === e.image.width &&
    r.image.height === e.image.height &&
    r.image.components === e.image.components &&
    r.image.colorSpace === e.image.colorSpace &&
    r.image.filter === e.image.filter &&
    JSON.stringify(r.mask) === JSON.stringify(e.mask);
  if (!fields) return 'accepted, but the description differs from the model';
  return same(r.image.data, e.image.data) ? '' : 'accepted, but the bytes differ from the model';
}
