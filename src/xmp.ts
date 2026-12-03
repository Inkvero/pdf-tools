// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The e-invoice an XMP packet declares: the properties of the Factur-X and ZUGFeRD PDF/A extension schemas.
//
// The packet is read with a small tokenizer, not a full XML parser: start tags and their attributes, end
// tags, and the text between them. Whatever it cannot read for sure gives no declaration: a CDATA section,
// a DOCTYPE (entities could define values), a comment that does not end, a property value that holds markup,
// a tag that does not end. Comments are skipped, as an XML parser skips them, so a property written inside one
// is not read.

import type { EInvoiceClaim } from './types.ts';

/** The namespaces of the invoice properties, in lower case: Factur-X 1.0 and ZUGFeRD 2.1 and later share one. */
const SCHEMAS: [string, EInvoiceClaim['schema']][] = [
  ['urn:factur-x:pdfa:crossindustrydocument:invoice:1p0#', 'factur-x'],
  ['urn:zugferd:pdfa:crossindustrydocument:invoice:2p0#', 'zugferd-2.0'],
  ['urn:ferd:pdfa:crossindustrydocument:invoice:1p0#', 'zugferd-1.0'],
];
const PROPERTIES = ['DocumentType', 'DocumentFileName', 'Version', 'ConformanceLevel'] as const;
type Property = (typeof PROPERTIES)[number];

/** Tags read between two calls of `tick`. */
const STEP = 4096;

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r';

interface Tag {
  name: string;
  attributes: [string, string][];
  selfClosing: boolean;
  /** Where the text after the tag starts. */
  end: number;
}

/** The start tag at `at` (just after `<`), or null when it does not read as one. */
function startTag(x: string, at: number): Tag | null {
  let i = at;
  while (i < x.length && !isSpace(x[i]) && x[i] !== '>' && x[i] !== '/') i += 1;
  const name = x.slice(at, i);
  if (name === '') return null;
  const attributes: [string, string][] = [];
  for (;;) {
    while (isSpace(x[i])) i += 1;
    if (x[i] === '>') return { name, attributes, selfClosing: false, end: i + 1 };
    if (x[i] === '/' && x[i + 1] === '>') return { name, attributes, selfClosing: true, end: i + 2 };
    const from = i;
    while (i < x.length && !isSpace(x[i]) && x[i] !== '=' && x[i] !== '>' && x[i] !== '/') i += 1;
    const key = x.slice(from, i);
    while (isSpace(x[i])) i += 1;
    if (key === '' || x[i] !== '=') return null;
    i += 1;
    while (isSpace(x[i])) i += 1;
    const quote = x[i];
    if (quote !== '"' && quote !== "'") return null;
    const close = x.indexOf(quote, i + 1);
    if (close < 0) return null;
    attributes.push([key, x.slice(i + 1, close)]);
    i = close + 1;
  }
}

/**
 * The e-invoice declaration of an XMP packet, or null. Any prefix bound to one of the namespaces counts, with
 * the properties as elements or as attributes; values are trimmed and their entities are not decoded. The
 * namespace is compared without regard to case (early Factur-X samples spell it in lower case).
 *
 * No declaration (null) when it is not certain what the packet declares: properties in more than one of the
 * namespaces, one property with two different values, an invoice namespace bound as the default namespace or
 * a prefix bound both to an invoice namespace and to another, or anything the tokenizer cannot read for sure.
 */
