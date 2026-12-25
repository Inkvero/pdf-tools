// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// What an XMP packet declares about the document, as an RDF reading gives it: the e-invoice (the properties of
// the Factur-X and ZUGFeRD PDF/A extension schemas) and the PDF/A and PDF/UA identification (pdfa.ts).
//
// A declaration is read only from a packet of the usual XMP form; any other packet gives none. The packet must be
// well-formed XML (the check of xml.ts, which reads no DTD), and then all of this must hold:
//  - the root is x:xmpmeta (or x:xapmeta) holding 1 to 8 rdf:RDF elements side by side, or one rdf:RDF itself;
//  - an rdf:RDF has no attribute but namespace bindings, and holds only rdf:Description elements with rdf:about
//    ("" or an absolute IRI); no comment, processing instruction or CDATA section stands anywhere inside it;
//  - a description has namespace bindings, xml:lang and qualified property attributes (no prefix beginning with
//    "xml"), and holds property elements; no xml:base, rdf:ID or rdf:nodeID anywhere;
//  - a property element is a plain value (text only), an rdf:resource with no content, a struct (rdf:parseType
//    "Resource", or one rdf:Description), an array (one rdf:Bag, rdf:Seq or rdf:Alt of rdf:li), or an empty element
//    with property attributes only; at most 32 levels deep;
//  - a property of a wanted namespace stands only as an attribute of a top-level description, or as its child
//    element with a plain value: anywhere else the packet gives no declaration of that namespace;
//  - language tags and addresses are of the plain form, values at most 4,096 units as written, and the work stays
//    within the budget of the Scan.
// The statements of every rdf:RDF are read together. The e-invoice declaration takes only rdf:about="", the
// identification any rdf:about.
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
const META = 'adobe:ns:meta/';
/** The most rdf:RDF elements an x:xmpmeta may hold, and the most property levels. */
const MAX_ROOTS = 8;
const MAX_DEPTH = 32;
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
/** A prefix beginning with "xml" in any case (reserved by XML; RDF/XML takes no statement from such an attribute). */
const XML_PREFIX = /^xml/i;
const PROPERTIES = ['DocumentType', 'DocumentFileName', 'Version', 'ConformanceLevel'] as const;
/**
 * The longest value, as written (a namespace name, rdf:about, rdf:resource, a property value in a wanted namespace on
 * a top-level description, whether or not its statements count): a longer one gives no declaration, decided before
 * it is decoded.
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

/** How a declaration is read: the e-invoice declaration, or the PDF/A and PDF/UA identification. */
interface Rule {
  /** Which descriptions are about the document: only rdf:about="" (the e-invoice), or any rdf:about. */
  about: 'empty' | 'any';
  /** Whether a UTF-16 packet with a byte order mark is read. */
  utf16: boolean;
}
const INVOICE_RULE: Rule = { about: 'empty', utf16: false };
const IDENTIFICATION_RULE: Rule = { about: 'any', utf16: true };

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

/** Where comments and processing instructions were (one for a run of them, with the text between and after them). */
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
 * No declaration (null) for a packet outside the usual XMP form (see the top of this file), and when it is not
 * certain what the packet declares: properties in more than one of the namespaces, or one property with two
 * different values, or one value in two languages. Only descriptions with rdf:about="" count, in any of the
 * packet's rdf:RDF elements. Values are exactly the text, references decoded and white space kept; a value written as
 * an empty element tag, with a raw tab or end of line in an attribute or a raw carriage return in an element gives
 * no declaration.
 */
