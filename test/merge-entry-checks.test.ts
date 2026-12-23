// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The checks a merge makes of one dictionary's own keys, for a dictionary of more than 4,096 entries: its entries gone
// through in steps, a checkpoint and a step after every 4,096, a key written twice found there, and the keys the
// accepted form refuses looked up among those entries. The fault found, the entries left out and the findings are
// those of the checks made at once, wherever the key stands; an abort during the checks is seen at the next step. The
// files are made in code.

import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { merge } from '../src/index.ts';
import { Findings, InputRules } from '../src/mergeable.ts';
import { readArguments } from '../src/options.ts';
import type { Reader } from '../src/reader.ts';
import type { Limits } from '../src/types.ts';
import { PdfRef, type PdfValue } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';

/** A one-page registration form of a made-up club whose page refers, through its resources, to object 10, `body`. */
function form(body: string): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Properties << /P0 10 0 R >> >> /Contents 4 0 R >>' },
    { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Registration form) Tj ET\n' },
    { num: 10, body },
  ];
  return buildPdf({ objects });
}

/** `bytes` read as a merge reads an input (with `signal`), and object 10. (The checks of the whole input are not made.) */
async function read(bytes: Uint8Array, limits: Partial<Limits> = {}, signal?: AbortSignal): Promise<{ reader: Reader; leaves: PageNode[]; value: PdfValue }> {
  const snapshot = readArguments(bytes, { limits });
  const work = new Work(snapshot.limits, signal);
  const reading: Partial<Reading> = {};
  await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  await drive(readPages(reader, catalog, 0, leaves), work);
  return { reader, leaves, value: reader.resolve(new PdfRef(10, 0)) };
}

/** What a check gives: its value and findings, or its error's code and reason. */
function settle(f: () => PdfValue, findings: Findings): unknown {
  try {
    return { value: f(), dropped: findings.dropped() };
  } catch (error) {
    const e = error as { code?: string; details?: unknown };
    return { code: e.code, details: e.details };
  }
}

/** Runs `steps` to the end and gives its value. */
function run<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** `n` entries `/K<i> <i>`. */
const entries = (n: number): string => Array.from({ length: n }, (_, i) => `/K${i} ${i}`).join(' ');

describe("the checks of a large dictionary's own keys", () => {
  it('find what the checks at once find, wherever the key stands among 20,000 entries', async () => {
    const keys = ['/OC 1', '/Type /OCG', '/ByteRange [0 1 2 3]', '/Type /Sig', '/FT /Tx', '/EF << >>', '/Type /EmbeddedFile', '/AA << >>', '/AF []', '/Type /Annot /Subtype /Link', '/Subtype /Widget /Rect [0 0 1 1]', '/K7 8', '/Note (club)'];
    for (const key of keys) {
      for (const at of [0, 4_095, 4_096, 19_999]) {
        const list = entries(20_000).split(' /');
        list.splice(at, 0, key.slice(1));
        const { reader, leaves, value } = await read(form(`<< /${list.join(' /')} >>`));
        const atOnce = new Findings();
        const inSteps = new Findings();
        const once = settle(() => new InputRules(reader, leaves, atOnce).object(value), atOnce);
        const steps = settle(() => run(new InputRules(reader, leaves, inSteps).objectSteps(value)), inSteps);
        expect(steps, `${key} at ${at}`).toEqual(once);
      }
    }
  });

  it('go through the entries in steps: a key written twice at the end is found after a step per 4,096 entries', async () => {
    const { reader, leaves, value } = await read(form(`<< ${entries(20_000)} /K0 1 >>`));
    const steps = new InputRules(reader, leaves, new Findings()).objectSteps(value);
    let n = 0;
    expect(() => {
      while (!steps.next().done) n += 1;
    }).toThrow(expect.objectContaining({ code: 'DAMAGED', details: expect.objectContaining({ reason: 'more than one reading' }) }));
    // One step before the checks (the dictionary counted as all its entries), then one per 4,096 entries.
    expect(n).toBeGreaterThanOrEqual(1 + 4);
  });

  it('see an abort at the next step of the checks', async () => {
    const controller = new AbortController();
    const { reader, leaves, value } = await read(form(`<< ${entries(20_000)} >>`), {}, controller.signal);
    const steps = new InputRules(reader, leaves, new Findings()).objectSteps(value);
    // The step before the checks, and the first inside them.
    expect(steps.next().done).toBe(false);
    expect(steps.next().done).toBe(false);
    controller.abort();
    expect(() => steps.next()).toThrow(expect.objectContaining({ code: 'ABORTED' }));
  });

  it('merge such a dictionary as before: with maxObjectValues raised, one of 300,000 entries', async () => {
    const big = form(`<< ${entries(300_000)} >>`);
    const limits = { maxObjectValues: 2_000_000 };
    const merged = await merge([big], { limits });
    expect(merged.report.inputs[0]).toMatchObject({ pages: 1, dropped: [] });
    // The page's resources hold the dictionary as it was, entry for entry.
    expect(Buffer.from(merged.bytes).toString('latin1')).toContain('/K299999 299999');
  });
});
