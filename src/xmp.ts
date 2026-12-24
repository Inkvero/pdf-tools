// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What an XMP packet declares about the document, as an RDF reading gives it: the e-invoice (the properties of
// the Factur-X and ZUGFeRD PDF/A extension schemas) and the PDF/A and PDF/UA identification (pdfa.ts).
//
// The packet must be well-formed XML (the check of xml.ts, which reads no DTD). It is then read with a small
// tokenizer: start tags and their attributes, end tags, and the text between them; a CDATA section in it
// gives no declaration. Namespaces are resolved in scope (bindings on the element and its ancestors), and only
// the properties of a node element with rdf:about (no rdf:ID or rdf:nodeID) count, as its attributes or as its
// child elements with a plain value. The e-invoice declaration takes only rdf:about="" and one rdf:RDF; the
// identification takes any rdf:about and any number of rdf:RDF, its values gathered over the whole packet, and
// skips comments and processing instructions between the elements inside rdf:RDF, where the e-invoice reading stops.
//
// The e-invoice declaration is read from UTF-8 packets only; the identification also from UTF-16 ones with a byte
// order mark, as before. The well-formedness check is made once for a packet (XmpPacket), however many declarations
// are read from it.

import type { EInvoiceClaim } from './types.ts';
import { MORE, OverBudget, Scan, STEP } from './scan.ts';
import { checkText, decodeText, decodeUtf16, xmlValue } from './xml.ts';

