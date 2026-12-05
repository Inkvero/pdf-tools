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
import { checkXml, decodeText, xmlValue } from './xml.ts';

/** The namespaces of the invoice properties, compared exactly: Factur-X 1.0 and ZUGFeRD 2.1 and later share one. */
const SCHEMAS = new Map<string, EInvoiceClaim['schema']>([
  ['urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#', 'factur-x'],
  ['urn:zugferd:pdfa:CrossIndustryDocument:invoice:2p0#', 'zugferd-2.0'],
  ['urn:ferd:pdfa:CrossIndustryDocument:invoice:1p0#', 'zugferd-1.0'],
]);
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
/** A language tag of the plain form: letters, then subtags of letters and digits, each of 1 to 8. */
const LANGUAGE = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
/** A character outside printable ASCII, or one RFC 3986 allows nowhere in an address. One class: no backtracking. */
const NOT_ADDRESS = /[^\x21-\x7e]|[<>"{}|\\^`]/;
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

/** Where comments and processing instructions were (one for a run of them). */
const MARK: Tag = { name: '!', attributes: [], selfClosing: true, end: 0 };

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
 * The e-invoice declaration of an XMP packet, or null.
 *
 * No declaration (null) when it is not certain what the packet declares: properties in more than one of the
 * namespaces, one property with two different values, a packet that is not well-formed or holds a CDATA
 * section or an unbound prefix, a property element that is not a plain value (child elements, a comment,
 * attributes other than xml:lang, a reference to anything but a predefined entity or a character), or more
 * than one rdf:RDF. Values are exactly the text, references decoded and white space kept.
 */
export function* eInvoiceClaim(packet: Uint8Array | null, checkpoint: () => void): Generator<void, EInvoiceClaim | null, void> {
  if (packet === null) return null;
  // The packet's own bytes, in the subset of XML the check of xml.ts reads: UTF-8, names in ASCII, namespaces
  // checked on every element, within its limits.
  const xmp = decodeText(packet);
  if (xmp === null) return null;
  // No invoice namespace written out in the packet: no declaration, and nothing to parse. (One written with a
  // character reference gives none either: a conservative null.)
  if (![...SCHEMAS.keys()].some((uri) => xmp.includes(uri))) return null;
  const xml = yield* checkXml(packet, checkpoint);
  if (!xml.wellFormed) return null;
  // The tags, one at a time with the text after each, read one ahead: nothing is kept per tag.
  let i = 0;
  let steps = 0;
  /** The next tag and the text after it; MARK for a run of comments and processing instructions; null at the end, or for something not read. */
  const nextTag = function* (): Generator<void, { tag: Tag; text: string } | null | undefined, void> {
    let marked = false;
    while (i < xmp.length) {
      steps += 1;
      if (steps % STEP === 0) {
        yield;
        checkpoint();
      }
      const lt = xmp.indexOf('<', i);
      if (lt < 0) break;
      if (xmp.startsWith('<!--', lt) || xmp.startsWith('<?', lt)) {
        // One mark for a run of comments and processing instructions, so that a property value split by one is
        // not read as its first part.
        i = xmp.startsWith('<!--', lt) ? xmp.indexOf('-->', lt + 4) + 3 : xmp.indexOf('?>', lt + 2) + 2;
        marked = true;
        continue;
      }
      if (marked) {
        i = lt;
        return { tag: MARK, text: '' };
      }
      // A CDATA section (a DOCTYPE is not well-formed here): not read.
      if (xmp[lt + 1] === '!') return undefined;
      if (xmp[lt + 1] === '/') {
        const end = xmp.indexOf('>', lt);
        i = end + 1;
        const next = xmp.indexOf('<', i);
        return { tag: { name: `/${xmp.slice(lt + 2, end).trim()}`, attributes: [], selfClosing: false, end: end + 1 }, text: xmp.slice(i, next < 0 ? xmp.length : next) };
      }
      const tag = startTag(xmp, lt + 1);
      if (!tag) return undefined;
      const next = xmp.indexOf('<', tag.end);
      i = tag.end;
      return { tag, text: xmp.slice(tag.end, next < 0 ? xmp.length : next) };
    }
    return marked ? { tag: MARK, text: '' } : null;
  };

  // The elements, with namespaces resolved in scope: one map of prefix to the stack of its bindings, a binding
  // pushed when its element opens and popped when it closes, so the work is linear in the size of the packet.
  interface Open {
    uri: string | null;
    local: string;
    /** The prefixes this element binds, to unbind when it closes. */
    bound: string[];
    /** An rdf:Description about the document, directly under rdf:RDF. */
    about: boolean;
    /**
     * Where the element stands in RDF/XML: rdf:RDF, a node element, a property element whose content is a node
     * (or text), a property element of parseType Resource (its content is property elements), content that is no
     * RDF (a literal, or outside rdf:RDF).
     */
    role: 'rdf' | 'node' | 'property' | 'resource' | 'other';
    /** The xml:lang in scope. */
    lang: string;
    /** For a property element: how many node elements it holds, and whether it has rdf:resource (then it holds none). */
    nodes: number;
    resource: boolean;
    /** For a property element: it has property attributes (then it holds nothing). */
    attributes: boolean;
    /** For a property element: text other than white space in it, and elements in it. */
    text: boolean;
    children: number;
  }
  const scope = new Map<string, string[]>([['xml', [XML_NAMESPACE]]]);
  const lookup = (prefix: string): string | undefined => scope.get(prefix)?.at(-1);
  const unbind = (bound: string[]): void => {
    for (const p of bound) scope.get(p)!.pop();
  };
  const stack: Open[] = [];
  const values = new Map<EInvoiceClaim['schema'], Map<Property, Map<string, string>>>();
  const add = (schema: EInvoiceClaim['schema'], prop: string, value: string | null, lang: string): boolean => {
    if (!(PROPERTIES as readonly string[]).includes(prop)) return true;
    if (value === null) return false;
    let props = values.get(schema);
    if (!props) values.set(schema, (props = new Map()));
    let set = props.get(prop as Property);
    if (!set) props.set(prop as Property, (set = new Map()));
    // One value in two languages is two statements for an RDF reader: not one value.
    if (set.has(value) && set.get(value) !== lang) return false;
    set.set(value, lang);
    return true;
  };
  let rdfRoots = 0;
  const blank = (t: string): boolean => /^[ \t\r\n]*$/.test(t);
  /** Text in the element open at the top of the stack: white space only in RDF structure; noted in a property. */
  const content = (t: string): boolean => {
    const owner = stack.at(-1);
    if (!owner || blank(t)) return true;
    if (owner.role === 'rdf' || owner.role === 'node' || owner.role === 'resource') return false;
    if (owner.role === 'property') owner.text = true;
    return true;
  };
  /** How many rdf:RDF elements are open: no comment or processing instruction may stand inside one. */
  let inRdf = 0;
  let current = yield* nextTag();
  for (;;) {
    if (current === undefined) return null;
    if (current === null) break;
    const following = yield* nextTag();
    if (following === undefined) return null;
    const { tag, text } = current;
    current = following;
    if (tag === MARK) {
      // A comment or processing instruction inside rdf:RDF: not every RDF/XML parser reads around it.
      if (inRdf > 0) return null;
      continue;
    }
    if (tag.name.startsWith('/')) {
      const closed = stack.pop();
      if (closed) {
        unbind(closed.bound);
        if (closed.role === 'rdf') inRdf -= 1;
        // A property element holds one of: text, one node element, nothing with rdf:resource, property elements
        // with parseType Resource; never two of them.
        if (closed.role === 'property' && (((closed.resource || closed.attributes) && (closed.children > 0 || closed.text)) || (closed.children > 0 && closed.text))) return null;
      }
      if (!content(text)) return null;
      continue;
    }
    const parent = stack.at(-1);
    const bound: string[] = [];
    for (const [k, v] of tag.attributes) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) {
        const uri = xmlValue(v, true);
        if (uri === null) return null;
        const prefix = k === 'xmlns' ? '' : k.slice(6);
        let list = scope.get(prefix);
        if (!list) scope.set(prefix, (list = []));
        list.push(uri);
        bound.push(prefix);
      }
    }
    const resolve = (qname: string, attribute: boolean): { uri: string | null; local: string } | null => {
      const colon = qname.indexOf(':');
      if (colon < 0) return { uri: attribute ? null : lookup('') || null, local: qname };
      // A name that starts with a colon is no qualified name: the packet is not namespace-well-formed.
      if (colon === 0) return null;
      const uri = lookup(qname.slice(0, colon));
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
    // xml:base anywhere moves relative references, rdf:about="" among them, to another resource.
    if (attrs.some((a) => a.uri === XML_NAMESPACE && a.local === 'base')) return null;
    const lang = attrs.find((a) => a.uri === XML_NAMESPACE && a.local === 'lang')?.value ?? parent?.lang ?? '';
    const parseType = attrs.find((a) => a.uri === RDF && a.local === 'parseType')?.value;
    let propertyAttributes = false;
    // A property of parseType Literal (or any other than Resource): not a shape read here.
    if (parseType !== undefined && parseType !== 'Resource' && (parent?.role === 'node' || parent?.role === 'resource')) return null;
    const role: Open['role'] = isRdf(el, 'RDF')
      ? 'rdf'
      : parent === undefined || parent.role === 'other'
        ? 'other'
        : parent.role === 'rdf' || parent.role === 'property'
          ? 'node'
          : parseType === 'Resource'
            ? 'resource'
            : parseType === undefined
              ? 'property'
              : 'other';
    // Only the shape of RDF/XML producers write is read, so that no packet an RDF/XML parser rejects gives a claim:
    // node elements (rdf:Description, a container, a typed node) with rdf:about; property elements (rdf:li only in
    // a container) with rdf:resource, rdf:datatype or rdf:parseType Resource; one node at most in a
    // property. Anything else in the RDF namespace (rdf:ID, rdf:nodeID, rdf:bagID, rdf:aboutEach, an rdf:li
    // attribute, rdf:parseType Literal, a node element where a property belongs) and unqualified attributes
    // (an unqualified about too: not every RDF/XML parser takes it) make it null.
    // Inside rdf:RDF: language tags of the plain form, addresses in printable ASCII without the characters RFC 3986
    // allows nowhere, no element without a namespace, no unqualified attribute (on rdf:RDF either).
    if (role !== 'other') {
      for (const a of attrs) {
        if (a.uri === XML_NAMESPACE && a.local === 'lang' && (a.value.length > 64 || !LANGUAGE.test(a.value))) return null;
        if (a.uri === RDF && (a.local === 'about' || a.local === 'resource' || a.local === 'datatype')) {
          const v = xmlValue(a.value, true);
          if (v === null || NOT_ADDRESS.test(v)) return null;
        }
        if (role === 'rdf' && a.uri === null) return null;
      }
      if (role !== 'rdf' && el.uri === null) return null;
    }
    if (role !== 'rdf' && role !== 'other') {
      const container = parent !== undefined && parent.uri === RDF && (parent.local === 'Bag' || parent.local === 'Seq' || parent.local === 'Alt');
      if (el.uri === RDF) {
        const allowed = role === 'node' ? el.local === 'Description' || el.local === 'Bag' || el.local === 'Seq' || el.local === 'Alt' : el.local === 'li' && container;
        if (!allowed) return null;
      } else if (role !== 'node' && container) return null;
      for (const a of attrs) {
        if (a.uri === RDF) {
          const ok = role === 'node' ? a.local === 'about' : a.local === 'resource' || a.local === 'datatype' || (a.local === 'parseType' && a.value === 'Resource');
          if (!ok) return null;
        } else if (a.uri === null) return null;
      }
      if (role === 'node' && parent?.role === 'property' && ++parent.nodes > 1) return null;
      if (role === 'node' && parent?.role === 'property' && parent.resource) return null;
      if (parseType === 'Resource' && attrs.some((a) => a.uri === RDF && (a.local === 'resource' || a.local === 'datatype'))) return null;
      // Property attributes (attributes of other namespaces than RDF and XML) only on an empty property element
      // without parseType or datatype.
      if ((role === 'property' || role === 'resource') && attrs.some((a) => a.uri !== RDF && a.uri !== XML_NAMESPACE && a.uri !== null)) {
        if (parseType !== undefined || attrs.some((a) => a.uri === RDF && a.local === 'datatype')) return null;
        propertyAttributes = true;
      }
    }
    if (role === 'node') {
      // Any subject other than the document an absolute URI, so that it is never the document whatever the base.
      for (const a of attrs) {
        if (a.local === 'about' && (a.uri === RDF || a.uri === null) && a.value !== '' && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(a.value)) return null;
      }
    }
    // A node about the document: an rdf:Description or a typed node, wherever it stands, with rdf:about="" (RDF/XML
    // still reads the unqualified about and ID of older writers as rdf:about and rdf:ID). Without an about it is
    // a blank node, not the document.
    const about =
      role === 'node' &&
      attrs.every((a) => !((a.uri === RDF || (a.uri === null && (a.local === 'about' || a.local === 'ID'))) && (a.local === 'ID' || a.local === 'nodeID' || (a.local === 'about' && a.value !== '')))) &&
      attrs.some((a) => (a.uri === RDF || a.uri === null) && a.local === 'about');
    if (about) {
      for (const a of attrs) {
        const schema = a.uri === null ? undefined : SCHEMAS.get(a.uri);
        if (schema && !add(schema, a.local, xmlValue(a.value, true), lang)) return null;
      }
    }
    if (parent?.about) {
      const schema = el.uri === null ? undefined : SCHEMAS.get(el.uri);
      if (schema && (PROPERTIES as readonly string[]).includes(el.local)) {
        // A plain value: the text up to the matching end tag, nothing in between, no attribute but xml:lang.
        const plain = !tag.selfClosing && following?.tag.name === `/${tag.name}` && attrs.every((a) => a.uri === XML_NAMESPACE && a.local === 'lang');
        if (!plain || !add(schema, el.local, xmlValue(text, false), lang)) return null;
      }
    }
    if (parent?.role === 'property') parent.children += 1;
    if (tag.selfClosing) {
      unbind(bound);
      if (!content(text)) return null;
    } else {
      stack.push({ ...el, bound, about, role, lang, nodes: 0, resource: attrs.some((a) => a.uri === RDF && a.local === 'resource'), attributes: propertyAttributes, text: false, children: 0 });
      if (role === 'rdf') inRdf += 1;
      if (!content(text)) return null;
    }
  }
  if (rdfRoots > 1 || values.size !== 1) return null;
  const [[schema, props]] = values;
  const one = (prop: Property): string | null | undefined => {
    const set = props.get(prop);
    if (!set) return null;
    return set.size === 1 ? [...set.keys()][0] : undefined;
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
