// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Two slow readings of the PDF/A claim in an XMP packet, written for the tests, not shared with the library:
//
//  - `claimRegex`: the rule as the first releases wrote it, with regular expressions. It is slow on long
//    values, so it is used on short packets only.
//  - `claimReference`: the same rule by plain scanning, one prefix at a time. It takes time in proportion to
//    the prefixes times the text, but no more than that, so it can read a long value. It also holds a few
//    deliberately wrong readings (`Plant`), used to show that a test notices a change.
//
// The rule (every prefix bound to the pdfaid namespace, in order of first appearance; for each, `part` is the
// first match anywhere in the text, not anchored on the left, of the attribute form, else of the element form;
// the first prefix that has a `part` decides: a `part` that is not 1 to 4 gives no claim) is written in the
// public documentation of `inspect()`; nothing else is assumed.

export type Claim = null | { part: 1 | 2 | 3 | 4; conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null };

/** A wrong reading, for the tests that show a planted change is seen. */
export type Plant =
  | 'anchored' // a match must not follow a name character
  | 'element-first' // the element form is tried before the attribute form
  | 'last-prefix' // the last prefix decides, not the first
  | 'bad-part-skips' // a part that is not 1 to 4 goes on to the next prefix
  | 'unescaped-dot' // `.` in a prefix matches any character
  | 'dash-truncated' // a prefix is read up to its first `-`
  | 'ascii-space' // white space is the ASCII one only
  | 'no-trim' // a value keeps its white space
  | 'second-match' // the second match, not the first
  | 'no-conformance' // the conformance is not read (always null)
  | 'seven-bits' // a non-ASCII character is taken for the ASCII one with the same low seven bits
  | 'u180e-space' // U+180E is white space
  | 'fullwidth'; // the fullwidth colon, less-than, greater-than, equals sign and quote are the ASCII ones

const PREFIXES = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*["']http:\/\/www\.aiim\.org\/pdfa\/ns\/id\/["']/g;

/** The reading of the first releases, verbatim. Short packets only. */
export function claimRegex(xmp: string): Claim {
  const prefixes = new Set<string>();
  for (const m of xmp.matchAll(PREFIXES)) prefixes.add(m[1]);
  const field = (p: string, name: string): string | undefined => {
    const esc = p.replace(/[.]/g, '\\.');
    const attr = new RegExp(`${esc}:${name}\\s*=\\s*["']\\s*([^"'<]*?)\\s*["']`).exec(xmp);
    if (attr) return attr[1];
    const el = new RegExp(`<${esc}:${name}>\\s*([^<]*?)\\s*</${esc}:${name}>`).exec(xmp);
    return el?.[1];
  };
  for (const p of prefixes) {
    const part = field(p, 'part');
    if (part === undefined) continue;
    if (!/^[1-4]$/.test(part)) return null;
    const c = field(p, 'conformance');
    if (c === undefined || c === '') return { part: Number(part) as 1 | 2 | 3 | 4, conformance: null };
    const upper = c.toUpperCase();
    if (!/^[ABUFE]$/.test(upper)) return null;
    return { part: Number(part) as 1 | 2 | 3 | 4, conformance: upper as 'A' | 'B' | 'U' | 'F' | 'E' };
  }
  return null;
}

const NAME_CHAR = /[\w.:-]/;

/** The same reading by plain scanning. */
export function claimReference(text: string, plant?: Plant): Claim {
  const xmp = plant === 'fullwidth' ? text.replace(/[\uff1a\uff1c\uff1e\uff1d\uff02]/g, (c) => ':<>="'['\uff1a\uff1c\uff1e\uff1d\uff02'.indexOf(c)]) : plant === 'seven-bits' ? text.replace(/[\u0080-\uffff]/g, (c) => String.fromCharCode(c.charCodeAt(0) & 127)) : text;
  const isSpace = plant === 'ascii-space' ? (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v' : (c: string): boolean => /\s/.test(c) || (plant === 'u180e-space' && c === '\u180e');
  const skip = (at: number): number => {
    while (at < xmp.length && isSpace(xmp[at])) at += 1;
    return at;
  };
  const trim = (from: number, to: number): string => {
    if (plant === 'no-trim') return xmp.slice(from, to);
    while (from < to && isSpace(xmp[from])) from += 1;
    while (to > from && isSpace(xmp[to - 1])) to -= 1;
    return xmp.slice(from, to);
  };
  const same = (at: number, text: string, dotAny: boolean): boolean => {
    if (at + text.length > xmp.length) return false;
    for (let i = 0; i < text.length; i += 1) if (xmp[at + i] !== text[i] && !(dotAny && text[i] === '.')) return false;
    return true;
  };

  const attribute = (p: string, name: string): string | undefined => {
    const needle = `${p}:${name}`;
    let seen = 0;
    for (let i = 0; i + needle.length <= xmp.length; i += 1) {
      if (!same(i, needle, plant === 'unescaped-dot')) continue;
      if (plant === 'anchored' && i > 0 && NAME_CHAR.test(xmp[i - 1])) continue;
      let j = skip(i + needle.length);
      if (xmp[j] !== '=') continue;
      j = skip(j + 1);
      if (xmp[j] !== '"' && xmp[j] !== "'") continue;
      const from = j + 1;
      let end = from;
      while (end < xmp.length && xmp[end] !== '"' && xmp[end] !== "'" && xmp[end] !== '<') end += 1;
      if (xmp[end] !== '"' && xmp[end] !== "'") continue;
      seen += 1;
      if (plant === 'second-match' && seen < 2) continue;
      return trim(from, end);
    }
    return undefined;
  };
  const element = (p: string, name: string): string | undefined => {
    const open = `<${p}:${name}>`;
    const close = `</${p}:${name}>`;
    let seen = 0;
    for (let i = 0; i + open.length <= xmp.length; i += 1) {
      if (!same(i, open, plant === 'unescaped-dot')) continue;
      const from = i + open.length;
      let end = from;
      while (end < xmp.length && xmp[end] !== '<') end += 1;
      if (!same(end, close, plant === 'unescaped-dot')) continue;
      seen += 1;
      if (plant === 'second-match' && seen < 2) continue;
      return trim(from, end);
    }
    return undefined;
  };
  const field = (p: string, name: string): string | undefined => {
    const forms = plant === 'element-first' ? [element, attribute] : [attribute, element];
    for (const form of forms) {
      const value = form(p, name);
      if (value !== undefined) return value;
    }
    return undefined;
  };

  let prefixes = [...new Set([...xmp.matchAll(PREFIXES)].map((m) => m[1]))];
  if (plant === 'dash-truncated') prefixes = [...new Set(prefixes.map((p) => p.split('-')[0]))];
  if (plant === 'last-prefix') prefixes.reverse();
  for (const p of prefixes) {
    const part = field(p, 'part');
    if (part === undefined) continue;
    if (!/^[1-4]$/.test(part)) {
      if (plant === 'bad-part-skips') continue;
      return null;
    }
    const c = plant === 'no-conformance' ? undefined : field(p, 'conformance');
    if (c === undefined || c === '') return { part: Number(part) as 1 | 2 | 3 | 4, conformance: null };
    const upper = c.toUpperCase();
    if (!/^[ABUFE]$/.test(upper)) return null;
    return { part: Number(part) as 1 | 2 | 3 | 4, conformance: upper as 'A' | 'B' | 'U' | 'F' | 'E' };
  }
  return null;
}