export function eInvoiceClaim(xmp: string | null, tick: () => void = () => {}): EInvoiceClaim | null {
  if (xmp === null) return null;
  const tags: Tag[] = [];
  const texts: string[] = [];
  let i = 0;
  while (i < xmp.length) {
    const lt = xmp.indexOf('<', i);
    if (lt < 0) break;
    if (xmp.startsWith('<!--', lt)) {
      const end = xmp.indexOf('-->', lt + 4);
      if (end < 0) return null;
      // Kept as a mark, so that a property value split by a comment is not read as its first part.
      tags.push({ name: '!', attributes: [], selfClosing: true, end: end + 3 });
      texts.push('');
      i = end + 3;
      continue;
    }
    if (xmp.startsWith('<?', lt)) {
      const end = xmp.indexOf('?>', lt + 2);
      if (end < 0) return null;
      tags.push({ name: '?', attributes: [], selfClosing: true, end: end + 2 });
      texts.push('');
      i = end + 2;
      continue;
    }
    // A CDATA section, a DOCTYPE or another declaration: not read.
    if (xmp[lt + 1] === '!') return null;
    if (xmp[lt + 1] === '/') {
      const end = xmp.indexOf('>', lt);
      if (end < 0) return null;
      tags.push({ name: `/${xmp.slice(lt + 2, end).trim()}`, attributes: [], selfClosing: false, end: end + 1 });
      texts.push('');
      i = end + 1;
    } else {
      const tag = startTag(xmp, lt + 1);
      if (!tag) return null;
      tags.push(tag);
      const next = xmp.indexOf('<', tag.end);
      texts.push(xmp.slice(tag.end, next < 0 ? xmp.length : next));
      i = tag.end;
    }
    if (tags.length % STEP === 0) tick();
  }

  // Namespace bindings, over the whole packet (scopes are not followed: a prefix bound to an invoice namespace
  // anywhere and to another namespace anywhere else gives no declaration).
  const bound = new Map<string, Set<string>>();
  for (const t of tags) {
    for (const [k, v] of t.attributes) {
      if (k === 'xmlns') {
        if (SCHEMAS.some(([uri]) => uri === v.toLowerCase())) return null;
      } else if (k.startsWith('xmlns:')) {
        const p = k.slice(6);
        let set = bound.get(p);
        if (!set) bound.set(p, (set = new Set()));
        set.add(v.toLowerCase());
      }
    }
  }
  const schemaOf = new Map<string, EInvoiceClaim['schema']>();
  for (const [p, uris] of bound) {
    const found = SCHEMAS.filter(([uri]) => uris.has(uri));
    if (found.length === 0) continue;
    if (uris.size > 1) return null;
    schemaOf.set(p, found[0][1]);
  }
  if (schemaOf.size === 0) return null;

  const values = new Map<EInvoiceClaim['schema'], Map<Property, Set<string>>>();
  const add = (schema: EInvoiceClaim['schema'], prop: Property, value: string): void => {
    let props = values.get(schema);
    if (!props) values.set(schema, (props = new Map()));
    let set = props.get(prop);
    if (!set) props.set(prop, (set = new Set()));
    set.add(value.trim());
  };
  const split = (qname: string): { schema: EInvoiceClaim['schema']; prop: Property } | undefined => {
    const colon = qname.indexOf(':');
    if (colon < 0) return undefined;
    const schema = schemaOf.get(qname.slice(0, colon));
    const prop = qname.slice(colon + 1) as Property;
    return schema && PROPERTIES.includes(prop) ? { schema, prop } : undefined;
  };
  for (let t = 0; t < tags.length; t += 1) {
    const tag = tags[t];
    for (const [k, v] of tag.attributes) {
      const s = split(k);
      if (s) add(s.schema, s.prop, v);
    }
    const s = split(tag.name);
    if (!s) continue;
    // As an element, the value is the text up to the matching end tag, with no markup in between.
    if (tag.selfClosing || tags[t + 1]?.name !== `/${tag.name}`) return null;
    add(s.schema, s.prop, texts[t]);
  }
  if (values.size !== 1) return null;
  const [[schema, props]] = values;
  const one = (prop: Property): string | null | undefined => {
    const set = props.get(prop);
    if (!set) return null;
    return set.size === 1 ? [...set][0] : undefined;
  };
  const claim: EInvoiceClaim = { schema, documentType: null, documentFileName: null, version: null, conformanceLevel: null };
  const fields: [Property, 'documentType' | 'documentFileName' | 'version' | 'conformanceLevel'][] = [
    ['DocumentType', 'documentType'],
    ['DocumentFileName', 'documentFileName'],
    ['Version', 'version'],
    ['ConformanceLevel', 'conformanceLevel'],
  ];
  for (const [prop, field] of fields) {
    const v = one(prop);
    if (v === undefined) return null;
    claim[field] = v;
  }
  return claim;
}
