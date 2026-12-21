// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `merge` and `createMerger`. Both add inputs to the merger inside (merger.ts) and write the file with it; the report is
// made at the end, once the inputs present are known: what the merged file carries of each (its output intent, its
// language) depends on them all. `merge` adds its inputs in order, all under one time limit and one abort signal, and
// gives one input alone back as it was, after checking it as every input is checked.

import { limitError, PdfToolsError, reported, type PdfToolsErrorCode } from './errors.ts';
import type { Findings } from './mergeable.ts';
import { Merger as MergedFile, type CallOptions, type Clock, type MergerOptions } from './merger.ts';
import { readArguments, readMergeArguments, readMergerOptions } from './options.ts';
import type { Merger, MergeInputReport, MergeOptions, MergeResult } from './types.ts';

/** The errors that are about one input: they name it in `details.input`. */
const ABOUT_AN_INPUT = new Set<PdfToolsErrorCode>(['NOT_PDF', 'DAMAGED', 'ENCRYPTED', 'WRONG_PASSWORD', 'UNSUPPORTED_SECURITY', 'LIMIT_EXCEEDED', 'NOT_MERGEABLE']);

/** `error` with `details.input` set to `input` when it is about that input. */
function aboutInput(error: unknown, input: number): PdfToolsError {
  const e = reported(error);
  if (!ABOUT_AN_INPUT.has(e.code) || e.details.input !== undefined) return e;
  return new PdfToolsError(e.code, e.message, { ...e.details, input });
}

/** What the report says of an input, besides what depends on the other inputs. */
interface Entry {
  pages: number;
  padded: boolean;
  findings: Findings;
}

/** The merger inside with what the report needs of each input present, by id, in the order they were added. */
class Job {
  readonly file: MergedFile;
  private readonly entries = new Map<number, Entry>();

  constructor(options: MergerOptions) {
    this.file = new MergedFile(options);
  }

  async add(bytes: Uint8Array, call: CallOptions | undefined, clock: Clock | undefined): Promise<{ id: number; pages: number; padded: boolean }> {
    const { id, pages, padded, findings } = await this.file.add(bytes, call, clock);
    this.entries.set(id, { pages, padded, findings });
    return { id, pages, padded };
  }

  remove(id: number): void {
    this.file.remove(id);
    this.entries.delete(id);
  }

  async finish(call: CallOptions | undefined, clock: Clock | undefined): Promise<MergeResult> {
    // (Taken before the file is written, which lets the inputs go.)
    const outcome = this.file.outcome;
    const entries = [...this.entries.values()];
    const bytes = await this.file.finish(call, clock);
    this.entries.clear();
    const carried = { outputIntents: outcome.pdfa, language: outcome.lang };
    const reports = entries.map(({ pages, padded, findings }): MergeInputReport => ({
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
}

/** The merger `createMerger` gives. */
class OneAtATime implements Merger {
  private readonly job: Job;

  constructor(job: Job) {
    this.job = job;
  }

  add(bytes: Uint8Array, call?: CallOptions): Promise<{ id: number; pages: number; padded: boolean }> {
    return this.job.add(bytes, call, undefined);
  }

  remove(id: number): void {
    this.job.remove(id);
  }

  get size(): number {
    return this.job.file.size;
  }

  get pages(): number {
    return this.job.file.pages;
  }

  finish(call?: CallOptions): Promise<MergeResult> {
    return this.job.finish(call, undefined);
  }
}

export function createMerger(options?: Omit<MergeOptions, 'signal' | 'timeoutMs'>): Merger {
  const { limits, merge, padToEven, pdfa } = readMergerOptions(options);
  return new OneAtATime(new Job({ padToEven, limits, merge, pdfa }));
}

export async function merge(inputs: readonly Uint8Array[], options?: MergeOptions): Promise<MergeResult> {
  const snapshot = readMergeArguments(inputs, options);
  const started = performance.now();
  const clock: Clock | undefined = snapshot.timeoutMs === undefined ? undefined : { started, timeoutMs: snapshot.timeoutMs };
  const call = { signal: snapshot.signal };

  if (snapshot.inputs.length === 1) {
    // One input: checked as every input is, its copy under the limits of the merged file as any merged file of it
    // alone, then returned as it was (no padding, nothing left out), within maxMergedBytes too.
    let own: Uint8Array;
    try {
      own = readArguments(snapshot.inputs[0], { limits: snapshot.limits }).bytes;
      if (own.length > snapshot.merge.maxMergedBytes) throw limitError('maxMergedBytes', snapshot.merge.maxMergedBytes, 'the merged file would be too large');
    } catch (error) {
      throw aboutInput(error, 0);
    }
    const m = new MergedFile({ limits: snapshot.limits, merge: snapshot.merge, pdfa: snapshot.pdfa });
    let pages: number;
    try {
      ({ pages } = await m.add(own, call, clock));
    } catch (error) {
      throw aboutInput(error, 0);
    }
    const report: MergeInputReport = { pages, padded: false, unchanged: true, dropped: [], attachments: [], replacedDefinitions: 0, claims: [] };
    return { bytes: own, pdfa: null, report: { inputs: [report], pdfaReason: 'unchanged', pdfaInput: 0 } };
  }

  // Its inputs only come in: what an input brings that a later one takes away (the PDF/A objects, /Lang) is counted
  // against the limits of the merged file only once the file is finished.
  const job = new Job({ padToEven: snapshot.padToEven, limits: snapshot.limits, merge: snapshot.merge, pdfa: snapshot.pdfa, mergedLimits: 'finished' });
  for (let i = 0; i < snapshot.inputs.length; i += 1) {
    try {
      await job.add(snapshot.inputs[i], call, clock);
    } catch (error) {
      throw aboutInput(error, i);
    }
  }
  return job.finish(call, clock);
}
