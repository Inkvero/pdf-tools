// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `merge`: every input added to a merger in order, then the merged file written, all under one time limit and one
// abort signal. One input alone is checked as every input is, then given back as it was. The report is made once
// every input is in: what the merged file carries of each (its output intent, its language) depends on them all.

import { limitError, PdfToolsError, reported, type PdfToolsErrorCode } from './errors.ts';
import type { Findings } from './mergeable.ts';
import { Merger, type Clock } from './merger.ts';
import { readArguments, readMergeArguments } from './options.ts';
import type { MergeInputReport, MergeOptions, MergeResult } from './types.ts';

/** The errors that are about one input: they name it in `details.input`. */
const ABOUT_AN_INPUT = new Set<PdfToolsErrorCode>(['NOT_PDF', 'DAMAGED', 'ENCRYPTED', 'WRONG_PASSWORD', 'UNSUPPORTED_SECURITY', 'LIMIT_EXCEEDED', 'NOT_MERGEABLE']);

/** `error` with `details.input` set to `input` when it is about that input. */
function aboutInput(error: unknown, input: number): PdfToolsError {
  const e = reported(error);
  if (!ABOUT_AN_INPUT.has(e.code) || e.details.input !== undefined) return e;
  return new PdfToolsError(e.code, e.message, { ...e.details, input });
}

export async function merge(inputs: readonly Uint8Array[], options?: MergeOptions): Promise<MergeResult> {
  const snapshot = readMergeArguments(inputs, options);
  const started = performance.now();
  const clock: Clock | undefined = snapshot.timeoutMs === undefined ? undefined : { started, timeoutMs: snapshot.timeoutMs };
  const call = { signal: snapshot.signal };

  if (snapshot.inputs.length === 1) {
    // One input: checked as every input is, then returned as it was (no padding, nothing left out).
    let own: Uint8Array;
    try {
      own = readArguments(snapshot.inputs[0], { limits: snapshot.limits }).bytes;
      if (own.length > snapshot.merge.maxMergedBytes) throw limitError('maxMergedBytes', snapshot.merge.maxMergedBytes, 'the merged file would be too large');
    } catch (error) {
      throw aboutInput(error, 0);
    }
    const m = new Merger({ limits: snapshot.limits, merge: { ...snapshot.merge, maxMergedBytes: Number.MAX_SAFE_INTEGER }, pdfa: snapshot.pdfa });
    let pages: number;
    try {
      ({ pages } = await m.add(own, call, clock));
    } catch (error) {
      throw aboutInput(error, 0);
    }
    const report: MergeInputReport = { pages, padded: false, unchanged: true, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] };
    return { bytes: own, pdfa: null, report: { inputs: [report], pdfaReason: 'unchanged', pdfaInput: 0 } };
  }

  const m = new Merger({ padToEven: snapshot.padToEven, limits: snapshot.limits, merge: snapshot.merge, pdfa: snapshot.pdfa });
  const added: { pages: number; padded: boolean; findings: Findings }[] = [];
  for (let i = 0; i < snapshot.inputs.length; i += 1) {
    try {
      added.push(await m.add(snapshot.inputs[i], call, clock));
    } catch (error) {
      throw aboutInput(error, i);
    }
  }
  const outcome = m.outcome;
  const bytes = await m.finish(call, clock);
  const carried = { outputIntents: outcome.pdfa, language: outcome.lang };
  const reports = added.map(({ pages, padded, findings }): MergeInputReport => ({
    pages,
    padded,
    unchanged: false,
    dropped: findings.dropped(carried),
    attachments: findings.attachments,
    replacedDefinitions: findings.replaced,
    claims: findings.claims,
  }));
  return { bytes, pdfa: outcome.pdfa ? { part: 2, conformance: 'B' } : null, report: { inputs: reports, pdfaReason: outcome.reason, pdfaInput: outcome.input } };
}