export function* eInvoiceClaim(packet: PacketInput, checkpoint: () => void, seen?: (scan: Scan) => void): Generator<void, EInvoiceClaim | null, void> {
  const values = yield* statements(packetOf(packet), INVOICE, INVOICE_RULE, checkpoint, seen);
  if (values === null) return null;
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
 * two different values is undefined. By the rules of the e-invoice declaration, except that a description with any
 * rdf:about counts, and a packet in UTF-16 with a byte order mark is read (its XML declaration may name UTF-16). Null
 * for a packet outside the usual XMP form, or when it states none of them.
 */
export function* identification(packet: PacketInput, namespace: string, properties: readonly string[], checkpoint: () => void): Generator<void, Map<string, string | undefined> | null, void> {
  const values = yield* statements(packetOf(packet), new Map([[namespace, new Set(properties)]]), IDENTIFICATION_RULE, checkpoint);
  const props = values?.get(namespace);
  if (!props) return null;
  return new Map(properties.map((p) => [p, single(props, p)] as const).filter(([, v]) => v !== null) as [string, string | undefined][]);
}

/** The values of the properties `wanted` an XMP packet states about the document; null when it is not certain what it states. */
function* statements(packet: XmpPacket | null, wanted: ReadonlyMap<string, ReadonlySet<string>>, rule: Rule, checkpoint: () => void, seen?: (scan: Scan) => void): Generator<void, Values | null, void> {
  if (packet === null) return null;
  const walked = yield* read(packet, wanted, rule, checkpoint, seen);
  // The reading may have run in steps, or in one long step (decoding the text, searching it): a stop that came due
  // meanwhile takes effect before it returns.
  checkpoint();
  return walked;
}

function* read(packet: XmpPacket, wanted: ReadonlyMap<string, ReadonlySet<string>>, rule: Rule, checkpoint: () => void, seen?: (scan: Scan) => void): Generator<void, Values | null, void> {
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

function* walk(scan: Scan, wanted: ReadonlyMap<string, ReadonlySet<string>>, rule: Rule): Generator<void, Values | null, void> {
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
  // pushed when its element opens and popped when it closes, so the work is linear in the size of the packet. Each
  // element is checked against the usual XMP form when it opens; nothing but the open elements and the values read
  // is kept.
  interface Open {
    bound: string[];
    /**
     * Where the element stands: x:xmpmeta, rdf:RDF, a description directly under rdf:RDF, a description that is the
     * one node of a property, a container, a property element.
     */
    role: 'meta' | 'rdf' | 'top' | 'node' | 'container' | 'property';
    /** Property levels: of a property element, and of the node or container it holds. */
    depth: number;
    /** A top-level description: whether its statements count for this reading (its rdf:about). */
    counts: boolean;
    /**
     * A property element: what it may hold. Text or one node (a plain value, a struct, an array); nothing at all
     * (rdf:resource, or property attributes); property elements (rdf:parseType "Resource").
     */
    holds: 'value' | 'nothing' | 'properties';
    /** A property element in a wanted namespace: it may only be a plain value of a top-level description. */
    wanted: boolean;
    /** Text other than white space in a property element. */
    text: boolean;
    /** The xml:lang in scope, as written. */
    lang: string;
    /** The rdf:RDF elements of x:xmpmeta; the node of a property element. */
    children: number;
  }
  const scope = new Map<string, string[]>([['xml', [XML_NAMESPACE]]]);
  const lookup = (prefix: string): string | undefined => scope.get(prefix)?.at(-1);
  const unbind = (bound: string[]): void => {
    for (const p of bound) scope.get(p)!.pop();
  };
  const stack: Open[] = [];
  const values: Values = new Map();
  /**
   * A value of a wanted property, as written (at most MAX_VALUE characters; null for an empty element tag), with the
   * xml:lang in scope; false when it is no value read here.
   */
  const add = function* (schema: string, prop: string, raw: string | null, attribute: boolean, lang: string): Generator<void, boolean, void> {
    if (!wanted.get(schema)!.has(prop)) return true;
    // An empty element tag, a raw tab or end of line in an attribute, a raw carriage return in an element: not every
    // RDF/XML parser reads them alike (a raw one is normalised, its reference kept), so no value.
    if (raw === null || (attribute ? scan.fits(RAW_SPACE, raw, MAX_VALUE) : scan.index(raw, '\r') >= 0)) return false;
    const value = yield* xmlValue(raw, attribute, scan);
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
  /** An address (rdf:about, rdf:resource) as decoded, or null when it is not of the plain form. */
  const address = function* (raw: string): Generator<void, string | null, void> {
    const v = raw.length > MAX_VALUE ? null : yield* xmlValue(raw, true, scan);
    return v === null || scan.fits(NOT_ADDRESS, v, v.length) ? null : v;
  };
  /** Text in the element open at the top of the stack: white space only in RDF structure; none at all where nothing may stand. */
  const content = (t: Text): boolean => {
    const owner = stack.at(-1);
    if (!owner) return true;
    if (owner.role !== 'property') return t.blank;
    if (owner.holds === 'nothing') return t.value === '';
    if (t.blank) return true;
    if (owner.holds === 'properties' || owner.children > 0) return false;
    owner.text = true;
    return true;
  };
  const isRdf = (x: { uri: string | null; local: string }, local: string): boolean => x.uri === RDF && x.local === local;
  const isContainer = (x: { uri: string | null; local: string }): boolean => x.uri === RDF && (x.local === 'Bag' || x.local === 'Seq' || x.local === 'Alt');
  let current = yield* nextTag();
  for (;;) {
    if (current === undefined) return null;
    if (current === null) break;
    const following = yield* nextTag();
    if (following === undefined) return null;
    const { tag, text, gap } = current;
    current = following;
    if (tag === MARK) {
      // Comments and processing instructions: outside the root, or between the rdf:RDF elements of x:xmpmeta with
      // white space only around them; never inside an rdf:RDF.
      const owner = stack.at(-1);
      if (!owner) continue;
      if (owner.role !== 'meta') return null;
      scan.charge(gap!.length);
      if (!gap!.blank) return null;
      continue;
    }
    if (tag.name.startsWith('/')) {
      const closed = stack.pop();
      if (closed) {
        unbind(closed.bound);
        if (closed.role === 'meta' && closed.children === 0) return null;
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
    const resolve = (qname: string, attribute: boolean): { uri: string | null; local: string; xml: boolean } | null => {
      const colon = scan.index(qname, ':');
      if (colon < 0) return { uri: attribute ? null : lookup('') || null, local: qname, xml: false };
      // A name that starts with a colon is no qualified name: the packet is not namespace-well-formed.
      if (colon === 0) return null;
      const prefix = scan.part(qname, 0, colon);
      const uri = lookup(prefix);
      // A prefix beginning with "xml" in any case: RDF/XML takes no statement from such an attribute.
      return uri ? { uri, local: scan.part(qname, colon + 1), xml: scan.fits(XML_PREFIX, prefix, prefix.length) } : null;
    };
    const el = resolve(tag.name, false);
    if (!el) return null;
    const attrs: { uri: string | null; local: string; xml: boolean; value: string }[] = [];
    for (const [k, v] of tag.attributes) {
      if (k === 'xmlns' || k.startsWith('xmlns:')) continue;
      const a = resolve(k, true);
      if (!a) return null;
      attrs.push({ ...a, value: v });
    }

    // Where the element stands, by its parent: the form allows nothing else there.
    let role: Open['role'];
    let depth = 0;
    if (parent === undefined) {
      if (el.uri === META && (el.local === 'xmpmeta' || el.local === 'xapmeta')) role = 'meta';
      else if (isRdf(el, 'RDF')) role = 'rdf';
      else return null;
    } else if (parent.role === 'meta') {
      if (!isRdf(el, 'RDF') || ++parent.children > MAX_ROOTS) return null;
      role = 'rdf';
    } else if (parent.role === 'rdf') {
      if (!isRdf(el, 'Description')) return null;
      role = 'top';
    } else if (parent.role === 'property' && parent.holds === 'value') {
      // The one node of a property element: a description (a struct) or a container (an array), never in a wanted
      // namespace's property, never beside text.
      if (parent.wanted || parent.text || ++parent.children > 1) return null;
      if (isRdf(el, 'Description')) role = 'node';
      else if (isContainer(el)) role = 'container';
      else return null;
      depth = parent.depth;
    } else if (parent.role === 'property' && parent.holds === 'nothing') {
      return null;
    } else {
      // A property element: of a description, of a struct of parseType Resource, or an rdf:li of a container.
      role = 'property';
      depth = (parent.role === 'top' ? 0 : parent.depth) + 1;
      if (depth > MAX_DEPTH || el.uri === null) return null;
      const inContainer = parent.role === 'container';
      const inStruct = parent.role === 'node' || parent.role === 'property';
      if (el.uri === RDF ? !((el.local === 'li' && inContainer) || (el.local === 'value' && inStruct)) : inContainer) return null;
    }

    // The attributes allowed there.
    let about: string | undefined;
    let resource = false;
    let parseType: string | undefined;
    let propertyAttributes = false;
    let lang = parent?.lang ?? '';
    for (const a of attrs) {
      if (role === 'meta') {
        if (a.uri !== META) return null;
        continue;
      }
      if (role === 'rdf' || role === 'container') return null;
      if (a.uri === XML_NAMESPACE && a.local === 'lang') {
        // The plain form as written: a reference in it gives no claim.
        if (!scan.fits(LANGUAGE, a.value, 64)) return null;
        lang = a.value;
        continue;
      }
      // xml:base, other attributes of the XML namespace, prefixes beginning with "xml", unqualified names.
      if (a.xml || a.uri === null) return null;
      if (a.uri === RDF) {
        if (role === 'property' && a.local === 'parseType') {
          if (a.value !== 'Resource') return null;
          parseType = a.value;
        } else if (role === 'property' && a.local === 'resource') {
          if ((yield* address(a.value)) === null) return null;
          resource = true;
        } else if (role !== 'property' && a.local === 'about') {
          about = (yield* address(a.value)) ?? undefined;
          // Any subject other than the document an absolute IRI, so that it is never the document whatever the base.
          if (about === undefined || (about !== '' && !scan.fits(SCHEME, about, about.length))) return null;
        } else return null;
        continue;
      }
      // A property attribute: of a wanted namespace only on a top-level description.
      if (wanted.has(a.uri) && role !== 'top') return null;
      propertyAttributes = true;
    }
    if (role === 'top' && about === undefined) return null;
    const isWanted = el.uri !== null && wanted.has(el.uri);
    let holds: Open['holds'] = 'value';
    if (role === 'property') {
      // An empty property element with property attributes and nothing else; rdf:resource with no content; a struct
      // of parseType Resource. A wanted namespace's property is none of them.
      if (propertyAttributes && (resource || parseType !== undefined)) return null;
      if (resource && parseType !== undefined) return null;
      if (propertyAttributes || resource) holds = 'nothing';
      else if (parseType !== undefined) holds = 'properties';
      if (isWanted && (holds !== 'value' || parent!.role !== 'top')) return null;
    }

    // The values of a wanted namespace: each at most MAX_VALUE characters as written, read where the description counts.
    const counts = role === 'top' && (rule.about === 'any' || about === '');
    if (role === 'top') {
      for (const a of attrs) {
        if (a.uri === null || a.uri === RDF || !wanted.has(a.uri)) continue;
        if (a.value.length > MAX_VALUE || (counts && !(yield* add(a.uri, a.local, a.value, true, lang)))) return null;
      }
    }
    if (role === 'property' && isWanted) {
      // A plain value: the text up to the matching end tag, nothing in between.
      const plain = tag.selfClosing || following?.tag.name === `/${tag.name}`;
      const value = tag.selfClosing ? '' : text.value;
      if (!plain || value === null || (parent!.counts && !(yield* add(el.uri!, el.local, tag.selfClosing ? null : value, false, lang)))) return null;
    }
    if (tag.selfClosing) {
      unbind(bound);
      if (role === 'meta') return null;
      if (!content(text)) return null;
    } else {
      stack.push({ bound, role, depth, counts, holds, wanted: isWanted, text: false, lang, children: 0 });
      if (!content(text)) return null;
    }
  }
  return values;
}
