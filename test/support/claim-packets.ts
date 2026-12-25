// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// XMP packets for the tests of the PDF/A claim: a file that holds one, and a seeded generator of many small,
// varied ones (prefixes of many shapes, both forms, rebinding, invalid values, Unicode white space, noise).

import { doc } from './build.ts';

export const PDFAID = 'http://www.aiim.org/pdfa/ns/id/';

/** A packet whose body is `inner` (text inside one description element). */
export const packet = (inner: string, attributes = ''): string =>
  `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""${attributes}>${inner}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

/** A one-page file whose catalog names a metadata stream of `text` (UTF-8, as it stands). */
export function claimFile(text: string, encoding: 'utf8' | 'utf16be' = 'utf8'): Uint8Array {
  // (UTF-16 keeps a lone surrogate as it is; UTF-8 turns it into U+FFFD.)
  const data = encoding === 'utf8' ? new Uint8Array(Buffer.from(text, 'utf8')) : new Uint8Array(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]));
  return doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML', stream: data }] });
}

/** A one-page file whose catalog names a metadata stream of exactly `data`. */
export function claimFileOf(data: Uint8Array): Uint8Array {
  return doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML', stream: data }] });
}

/** A small seeded random source (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rand = () => number;
const pick = <T>(r: Rand, items: readonly T[]): T => items[Math.floor(r() * items.length)];
const chance = (r: Rand, p: number): boolean => r() < p;
const between = (r: Rand, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

const SPACES = ['', '', '', ' ', ' ', '\n', '\t', '  ', ' ', ' ', '﻿', '　', ' \n ', '​', '\u0085', '\v', '\f', '\r', '\u1680', '\u2000', '\u2005', '\u200a', '\u2029', '\u202f', '\u205f', '\u180e'] as const;
const VALUES = ['1', '2', '3', '4', '1', '2', '3', '0', '5', '9', '12', '', 'x', '1 2', '+1', '&#50;', ' 2', '2 ', ' 2 ', 'a>b', 'A', 'B', 'U', 'F', 'E', 'a', 'b', 'u', 'AB', 'Q', 'ß', '1<', '\u{1F600}', '\ud800', '\u212a', '\u017f', '\u0131', '\uff42', '\uff11', '\u00b2', '\u0662', '\ufb00', '2\0', 'a\u{1D41A}'] as const;
const NS_OTHER = ['http://purl.org/dc/elements/1.1/', 'http://www.aiim.org/pdfa/ns/id', 'HTTP://WWW.AIIM.ORG/PDFA/NS/ID/', 'http://www.aiim.org/pdfa/ns/id/x'] as const;

/** Odd units: controls, lone surrogates, specials, look-alikes of the structural characters (fullwidth, and the units whose low eight bits are one of them). */
export const STRANGE: readonly string[] = [
  '\0', '\u0001', '\u001f', '\u007f', '\u0080', '\u009f', '\ud800', '\udbff', '\udc00', '\udfff', '\ufffd', '\ufffe', '\u200d',
  '\uff1a', '\uff1c', '\uff1e', '\uff1d', '\uff02',
  ...[':', '<', '>', '=', '"', "'"].flatMap((c) => [1, 2, 5, 0xff].map((k) => String.fromCharCode(c.charCodeAt(0) + 256 * k))),
];

/** A non-ASCII character: one whose low seven bits are `letter` (so that a reader that keeps seven bits mistakes it for the letter), a letter of Latin-1 or beyond, or a surrogate pair. */
function foreign(r: Rand, letter: string): string {
  const kind = Math.floor(r() * 5);
  if (kind === 4) return pick(r, STRANGE);
  if (kind === 0) return String.fromCharCode(letter.charCodeAt(0) + 128 * between(r, 1, 20));
  if (kind === 1) return pick(r, ['â', 'š', 'é', 'ß', 'ł', 'ÿ', 'ã', 'á', 'č']);
  if (kind === 2) return pick(r, ['日', '本', 'я', 'Ω', 'ا']);
  return pick(r, ['\u{1F600}', '\u{1D400}', '\u{20BB7}']);
}

/** `p` with a non-ASCII character in a name: in place of one of its characters, or inserted (often right before where a colon would follow). */
function foreignName(r: Rand, p: string): string {
  const at = chance(r, 0.5) ? p.length - 1 : Math.floor(r() * p.length);
  if (chance(r, 0.4)) return p.slice(0, at + 1) + foreign(r, p[at]);
  return p.slice(0, at) + foreign(r, p[at]) + p.slice(at + 1);
}

/** Prefixes of one packet: a mix of plain, colliding (one inside another), dotted and dashed names. */
function prefixes(r: Rand): string[] {
  const count = chance(r, 0.1) ? between(r, 0, 50) : between(r, 0, 4);
  const out: string[] = [];
  const letter = (): string => pick(r, ['a', 'b', 'c', 'x', 'id', 'pdfaid', '_']);
  const fresh = (): string => {
    const kind = Math.floor(r() * 7);
    if (kind === 0 && out.length) return `${pick(r, out)}${pick(r, ['', '.', '-'])}${letter()}`; // extends one
    if (kind === 1 && out.length) return `${letter()}${pick(r, ['', '.', '-'])}${pick(r, out)}`; // ends with one (shared suffix)
    if (kind === 2) return `${letter()}.${letter()}`;
    if (kind === 3) return `${letter()}-${letter()}`;
    if (kind === 4) return `${letter()}${letter()}`;
    return letter();
  };
  for (let i = 0; i < count; i += 1) out.push(fresh());
  return out;
}

const value = (r: Rand): string =>
  chance(r, 0.12) ? ' '.repeat(between(r, 1, 50)) : chance(r, 0.04) ? `${' '.repeat(between(r, 1, 50))}${pick(r, ['2', '<', '"'])}` : pick(r, VALUES);

/** One property written as an attribute or an element (sometimes broken). */
function property(r: Rand, p: string, name: string, v: string): string {
  const s = (): string => pick(r, SPACES);
  if (chance(r, 0.55)) {
    const q1 = pick(r, ['"', "'"]);
    const q2 = chance(r, 0.9) ? q1 : pick(r, ['"', "'"]);
    const open = `${p}:${name}${s()}=${s()}${q1}${s()}${v}${s()}`;
    return chance(r, 0.08) ? `${open} ` : `${open}${q2}`; // sometimes unterminated
  }
  const close = chance(r, 0.9) ? `</${p}:${name}>` : pick(r, [`</${p}:${name} >`, `</x:${name}>`, `<br/></${p}:${name}>`, '']);
  return `<${p}:${name}>${s()}${v}${s()}${close}`;
}

/** A generated packet's text: small (a few hundred bytes to a few KB), from the seeded source `r`. */
export function generate(r: Rand): string {
  const ps = prefixes(r);
  const parts: string[] = [];
  const s = (): string => pick(r, SPACES);
  for (const p of ps) {
    const q = pick(r, ['"', "'"]);
    const q2 = chance(r, 0.9) ? q : pick(r, ['"', "'"]);
    if (chance(r, 0.85)) parts.push(`xmlns:${p}${s()}=${s()}${q}${PDFAID}${q2}`);
    if (chance(r, 0.25)) parts.push(`xmlns:${p}="${pick(r, NS_OTHER)}"`); // rebinding or another namespace
    if (chance(r, 0.05)) parts.push(`xxmlns:${p}="${PDFAID}"`);
  }
  // Properties: for bound prefixes, for unbound ones, and for names that contain a prefix.
  const owners = [...ps, ...ps.map((p) => `${pick(r, ['x', 'pdf', 'a', 'b'])}${p}`), pick(r, ['id', 'q', 'a'])];
  // In a share of the packets, names with non-ASCII characters in them or right before the colon.
  if (chance(r, 0.25)) for (const p of ps) if (chance(r, 0.7)) owners.push(foreignName(r, p), foreignName(r, pick(r, ['a', 'b', 'ab', 'ba', 'id'])));
  if (chance(r, 0.05)) for (const p of ps) parts.push(`xmlns:${foreignName(r, p)}="${PDFAID}"`);
  const properties = between(r, 0, Math.min(owners.length, ps.length + 3)) + (owners.length > ps.length * 2 + 1 ? 2 : 0);
  for (let i = 0; i < properties; i += 1) {
    const p = pick(r, owners);
    const good = chance(r, 0.6);
    parts.push(property(r, p, 'part', good ? pick(r, ['1', '2', '3', '4']) : value(r)));
    if (chance(r, 0.6)) parts.push(property(r, p, 'conformance', chance(r, 0.6) ? pick(r, ['A', 'B', 'U', 'a', 'b']) : value(r)));
  }
  if (chance(r, 0.3)) parts.push(pick(r, ['xmlns="http://www.aiim.org/pdfa/ns/id/"', 'part="2"', ':part="3"', 'id:part', '<id:part>', '="', '<', '"', "'", '>', 'xmlns:']));
  // Shuffled, so that a later prefix's value stands before an earlier prefix's binding, or the other way round.
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [parts[i], parts[j]] = [parts[j], parts[i]];
  }
  // (The claim reader does not parse the markup, so attributes and elements are simply joined.)
  const glue = pick(r, [' ', ' ', '\n', '', '><']);
  const text = packet(parts.map((x) => (x.startsWith('<') ? x : ` ${x}`)).join(glue));
  return noise(r, chance(r, 0.15) ? `${text}${' '.repeat(between(r, 1, 50))}` : text);
}

/** In about a fifth of the packets: one to three units of the odd pool or of white space put in or in place of others, half of them next to a structural character. */
function noise(r: Rand, text: string): string {
  if (!chance(r, 0.2)) return text;
  let out = text;
  if (chance(r, 0.4)) {
    // A look-alike in place of the colon of a property name, or of the equals sign or the greater-than sign that follows it.
    const marks = [...out.matchAll(/:(?=part|conformance)|(?<=part|conformance)\s*[=>]/g)];
    if (marks.length) {
      const m = pick(r, marks);
      const at = m.index + m[0].length - 1;
      const alike = { ':': ['\uff1a', '\u013a', '\u023a'], '=': ['\uff1d', '\u013d'], '>': ['\uff1e', '\u013e'] }[out[at] as ':' | '=' | '>'];
      out = out.slice(0, at) + pick(r, alike) + out.slice(at + 1);
    }
  }
  for (let i = between(r, 1, 3); i > 0; i -= 1) {
    const unit = chance(r, 0.25) ? pick(r, ['\uff1a', '\uff1c', '\uff1e', '\uff1d', '\uff02']) : chance(r, 0.6) ? pick(r, STRANGE) : pick(r, SPACES.filter((x) => x.length === 1));
    let at = Math.floor(r() * out.length);
    if (chance(r, 0.5)) {
      const marks = [...out.matchAll(/[:<>="']/g)];
      if (marks.length) at = pick(r, marks).index + (chance(r, 0.5) ? 0 : 1);
    }
    out = chance(r, 0.5) ? out.slice(0, at) + unit + out.slice(at) : out.slice(0, at) + unit + out.slice(at + 1);
  }
  return out;
}
