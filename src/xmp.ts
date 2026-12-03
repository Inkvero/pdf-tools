// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The e-invoice an XMP packet declares: the properties of the Factur-X and ZUGFeRD PDF/A extension schemas,
// as an RDF reading gives them to the document.
//
// The packet must be well-formed XML (the check of xml.ts, which reads no DTD). It is then read with a small
// tokenizer: start tags and their attributes, end tags, and the text between them; a CDATA section in it
// gives no declaration. Namespaces are resolved in scope (bindings on the element and its ancestors), and only
// the properties of an rdf:Description about the document (rdf:about absent or empty, no rdf:ID or
// rdf:nodeID) directly under rdf:RDF count, as its attributes or as its child elements with a plain value.

import type { EInvoiceClaim } from './types.ts';
import { checkXml } from './xml.ts';

/** The namespaces of the invoice properties, compared exactly: Factur-X 1.0 and ZUGFeRD 2.1 and later share one. */
const SCHEMAS = new Map<string, EInvoiceClaim['schema']>([
  ['urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#', 'factur-x'],
  ['urn:zugferd:pdfa:CrossIndustryDocument:invoice:2p0#', 'zugferd-2.0'],
  ['urn:ferd:pdfa:CrossIndustryDocument:invoice:1p0#', 'zugferd-1.0'],
]);
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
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
 * A value as an XML parser reports it: references to the five predefined entities and to characters
 * decoded; in an attribute, white space normalised (XML 1.0, 3.3.3). Null for a reference that is neither.
 */
export function xmlValue(raw: string, attribute: boolean): string | null {
  let out = '';
  for (let k = 0; k < raw.length; k += 1) {
    const c = raw[k];
    if (c === '&') {
      const semi = raw.indexOf(';', k + 1);
      const ch = semi < 0 ? null : referencedChar(raw.slice(k + 1, semi));
      if (ch === null) return null;
      out += ch;
      k = semi;
    } else if (c === '\r') {
      // An end of line is one line feed, CR LF included.
      if (raw[k + 1] === '\n') k += 1;
      out += attribute ? ' ' : '\n';
    } else if (attribute && (c === '\n' || c === '\t')) {
      out += ' ';
    } else {
      out += c;
    }
  }
  return out;
}

const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };
function referencedChar(ref: string): string | null {
  if (!ref.startsWith('#')) return PREDEFINED[ref] ?? null;
  const hex = ref.startsWith('#x');
  const digits = ref.slice(hex ? 2 : 1);
  if (!(hex ? /^[0-9A-Fa-f]{1,8}$/ : /^[0-9]{1,8}$/).test(digits)) return null;
  const n = Number.parseInt(digits, hex ? 16 : 10);
  return n <= 0x10ffff ? String.fromCodePoint(n) : null;
}

/**
 * The e-invoice declaration of an XMP packet, or null.
 *
 * No declaration (null) when it is not certain what the packet declares: properties in more than one of the
 * namespaces, one property with two different values, a packet that is not well-formed or holds a CDATA
 * section or an unbound prefix, a property element that is not a plain value (child elements, a comment,
 * attributes other than xml:lang, a reference to anything but a predefined entity or a character), or more
 * than one rdf:RDF. Values are exactly the text, references decoded and white space kept.
 */
