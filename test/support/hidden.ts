// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files with a page object (7) that only a reader rebuilding the file may find: written with an unusual
// header, after unusual bytes on its line, in junk, stream data, a string, a hex string or after %%EOF.

import { latin1 } from './build.ts';

export type HiddenPlace = 'junk' | 'stream' | 'string' | 'hex' | 'eof';

export interface HiddenOptions {
  /** The header, for example `7 %c\n0 obj`. */
  header: string;
  /** Bytes before the header on its first line, for example `(%) `. */
  prefix?: string;
  where: HiddenPlace;
  /** A harmless page 7 elsewhere. */
  decoy?: boolean;
  /** A cross-reference table (with object 7 pointing at the decoy or page 3) or none. */
  xref?: 'none' | 'wrong';
  /** A marker in the page, for oracles that print text. */
  marker?: string;
}

/** The hidden page: an annotation whose action is a script. */
export const hiddenPage = (o: HiddenOptions): string =>
  `${o.prefix ?? ''}${o.header}\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 300 300] /A << /S /JavaScript /JS (app.launchURL\\("https://reached.invalid/"\\)) >> >>] >>\nendobj\n`;

export function hiddenFile(o: HiddenOptions): Uint8Array {
  const hidden = hiddenPage(o);
  let body = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets = new Map<number, number>();
  const add = (num: number, text: string): void => {
    offsets.set(num, body.length);
    body += `${num} 0 obj\n${text}\nendobj\n`;
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, '<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>');
  add(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
  if (o.decoy) add(7, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
  if (o.where === 'junk') body += hidden;
  if (o.where === 'stream') {
    const data = `x\nendstream\n${hidden}`;
    add(6, `<< /Length ${data.length} >>\nstream\n${data}\nendstream`);
  }
  if (o.where === 'string') add(6, `(${hidden.replace(/[()\\]/g, (c) => `\\${c}`)})`);
  // Raw: the first > ends the hex string for a parser; a reader rebuilding the file sees the header.
  if (o.where === 'hex') add(6, `<${hidden}>`);
  let xref = '';
  if (o.xref === 'wrong') {
    const at = body.length;
    const nums = [...offsets.keys()].concat(o.decoy ? [] : [7]).sort((a, b) => a - b);
    xref = 'xref\n0 1\n0000000000 65535 f \n';
    for (const n of nums) xref += `${n} 1\n${String(offsets.get(n) ?? offsets.get(3)!).padStart(10, '0')} 00000 n \n`;
    xref += `trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`;
  } else {
    xref = 'trailer\n<< /Root 1 0 R >>\nstartxref\n999\n%%EOF\n';
  }
  body += xref;
  if (o.where === 'eof') body += hidden;
  return latin1(body);
}

interface PdfjsDocument {
  numPages: number;
  getPage(n: number): Promise<{ getAnnotations(): Promise<{ unsafeUrl?: string; url?: string }[]> }>;
}

/**
 * Whether pdf.js reaches the hidden script: pdf.js turns a script that only opens a URL into the link's URL (its
 * page count alone follows /Count, and it does not hand out other scripts without scripting enabled).
 */
export async function reachesScript(d: PdfjsDocument): Promise<boolean> {
  for (let p = 1; p <= Math.min(d.numPages, 4); p += 1) {
    try {
      const annotations = await (await d.getPage(p)).getAnnotations();
      if (annotations.some((a) => `${a.unsafeUrl ?? ''}${a.url ?? ''}`.includes('reached.invalid'))) return true;
    } catch {
      // this page does not load
    }
  }
  return false;
}

export interface NameOptions {
  /** The header of the hidden definition of object 9, for example `9 %c 8\n0 obj`. */
  header: string;
  prefix?: string;
  where: HiddenPlace;
  /** Where the harmless definition of 9 (`/GoTo`) stands: before the hidden one, after it, or nowhere. */
  decoy: 'before' | 'after' | 'none';
  xref?: 'none' | 'wrong';
}

/**
 * Object 9 is the action type `/Launch`, used by reference from a link's action (`/S 9 0 R`); a harmless
 * definition of 9 (`/GoTo`) stands elsewhere. Readers that rebuild the file may take the hidden one.
 */
export function hiddenNameFile(o: NameOptions): Uint8Array {
  const hidden = `${o.prefix ?? ''}${o.header}\n/Launch\nendobj\n`;
  let body = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  const offsets = new Map<number, number>();
  const add = (num: number, text: string): void => {
    offsets.set(num, body.length);
    body += `${num} 0 obj\n${text}\nendobj\n`;
  };
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  add(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 300 300] /A 10 0 R >>] >>');
  if (o.decoy === 'before') add(9, '/GoTo');
  add(10, '<< /S 9 0 R /D [3 0 R /Fit] /F (calc.exe) >>');
  if (o.where === 'junk') body += hidden;
  if (o.where === 'stream') {
    const data = `x\nendstream\n${hidden}`;
    add(6, `<< /Length ${data.length} >>\nstream\n${data}\nendstream`);
  }
  if (o.where === 'string') add(6, `(${hidden.replace(/[()\\]/g, (c) => `\\${c}`)})`);
  if (o.where === 'hex') add(6, `<${hidden}>`);
  if (o.decoy === 'after') add(9, '/GoTo');
  if (o.xref === 'wrong') {
    const at = body.length;
    let xref = 'xref\n0 1\n0000000000 65535 f \n';
    for (const n of [...offsets.keys()].sort((a, b) => a - b)) xref += `${n} 1\n${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`;
    body += `${xref}trailer\n<< /Size 11 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`;
  } else {
    body += 'trailer\n<< /Root 1 0 R >>\nstartxref\n999\n%%EOF\n';
  }
  if (o.where === 'eof') body += hidden;
  return latin1(body);
}

/** Whether pdf.js takes the hidden `/Launch`: it turns a launch action's /F into the link's URL. */
export async function reachesLaunch(d: PdfjsDocument): Promise<boolean> {
  try {
    const annotations = (await (await d.getPage(1)).getAnnotations()) as { unsafeUrl?: string; url?: string }[];
    return annotations.some((a) => `${a.unsafeUrl ?? ''}${a.url ?? ''}`.includes('calc.exe'));
  } catch {
    return false;
  }
}
