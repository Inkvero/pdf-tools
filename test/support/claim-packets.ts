// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// XMP packets for the tests of the PDF/A claim: a file that holds one, and a seeded generator of many small,
// odd ones (prefixes that collide or share a suffix, both forms, rebinding, bad values, Unicode white space,
// short runs of white space, noise).

import { doc } from './build.ts';

export const PDFAID = 'http://www.aiim.org/pdfa/ns/id/';

/** A packet whose body is `inner` (text inside one description element). */
export const packet = (inner: string, attributes = ''): string =>
  `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about=""${attributes}>${inner}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

/** A one-page file whose catalog names a metadata stream of `text` (UTF-8, as it stands). */
export function claimFile(text: string): Uint8Array {
  return doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML', stream: new Uint8Array(Buffer.from(text, 'utf8')) }] });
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

const SPACES = ['', '', '', ' ', ' ', '\n', '\t', '  ', ' ', ' ', '﻿', '　', ' \n ', '​', '\u0085'] as const;
const VALUES = ['1', '2', '3', '4', '1', '2', '3', '0', '5', '9', '12', '', 'x', '1 2', '+1', '&#50;', ' 2', '2 ', ' 2 ', 'a>b', 'A', 'B', 'U', 'F', 'E', 'a', 'b', 'u', 'AB', 'Q', 'ß', '1<'] as const;
const NS_OTHER = ['http://purl.org/dc/elements/1.1/', 'http://www.aiim.org/pdfa/ns/id', 'HTTP://WWW.AIIM.ORG/PDFA/NS/ID/', 'http://www.aiim.org/pdfa/ns/id/x'] as const;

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
  const properties = between(r, 0, Math.min(owners.length, ps.length + 3));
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
  return chance(r, 0.15) ? `${text}${' '.repeat(between(r, 1, 50))}` : text;
}