export function* eInvoiceClaim(xmp: string | null, checkpoint: () => void): Generator<void, EInvoiceClaim | null, void> {
  if (xmp === null) return null;
  const xml = yield* checkXml(new Uint8Array(Buffer.from(xmp, 'utf8')), checkpoint);
  if (!xml.wellFormed) return null;
  const tags: Tag[] = [];
  const texts: string[] = [];
  let i = 0;
  while (i < xmp.length) {
    const lt = xmp.indexOf('<', i);
    if (lt < 0) break;
    if (xmp.startsWith('<!--', lt) || xmp.startsWith('<?', lt)) {
      const end = xmp.startsWith('<!--', lt) ? xmp.indexOf('-->', lt + 4) + 3 : xmp.indexOf('?>', lt + 2) + 2;
      // Kept as a mark, so that a property value split by a comment is not read as its first part.
      tags.push({ name: '!', attributes: [], selfClosing: true, end });
      texts.push('');
      i = end;
      continue;
    }
    // A CDATA section (a DOCTYPE is not well-formed here): not read.
    if (xmp[lt + 1] === '!') return null;
    if (xmp[lt + 1] === '/') {
      const end = xmp.indexOf('>', lt);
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
    if (tags.length % STEP === 0) {
      yield;
      checkpoint();
    }
  }

  // The elements, with namespaces resolved in scope.
  interface Open {
    uri: string | null;
    local: string;
    scope: Map<string, string>;
    /** An rdf:Description about the document, directly under rdf:RDF. */
    about: boolean;
  }
  const stack: Open[] = [];
  const values = new Map<EInvoiceClaim['schema'], Map<Property, Set<string>>>();
  const add = (schema: EInvoiceClaim['schema'], prop: string, value: string | null): boolean => {
    if (!(PROPERTIES as readonly string[]).includes(prop)) return true;
    if (value === null) return false;
    let props = values.get(schema);
    if (!props) values.set(schema, (props = new Map()));
    let set = props.get(prop as Property);
    if (!set) props.set(prop as Property, (set = new Set()));
    set.add(value);
    return true;
  };
  let rdfRoots = 0;
  for (let t = 0; t < tags.length; t += 1) {
    const tag = tags[t];
    if (tag.name === '!') continue;
    if (tag.name.startsWith('/')) {
      stack.pop();
      continue;
    }
    const parent = stack.at(-1);
    const scope = new Map(parent?.scope ?? [['xml', XML_NAMESPACE]]);
    for (const [k, v] of tag.attributes) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) {
        const uri = xmlValue(v, true);
        if (uri === null) return null;
        scope.set(k === 'xmlns' ? '' : k.slice(6), uri);
      }
    }
    const resolve = (qname: string, attribute: boolean): { uri: string | null; local: string } | null => {
      const colon = qname.indexOf(':');
      if (colon < 0) return { uri: attribute ? null : scope.get('') || null, local: qname };
      const uri = scope.get(qname.slice(0, colon));
      return uri ? { uri, local: qname.slice(colon + 1) } : null;
    };
    const el = resolve(tag.name, false);
    if (!el) return null;
    const attrs: { uri: string | null; local: string; value: string }[] = [];
    for (const [k, v] of tag.attributes) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) continue;
      const a = resolve(k, true);
      if (!a) return null;
      attrs.push({ ...a, value: v });
    }
    const isRdf = (x: { uri: string | null; local: string }, local: string): boolean => x.uri === RDF && x.local === local;
    if (isRdf(el, 'RDF')) rdfRoots += 1;
    const about =
      parent !== undefined &&
      isRdf(parent, 'RDF') &&
      isRdf(el, 'Description') &&
      attrs.every((a) => !(a.uri === RDF && (a.local === 'ID' || a.local === 'nodeID' || (a.local === 'about' && a.value !== ''))));
    if (about) {
      for (const a of attrs) {
        const schema = a.uri === null ? undefined : SCHEMAS.get(a.uri);
        if (schema && !add(schema, a.local, xmlValue(a.value, true))) return null;
      }
    }
    if (parent?.about) {
      const schema = el.uri === null ? undefined : SCHEMAS.get(el.uri);
      if (schema && (PROPERTIES as readonly string[]).includes(el.local)) {
        // A plain value: the text up to the matching end tag, nothing in between, no attribute but xml:lang.
        const plain = !tag.selfClosing && tags[t + 1]?.name === `/${tag.name}` && attrs.every((a) => a.uri === XML_NAMESPACE && a.local === 'lang');
        if (!plain || !add(schema, el.local, xmlValue(texts[t], false))) return null;
      }
    }
    if (!tag.selfClosing) stack.push({ ...el, scope, about });
  }
  if (rdfRoots > 1 || values.size !== 1) return null;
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
