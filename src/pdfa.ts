// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import type { Inspection } from './types.ts';
import { identification, type PacketInput } from './xmp.ts';

// The PDF/A part and conformance, and the PDF/UA part, an XMP packet declares: the properties of the
// identification schemas as an RDF reading of the packet gives them (xmp.ts, which also reads the e-invoice
// declaration). A claim is read only when all hold, and otherwise there is none:
//  1. the packet is of the usual XMP form (xmp.ts): UTF-8 text (a byte order mark allowed) or UTF-16 after a byte
//     order mark, well-formed XML, x:xmpmeta holding 1 to 8 rdf:RDF (or one rdf:RDF as the root), top-level
//     rdf:Description elements with plain values, structs and arrays, no comment, processing instruction or CDATA
//     section inside rdf:RDF;
//  2. `part` (and `conformance`) are in the identification namespace by the binding in scope, as an attribute of a
//     top-level rdf:Description (any rdf:about) or as its child element with a plain value; a property of the
//     namespace anywhere else gives no claim;
//  3. each property has one value in the whole packet: two different values, or one value in two languages, give
//     no claim; so does a value written as an empty element tag, with a raw tab or end of line in an attribute or a
//     raw carriage return in an element;
//  4. the part is one digit from 1 to 4 (PDF/UA: 1 to 9), the conformance empty or one of A, B, U, F, E in either
//     case, with JavaScript white space around a value dropped;
//  5. every value is at most 4,096 units as written; the reading is charged and checks the time limit as it goes.
// So a declaration in a comment, a processing instruction, CDATA or text, or under a prefix bound to another
// namespace, is no claim.

const NAMESPACE = 'http://www.aiim.org/pdfa/ns/id/';
/** The namespace of the PDF/UA identification schema (ISO 14289). */
const UA_NAMESPACE = 'http://www.aiim.org/pdfua/ns/id/';

/**
 * The PDF/A part and conformance an XMP packet (its bytes, or the shared handle) declares, or null. `checkpoint` (the time limit and the
 * abort) is called before every yield.
 */
export function* pdfaClaim(packet: PacketInput, checkpoint: () => void): Generator<void, Inspection['pdfa'], void> {
  const props = yield* identification(packet, NAMESPACE, ['part', 'conformance'], checkpoint);
  if (props === null) return null;
  const part = props.get('part')?.trim();
  if (part === undefined || !/^[1-4]$/.test(part)) return null;
  if (!props.has('conformance')) return { part: Number(part) as 1 | 2 | 3 | 4, conformance: null };
  const c = props.get('conformance')?.trim();
  if (c === undefined) return null;
  if (c === '') return { part: Number(part) as 1 | 2 | 3 | 4, conformance: null };
  // Three or more UTF-16 units are two or more code points, which upper-case to two or more: never one letter.
  if (c.length > 2) return null;
  const upper = c.toUpperCase();
  if (!/^[ABUFE]$/.test(upper)) return null;
  return { part: Number(part) as 1 | 2 | 3 | 4, conformance: upper as 'A' | 'B' | 'U' | 'F' | 'E' };
}

/**
 * The PDF/UA part an XMP packet (its bytes) declares (`pdfuaid:part`), by the rules of `pdfaClaim`: one digit from
 * 1 to 9, or null. `checkpoint` is called before every yield.
 */
export function* pdfuaClaim(packet: PacketInput, checkpoint: () => void): Generator<void, number | null, void> {
  const props = yield* identification(packet, UA_NAMESPACE, ['part'], checkpoint);
  const part = props?.get('part')?.trim();
  return part !== undefined && /^[1-9]$/.test(part) ? Number(part) : null;
}