/** The namespaces of the invoice properties, compared exactly: Factur-X 1.0 and ZUGFeRD 2.1 and later share one. */
const SCHEMAS = new Map<string, EInvoiceClaim['schema']>([
  ['urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#', 'factur-x'],
  ['urn:zugferd:pdfa:CrossIndustryDocument:invoice:2p0#', 'zugferd-2.0'],
  ['urn:ferd:pdfa:CrossIndustryDocument:invoice:1p0#', 'zugferd-1.0'],
]);
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
/** A language tag of the plain form: letters, then subtags of letters and digits, each of 1 to 8. */
const LANGUAGE = /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
/** Patterns tested through the Scan, each on a value already taken and charged. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const RAW_SPACE = /[\t\n\r]/;
/** A character outside printable ASCII, or one RFC 3986 allows nowhere in an address. One class: no backtracking. */
const NOT_ADDRESS = /[^\x21-\x7e]|[<>"{}|\\^`]/;
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const PROPERTIES = ['DocumentType', 'DocumentFileName', 'Version', 'ConformanceLevel'] as const;
/**
 * The longest value, as written, the reading decodes (a namespace name, rdf:about, rdf:resource, rdf:datatype, a
 * property of the declaration): a longer one gives no declaration, decided before it is decoded.
 */
const MAX_VALUE = 4096;
type Property = (typeof PROPERTIES)[number];
const INVOICE: ReadonlyMap<string, ReadonlySet<string>> = new Map([...SCHEMAS.keys()].map((uri) => [uri, new Set<string>(PROPERTIES)]));

/** For each namespace read, each property read: its values as decoded, each with its xml:lang. */
type Values = Map<string, Map<string, Map<string, string>>>;

/**
 * An XMP packet's bytes, with their text and their well-formedness worked out once, for every declaration read
 * from them (the e-invoice and the identification of one file share one check).
 */
export class XmpPacket {
  readonly bytes: Uint8Array;
  #utf8: Decoded | null | undefined;
  #utf16: Decoded | null | undefined;
  #wellFormed: boolean | undefined;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  /**
   * The packet's text: UTF-8 (a byte order mark allowed), in the subset of XML the check of xml.ts reads; with
   * `utf16`, else UTF-16 after a byte order mark. Null when it does not decode so. A packet has at most one text: the
   * bytes of a UTF-16 byte order mark never stand in UTF-8.
   */
  decoded(utf16: boolean): Decoded | null {
    if (this.#utf8 === undefined) {
      const text = decodeText(this.bytes);
      this.#utf8 = text === null ? null : { text, encodings: UTF8_ONLY };
    }
    if (this.#utf8 !== null || !utf16) return this.#utf8;
    if (this.#utf16 === undefined) this.#utf16 = decodeUtf16(this.bytes);
    return this.#utf16;
  }

  /** Whether the packet's text is well-formed by the check of xml.ts: worked out on the first call, kept for the next. */
  *wellFormed(checkpoint: () => void): Generator<void, boolean, void> {
    if (this.#wellFormed === undefined) {
      const decoded = this.decoded(true);
      // A check ended by the time limit or the abort throws, and leaves nothing kept.
      this.#wellFormed = decoded !== null && (yield* checkText(decoded.text, checkpoint, undefined, decoded.encodings)).wellFormed;
    }
    return this.#wellFormed;
  }
}

const UTF8_ONLY: ReadonlySet<string> = new Set(['utf-8']);

/** A packet's text, and the encoding names its XML declaration may give. */
interface Decoded {
  text: string;
  encodings: ReadonlySet<string>;
}

/** The packet as given to a reader: its bytes, or the shared handle. */
export type PacketInput = Uint8Array | XmpPacket | null;

const packetOf = (packet: PacketInput): XmpPacket | null => (packet === null || packet instanceof XmpPacket ? packet : new XmpPacket(packet));

/** What a walk of the packet gives: the values, and how many rdf:RDF elements it has. */
interface Walked {
  values: Values;
  roots: number;
}

/** How a declaration is read: the e-invoice declaration, or the PDF/A and PDF/UA identification. */
interface Rule {
  /** Which node elements are about the document: only rdf:about="" (the e-invoice), or any rdf:about. */
  about: 'empty' | 'any';
  /** Whether a UTF-16 packet with a byte order mark is read. */
  utf16: boolean;
  /**
   * Whether comments and processing instructions between the elements inside rdf:RDF are skipped (the
   * identification), or make the packet unread (the e-invoice declaration, as since 0.1). One inside a property
   * value gives no value either way.
   */
  commentsInRdf: boolean;
  /**
   * Whether a wanted property written outside the two forms read (an attribute of a node element about the
   * document, or its child element with a plain value) makes the packet unread, where the statement could be about
   * the document (the identification): never skipped, since it could be a second value.
   */
  closed: boolean;
}
const INVOICE_RULE: Rule = { about: 'empty', utf16: false, commentsInRdf: false, closed: false };
const IDENTIFICATION_RULE: Rule = { about: 'any', utf16: true, commentsInRdf: true, closed: true };

interface Tag {
  name: string;
  attributes: [string, string][];
  selfClosing: boolean;
  /** Where the text after the tag starts. */
  end: number;
}

/** The text after a tag: whether it is all white space, and the text itself when it is at most MAX_VALUE characters. */
interface Text {
  value: string | null;
  blank: boolean;
}
const NO_TEXT: Text = { value: '', blank: true };

/** Where comments and processing instructions were (one for a run of them). */
const MARK: Tag = { name: '!', attributes: [], selfClosing: true, end: 0 };

/** What startTagNow gives for a tag with a stretch (white space, a value) longer than one step: read it with startTag. */
const LONG = 0;

/**
 * The start tag at `at` (just after `<`), as startTag reads it, in one call with no step: LONG when a stretch of it
 * is longer than one step of the Scan, so that the common, short tag costs no generator.
 */
function startTagNow(scan: Scan, at: number): Tag | null | typeof LONG {
  const n = scan.text.length;
  const space = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
  const nameEnd = (from: number, stop: (c: number) => boolean): number => scan.run(from, n, (c) => !space(c) && !stop(c));
  let i = nameEnd(at, (c) => c === 0x3e || c === 0x2f);
  const name = scan.take(at, i);
  if (name === '') return null;
  const attributes: [string, string][] = [];
  for (;;) {
    if ((i = scan.spacesFirst(i, n)) === MORE) return LONG;
    const c = scan.code(i);
    if (c === 0x3e) return { name, attributes, selfClosing: false, end: i + 1 };
    if (c === 0x2f && scan.code(i + 1) === 0x3e) return { name, attributes, selfClosing: true, end: i + 2 };
    const from = i;
    i = nameEnd(i, (d) => d === 0x3d || d === 0x3e || d === 0x2f);
    const key = scan.take(from, i);
    if ((i = scan.spacesFirst(i, n)) === MORE) return LONG;
    if (key === '' || scan.code(i) !== 0x3d) return null;
    if ((i = scan.spacesFirst(i + 1, n)) === MORE) return LONG;
    const quote = scan.code(i);
    if (quote !== 0x22 && quote !== 0x27) return null;
    const close = scan.findFirst(quote === 0x22 ? '"' : "'", i + 1, n);
    if (close === MORE) return LONG;
    if (close < 0) return null;
    attributes.push([key, scan.take(i + 1, close)]);
    i = close + 1;
  }
}

/**
 * The start tag at `at` (just after `<`), or null when it does not read as one. Names are short (the check allows
 * at most 1 024 bytes); white space and values are searched in steps.
 */
function* startTag(scan: Scan, at: number): Generator<void, Tag | null, void> {
  const n = scan.text.length;
  const space = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
  const nameEnd = (from: number, stop: (c: number) => boolean): number => scan.run(from, n, (c) => !space(c) && !stop(c));
  let i = nameEnd(at, (c) => c === 0x3e || c === 0x2f);
  const name = scan.take(at, i);
  if (name === '') return null;
  const attributes: [string, string][] = [];
  for (;;) {
    i = yield* scan.blanks(i, n);
    const c = scan.code(i);
    if (c === 0x3e) return { name, attributes, selfClosing: false, end: i + 1 };
    if (c === 0x2f && scan.code(i + 1) === 0x3e) return { name, attributes, selfClosing: true, end: i + 2 };
    const from = i;
    i = nameEnd(i, (d) => d === 0x3d || d === 0x3e || d === 0x2f);
    const key = scan.take(from, i);
    i = yield* scan.blanks(i, n);
    if (key === '' || scan.code(i) !== 0x3d) return null;
    i = yield* scan.blanks(i + 1, n);
    const quote = scan.code(i);
    if (quote !== 0x22 && quote !== 0x27) return null;
    const close = yield* scan.seek(quote === 0x22 ? '"' : "'", i + 1, n);
    if (close < 0) return null;
    attributes.push([key, yield* scan.taking(i + 1, close)]);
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
export function* eInvoiceClaim(packet: PacketInput, checkpoint: () => void, seen?: (scan: Scan) => void): Generator<void, EInvoiceClaim | null, void> {
  const walked = yield* statements(packetOf(packet), INVOICE, INVOICE_RULE, checkpoint, seen);
  // More than one rdf:RDF gives no declaration: readers that take only the first one would not see a declaration
  // written in a later one, and a declaration could be put together from two.
  if (walked === null || walked.roots > 1) return null;
  const { values } = walked;
  // More than one schema gives no declaration.
  if (values.size !== 1) return null;
  const [[uri, props]] = values;
  const claim: EInvoiceClaim = { schema: SCHEMAS.get(uri)!, documentType: null, documentFileName: null, version: null, conformanceLevel: null };
  const fields: [Property, 'documentType' | 'documentFileName' | 'version' | 'conformanceLevel'][] = [
    ['DocumentType', 'documentType'],
    ['DocumentFileName', 'documentFileName'],
    ['Version', 'version'],
    ['ConformanceLevel', 'conformanceLevel'],
  ];
  for (const [prop, field] of fields) {
    const v = single(props, prop);
    if (v === undefined) return null;
    claim[field] = v;
  }
  return claim;
}

/** The one value of a property: null when it has none, undefined when it has two different ones. */
function single(props: Map<string, Map<string, string>> | undefined, prop: string): string | null | undefined {
  const set = props?.get(prop);
  if (!set) return null;
  return set.size === 1 ? [...set.keys()][0] : undefined;
}

/**
 * The properties of one namespace an XMP packet states, each with one value over the whole packet; a property with
 * two different values is undefined. By the rules of the e-invoice declaration, except that a node element with any
 * rdf:about counts, the packet may have any number of rdf:RDF, and a packet in UTF-16 with a byte order mark is read
 * (its XML declaration may name UTF-16). Null when it is not certain what the packet
 * states (see eInvoiceClaim), or when it states none of them.
 */
export function* identification(packet: PacketInput, namespace: string, properties: readonly string[], checkpoint: () => void): Generator<void, Map<string, string | undefined> | null, void> {
  const walked = yield* statements(packetOf(packet), new Map([[namespace, new Set(properties)]]), IDENTIFICATION_RULE, checkpoint);
  const props = walked?.values.get(namespace);
  if (!props) return null;
  return new Map(properties.map((p) => [p, single(props, p)] as const).filter(([, v]) => v !== null) as [string, string | undefined][]);
}

/** The values of the properties `wanted` an XMP packet states about the document; null when it is not certain what it states. */
function* statements(packet: XmpPacket | null, wanted: ReadonlyMap<string, ReadonlySet<string>>, rule: Rule, checkpoint: () => void, seen?: (scan: Scan) => void): Generator<void, Walked | null, void> {
  if (packet === null) return null;
  const walked = yield* read(packet, wanted, rule, checkpoint, seen);
  // The reading may have run in steps, or in one long step (decoding the text, searching it): a stop that came due
  // meanwhile takes effect before it returns.
  checkpoint();
  return walked;
}

function* read(packet: XmpPacket, wanted: ReadonlyMap<string, ReadonlySet<string>>, rule: Rule, checkpoint: () => void, seen?: (scan: Scan) => void): Generator<void, Walked | null, void> {
  // The packet's own bytes, in the subset of XML the check of xml.ts reads: UTF-8, names in ASCII, namespaces
  // checked on every element, within its limits; for the identification also UTF-16 with a byte order mark.
  const xmp = packet.decoded(rule.utf16)?.text ?? null;
  if (xmp === null) return null;
  // All reading of the packet's text goes through one Scan (see scan.ts): charged, yielding as the work is done,
  // and ending with no declaration past the work budget.
  const scan = new Scan(xmp, checkpoint);
  seen?.(scan);
  try {
    // None of the namespaces written out in the packet: no declaration, and nothing to parse. (One written with a
    // character reference gives none either: a conservative null.)
    const n = xmp.length;
    let written = false;
    for (const uri of wanted.keys()) if ((written = (yield* scan.seek(uri, 0, n)) >= 0)) break;
    if (!written) return null;
    // (The packet's text is decoded once, for the check and for the reading; the check is made once a packet.)
    if (!(yield* packet.wellFormed(checkpoint))) return null;
    return yield* walk(scan, wanted, rule);
  } catch (error) {
    if (error instanceof OverBudget) return null;
    throw error;
  }
}

function* walk(scan: Scan, wanted: ReadonlyMap<string, ReadonlySet<string>>, rule: Rule): Generator<void, Walked | null, void> {
  const xmp = scan.text;
  const n = xmp.length;
  // The tags, one at a time with the text after each, read one ahead: nothing is kept per tag.
  let i = 0;
  /**
   * The next tag and the text after it; MARK for a run of comments and processing instructions, with what the walk
   * needs of the text between and after them (its length, and whether it is all white space), not the text itself:
   * nothing is kept per comment or processing instruction either. Null at the end, or for something not read.
   */
  const nextTag = function* (): Generator<void, { tag: Tag; text: Text; gap?: { length: number; blank: boolean } } | null | undefined, void> {
    let marked = false;
    const gap = { length: 0, blank: true };
    // The text from `from` to `to`, read through the Scan as take() would read it (its length charged), but not kept.
    // (Called as `noted(from, to) || (yield* note(from, to))`: in one call when the text is at most one step.)
    const noted = (from: number, to: number): boolean => {
      if (to - from > STEP) return false;
      const length = Math.max(0, to - from);
      gap.length += length;
      if (!gap.blank || length === 0) {
        scan.charge(length);
        return true;
      }
      const end = scan.spaces(from, length - 1);
      if (end < to) {
        gap.blank = false;
        scan.charge(Math.max(0, to - end - 1));
      }
      return true;
    };
    const note = function* (from: number, to: number): Generator<void, void, void> {
      const length = Math.max(0, to - from);
      gap.length += length;
      if (!gap.blank || length === 0) {
        scan.charge(length);
        return;
      }
      const end = yield* scan.blanks(from, to);
      if (end < to) {
        gap.blank = false;
        scan.charge(Math.max(0, to - end - 1));
      }
    };
    while (i < n) {
      if (scan.due()) yield;
      let lt = scan.findFirst('<', i, n);
      if (lt === MORE) lt = yield* scan.seek('<', i + STEP, n);
      if (lt < 0) break;
      if (scan.at('<!--', lt) || scan.at('<?', lt)) {
        // One mark for a run of comments and processing instructions, so that a property value split by one is
        // not read as its first part. (The packet is well-formed: each ends.) The text before the first is the
        // text after the tag before it; the text after each is kept with the mark.
        if (marked && !noted(i, lt)) yield* note(i, lt);
        const comment = scan.at('<!--', lt);
        const close = comment ? '-->' : '?>';
        const from = comment ? lt + 4 : lt + 2;
        let end = scan.findFirst(close, from, n);
        if (end === MORE) end = yield* scan.seek(close, from + STEP, n);
        i = end + close.length;
        marked = true;
        continue;
      }
      if (marked) {
        if (!noted(i, lt)) yield* note(i, lt);
        i = lt;
        return { tag: MARK, text: NO_TEXT, gap };
      }
      // A CDATA section (a DOCTYPE is not well-formed here): not read.
      const c1 = scan.code(lt + 1);
      if (c1 === 0x21) return undefined;
      /** The text from `from` to the next tag: whether it is all white space, and itself when a value could be read from it. */
      const following = function* (from: number): Generator<void, Text, void> {
        const next = yield* scan.seek('<', from, n);
        const to = next < 0 ? n : next;
        const blank = (yield* scan.blanks(from, to)) >= to;
        return { value: to - from > MAX_VALUE ? null : scan.take(from, to), blank };
      };
      /** The same in one call when the text is at most one step long; undefined when it is longer. */
      const followingNow = (from: number): Text | undefined => {
        const next = scan.findFirst('<', from, n);
        if (next === MORE) return undefined;
        const to = next < 0 ? n : next;
        return { value: to - from > MAX_VALUE ? null : scan.take(from, to), blank: scan.spaces(from, to - from - 1) >= to };
      };
      if (c1 === 0x2f) {
        // An end tag: its name (at most 1 024 bytes of ASCII name characters, by the check), then white space.
        let end = scan.findFirst('>', lt, n);
        if (end === MORE) end = yield* scan.seek('>', lt + STEP, n);
        const last = scan.code(end - 1);
        const name = last === 0x20 || last === 0x09 || last === 0x0a || last === 0x0d ? scan.take(lt + 2, scan.nameEnd(lt + 2, end - lt - 3)) : scan.take(lt + 2, end);
        i = end + 1;
        return { tag: { name: `/${name}`, attributes: [], selfClosing: false, end: end + 1 }, text: followingNow(i) ?? (yield* following(i)) };
      }
      const now = startTagNow(scan, lt + 1);
      const tag = now === LONG ? yield* startTag(scan, lt + 1) : now;
      if (!tag) return undefined;
      i = tag.end;
      return { tag, text: followingNow(tag.end) ?? (yield* following(tag.end)) };
    }
    if (marked && !noted(i, n)) yield* note(i, n);
    return marked ? { tag: MARK, text: NO_TEXT, gap } : null;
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
  const values: Values = new Map();
  const add = (schema: string, prop: string, value: string | null, lang: string): boolean => {
    if (!wanted.get(schema)!.has(prop)) return true;
    if (value === null) return false;
    let props = values.get(schema);
    if (!props) values.set(schema, (props = new Map()));
    let set = props.get(prop);
    if (!set) props.set(prop, (set = new Map()));
    // One value in two languages is two statements for an RDF reader: not one value.
    if (set.has(value) && set.get(value) !== lang) return false;
    set.set(value, lang);
    return true;
  };
  let rdfRoots = 0;
  /** Text in the element open at the top of the stack: white space only in RDF structure; noted in a property. */
  const content = (t: Text): boolean => {
    const owner = stack.at(-1);
    if (!owner || t.blank) return true;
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
    const { tag, text, gap } = current;
    current = following;
    if (tag === MARK) {
      // A comment or processing instruction inside rdf:RDF: the e-invoice declaration is not read around one (not
      // every RDF/XML parser did); the identification skips it, and the text after it is text of the element it
      // stands in, as the text before it is.
      if (inRdf > 0 && !rule.commentsInRdf) return null;
      // As content() would take the text joined: the same work charged, the same answer.
      const owner = stack.at(-1);
      if (!owner) continue;
      scan.charge(gap!.length);
      if (gap!.blank) continue;
      if (owner.role === 'rdf' || owner.role === 'node' || owner.role === 'resource') return null;
      if (owner.role === 'property') owner.text = true;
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
        const uri = v.length > MAX_VALUE ? null : yield* xmlValue(v, true, scan);
        if (uri === null) return null;
        const prefix = k === 'xmlns' ? '' : scan.part(k, 6);
        let list = scope.get(prefix);
        if (!list) scope.set(prefix, (list = []));
        list.push(uri);
        bound.push(prefix);
      }
    }
    const resolve = (qname: string, attribute: boolean): { uri: string | null; local: string } | null => {
      const colon = scan.index(qname, ':');
      if (colon < 0) return { uri: attribute ? null : lookup('') || null, local: qname };
      // A name that starts with a colon is no qualified name: the packet is not namespace-well-formed.
      if (colon === 0) return null;
      const uri = lookup(scan.part(qname, 0, colon));
      return uri ? { uri, local: scan.part(qname, colon + 1) } : null;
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
    if (isRdf(el, 'RDF')) {
      // rdf:RDF is neither a node element nor a property element: one inside RDF content is not a root, and an
      // RDF/XML parser rejects the packet.
      if (parent !== undefined && parent.role !== 'other') return null;
      rdfRoots += 1;
      // Nor does it take attributes other than namespace bindings and xml:lang (xml:base gives none below).
      if (rule.closed && attrs.some((a) => !(a.uri === XML_NAMESPACE && (a.local === 'lang' || a.local === 'base')))) return null;
    }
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
    // (xml:lang is inherited: its form is checked anywhere in the packet, ancestors of rdf:RDF included.)
    for (const a of attrs) if (a.uri === XML_NAMESPACE && a.local === 'lang' && !scan.fits(LANGUAGE, a.value, 64)) return null;
    if (role !== 'other') {
      for (const a of attrs) {
        if (a.uri === RDF && (a.local === 'about' || a.local === 'resource' || a.local === 'datatype')) {
          const v = a.value.length > MAX_VALUE ? null : yield* xmlValue(a.value, true, scan);
          if (v === null || scan.fits(NOT_ADDRESS, v, v.length)) return null;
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
        if (a.uri === RDF && a.local === 'about' && a.value !== '' && !scan.fits(SCHEME, a.value, a.value.length)) return null;
      }
    }
    // A node about the document: an rdf:Description, a container or a typed node, wherever it stands, with
    // rdf:about="", or with any rdf:about for the identification. (A node element has no other RDF attribute and no
    // unqualified one: both give null above.) Without an about it is a blank node, not the document.
    const about = role === 'node' && attrs.some((a) => a.uri === RDF && a.local === 'about' && (rule.about === 'any' || a.value === ''));
    if (rule.closed) {
      // The two forms read are an attribute of such a node and its child element with a plain value. A wanted
      // property anywhere else where the statement could be about the document makes the packet unread: among the
      // property attributes of a property element with rdf:resource (a statement about that resource), on rdf:RDF,
      // or outside RDF content. One about a blank node (a node element without rdf:about, a property element of
      // parseType Resource, property attributes without rdf:resource) is not about the document, and not read.
      const isWanted = (x: { uri: string | null; local: string }): boolean => x.uri !== null && (wanted.get(x.uri)?.has(x.local) ?? false);
      const resource = role === 'property' && attrs.some((a) => a.uri === RDF && a.local === 'resource');
      if (attrs.some(isWanted) && (resource || role === 'rdf' || role === 'other')) return null;
      if (isWanted(el) && role === 'other') return null;
    }
    if (about) {
      for (const a of attrs) {
        const schema = a.uri === null || !wanted.has(a.uri) ? undefined : a.uri;
        if (!schema) continue;
        // A value as written with a raw tab or end of line: not every RDF/XML parser normalises it.
        if (wanted.get(schema)!.has(a.local) && (a.value.length > MAX_VALUE || scan.fits(RAW_SPACE, a.value, MAX_VALUE))) return null;
        if (a.value.length > MAX_VALUE || !add(schema, a.local, yield* xmlValue(a.value, true, scan), lang)) return null;
      }
    }
    if (parent?.about) {
      const schema = el.uri === null || !wanted.has(el.uri) ? undefined : el.uri;
      if (schema && wanted.get(schema)!.has(el.local)) {
        // A plain value: the text up to the matching end tag, nothing in between, no attribute but xml:lang, and no
        // raw carriage return (not every RDF/XML parser turns it into a line feed).
        const plain = !tag.selfClosing && following?.tag.name === `/${tag.name}` && attrs.every((a) => a.uri === XML_NAMESPACE && a.local === 'lang');
        const value = text.value;
        if (!plain || value === null || scan.index(value, '\r') >= 0 || !add(schema, el.local, yield* xmlValue(value, false, scan), lang)) return null;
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
  return { values, roots: rdfRoots };
}
