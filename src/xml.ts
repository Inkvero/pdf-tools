// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A strict well-formedness check of an XML 1.0 document, without a DTD: the XML declaration, comments,
// processing instructions, CDATA sections, start and end tags with their attributes, character data with the
// five predefined entities and character references, legal characters and names. A document with a DOCTYPE is
// never well-formed here: its internal subset is not read, so no entity is ever expanded and no external
// subset fetched. Of namespaces, only the root's prefix is resolved (through the root's own attributes).
//
// One pass, no recursion (open elements are kept on a list), every search moves forward, so the time is linear
// in the size of the document; it yields and checks the budget every few thousand steps.

import type { XmlCheck } from './types.ts';

const NOT: XmlCheck = { wellFormed: false, doctype: false, root: null };
const notWellFormed = (): XmlCheck => ({ ...NOT });

/** Steps between two checks of the budget. */
const STEP = 4096;

const NAME_START =
  ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF' +
  '\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const NAME_MORE = '\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040';
/** The Name production, matched at a position. */
const NAME = new RegExp(`[${NAME_START}][${NAME_START}${NAME_MORE}]*`, 'uy');
/** A character that is not a Char. */
const ILLEGAL = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
/** The XML declaration: version 1.0, then optional encoding and standalone, in this order. */
const DECLARATION =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const PREDEFINED = new Map([['lt', '<'], ['gt', '>'], ['amp', '&'], ['apos', "'"], ['quot', '"']]);
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

const isSpace = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isChar = (n: number): boolean => n === 0x09 || n === 0x0a || n === 0x0d || (n >= 0x20 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff);

/** The text of the document: UTF-8 (with or without a byte order mark) or UTF-16 with one; null when the bytes are not that. */
function decodeText(b: Uint8Array): { text: string; utf16: boolean } | null {
  try {
    if (b[0] === 0xfe && b[1] === 0xff) return { text: new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true }).decode(b.subarray(2)), utf16: true };
    if (b[0] === 0xff && b[1] === 0xfe) return { text: new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(b.subarray(2)), utf16: true };
    const start = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(start)), utf16: false };
  } catch {
    return null;
  }
}

/** The character a reference names (`lt`, `#65`, `#x41`), or null for one that is not a predefined entity or a legal character. */
function referenced(ref: string): string | null {
  if (ref.startsWith('#')) {
    const hex = ref.startsWith('#x');
    const digits = ref.slice(hex ? 2 : 1);
    if (!(hex ? /^[0-9A-Fa-f]+$/ : /^[0-9]+$/).test(digits)) return null;
    const significant = digits.replace(/^0+/, '');
    const n = significant === '' ? 0 : Number.parseInt(significant, hex ? 16 : 10);
    return significant.length <= 8 && isChar(n) ? String.fromCodePoint(n) : null;
  }
  return PREDEFINED.get(ref) ?? null;
}

/**
 * Whether `text` from `from` to `to` is well-formed character data (`attribute` false: no `]]>`) or an
 * attribute value (`attribute` true: no `<`), with only references to predefined entities or legal
 * characters. One forward pass: a reference ends at the first `;`, which either fails it at once or is
 * passed. Yields every few thousand characters.
 */
function* contentOk(text: string, from: number, to: number, attribute: boolean, due: () => boolean): Generator<void, boolean, void> {
  let brackets = 0;
  for (let k = from; k < to; k += 1) {
    if ((k & 63) === 0 && due()) yield;
    const c = text.charCodeAt(k);
    if (c === 0x5d) {
      brackets += 1;
      continue;
    }
    if (c === 0x3e && brackets >= 2 && !attribute) return false;
    brackets = 0;
    if (c === 0x3c && attribute) return false;
    if (c !== 0x26) continue;
    const semi = text.indexOf(';', k + 1);
    if (semi < 0 || semi >= to || referenced(text.slice(k + 1, semi)) === null) return false;
    k = semi;
  }
  return true;
}

/**
 * A value as an XML parser reports it: references to the five predefined entities and to characters
 * decoded; in an attribute, white space normalised (XML 1.0, 3.3.3). Null for a reference that is neither.
 */
export function xmlValue(raw: string, attribute: boolean): string | null {
  // Most values hold nothing to decode or normalise.
  if (!(attribute ? /[&\r\n\t]/ : /[&\r]/).test(raw)) return raw;
  let out = '';
  for (let k = 0; k < raw.length; k += 1) {
    const c = raw[k];
    if (c === '&') {
      const semi = raw.indexOf(';', k + 1);
      const ch = semi < 0 ? null : referenced(raw.slice(k + 1, semi));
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


/** Characters tested for legality in one step. */
const CHUNK = 1 << 20;

/**
 * The well-formedness of `bytes` as an XML document. Yields, and calls `checkpoint`, every few thousand steps,
 * so a large document does not keep the event loop.
 */
export function* checkXml(bytes: Uint8Array, checkpoint: () => void): Generator<void, XmlCheck, void> {
  const decoded = decodeText(bytes);
  if (!decoded) return notWellFormed();
  const { text, utf16 } = decoded;
  for (let k = 0; k < text.length; ) {
    yield;
    checkpoint();
    // A chunk does not end between the two halves of a surrogate pair.
    let end = Math.min(text.length, k + CHUNK);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end += 1;
    if (ILLEGAL.test(text.slice(k, end))) return notWellFormed();
    k = end;
  }
  const n = text.length;
  const name = (at: number): string | undefined => {
    NAME.lastIndex = at;
    return NAME.exec(text)?.[0];
  };
  const skipSpace = (at: number): number => {
    let j = at;
    while (j < n && isSpace(text.charCodeAt(j))) j += 1;
    return j;
  };

  let i = 0;
  // The XML declaration, only at the very start; its encoding must be the one of the bytes.
  if (text.startsWith('<?xml') && isSpace(text.charCodeAt(5))) {
    DECLARATION.lastIndex = 0;
    const m = DECLARATION.exec(text);
    if (!m) return notWellFormed();
    const encoding = (m[1] ?? m[2])?.toLowerCase();
    if (encoding !== undefined && encoding !== (utf16 ? 'utf-16' : 'utf-8')) return notWellFormed();
    i = m[0].length;
  }

  const open: string[] = [];
  let rooted = false;
  let root: XmlCheck['root'] = null;
  /** Counts work; every STEP units, checks the budget and returns true (the caller then yields). */
  let steps = 0;
  const due = (): boolean => {
    steps += 1;
    if (steps % STEP !== 0) return false;
    checkpoint();
    return true;
  };
  while (i < n) {
    if (due()) yield;
    if (text.charCodeAt(i) !== 0x3c) {
      // Character data, up to the next markup.
      const next = text.indexOf('<', i);
      const end = next < 0 ? n : next;
      if (open.length === 0) {
        // Outside the root element only whitespace may stand.
        for (let k = i; k < end; k += 1) {
          if ((k & 63) === 0 && due()) yield;
          if (!isSpace(text.charCodeAt(k))) return notWellFormed();
        }
      } else {
        if (!(yield* contentOk(text, i, end, false, due))) return notWellFormed();
      }
      i = end;
      continue;
    }
    const c1 = text.charCodeAt(i + 1);
    if (c1 === 0x21) {
      // `<!`: a comment, a CDATA section, a DOCTYPE, or nothing well-formed.
      if (text.startsWith('<!--', i)) {
        // The first `--` in a comment must end it.
        const dashes = text.indexOf('--', i + 4);
        if (dashes < 0 || text.charCodeAt(dashes + 2) !== 0x3e) return notWellFormed();
        i = dashes + 3;
        continue;
      }
      if (text.startsWith('<![CDATA[', i)) {
        const end = text.indexOf(']]>', i + 9);
        if (open.length === 0 || end < 0) return notWellFormed();
        i = end + 3;
        continue;
      }
      if (text.startsWith('<!DOCTYPE', i)) return { wellFormed: false, doctype: true, root: null };
      return notWellFormed();
    }
    if (c1 === 0x3f) {
      // A processing instruction; its target may not be `xml` in any case.
      const target = name(i + 2);
      if (!target || target.toLowerCase() === 'xml') return notWellFormed();
      const after = i + 2 + target.length;
      const end = text.indexOf('?>', after);
      if (end < 0 || (end > after && !isSpace(text.charCodeAt(after)))) return notWellFormed();
      i = end + 2;
      continue;
    }
    if (c1 === 0x2f) {
      // An end tag: the name of the open element, then only whitespace.
      const tag = name(i + 2);
      if (!tag || open.at(-1) !== tag) return notWellFormed();
      const j = skipSpace(i + 2 + tag.length);
      if (text.charCodeAt(j) !== 0x3e) return notWellFormed();
      open.pop();
      i = j + 1;
      continue;
    }
    // A start tag. After the root element has ended, no other may start.
    if (rooted && open.length === 0) return notWellFormed();
    const tag = name(i + 1);
    if (!tag) return notWellFormed();
    let j = i + 1 + tag.length;
    // Attribute names, to find a repeated one; values are kept for the root element only.
    const names = new Set<string>();
    const values = new Map<string, string>();
    let empty = false;
    for (;;) {
      if (due()) yield;
      const before = j;
      j = skipSpace(j);
      if (text.charCodeAt(j) === 0x3e) break;
      if (text.charCodeAt(j) === 0x2f && text.charCodeAt(j + 1) === 0x3e) {
        empty = true;
        j += 1;
        break;
      }
      // Attributes are separated by whitespace.
      if (j === before) return notWellFormed();
      const key = name(j);
      if (!key || names.has(key)) return notWellFormed();
      names.add(key);
      j = skipSpace(j + key.length);
      if (text.charCodeAt(j) !== 0x3d) return notWellFormed();
      j = skipSpace(j + 1);
      const quote = text[j];
      if (quote !== '"' && quote !== "'") return notWellFormed();
      const close = text.indexOf(quote, j + 1);
      if (close < 0) return notWellFormed();
      if (!(yield* contentOk(text, j + 1, close, true, due))) return notWellFormed();
      if (!rooted) values.set(key, text.slice(j + 1, close));
      j = close + 1;
    }
    if (!rooted) {
      rooted = true;
      root = rootName(tag, values);
      if (!root) return notWellFormed();
    }
    if (!empty) open.push(tag);
    i = j + 1;
  }
  if (!rooted || open.length > 0) return notWellFormed();
  return { wellFormed: true, doctype: false, root };
}

/** The root element's local name and namespace, through the root's own namespace declarations; null when its prefix is not bound. */
function rootName(tag: string, attributes: Map<string, string>): XmlCheck['root'] {
  // A namespace is an attribute value: as a parser reports it, references decoded, white space normalised.
  // Readers differ on space around it (saxes trims Unicode white space, libxml2 keeps it): the root is then
  // not read.
  let unclear = false;
  const ns = (key: string): string | null => {
    const raw = attributes.get(key);
    const v = raw === undefined ? null : xmlValue(raw, true);
    if (v !== null && v !== v.trim()) unclear = true;
    return v || null;
  };
  const named = rootQName(tag, ns);
  return unclear ? null : named;
}

/** The root's local name and namespace, the namespace of a prefix looked up through `ns`. */
function rootQName(tag: string, ns: (key: string) => string | null): XmlCheck['root'] {
  const parts = tag.split(':');
  if (parts.length > 2 || parts.some((p) => p === '')) return null;
  if (parts.length === 1) return { name: tag, namespace: ns('xmlns') };
  const [prefix, local] = parts;
  if (prefix === 'xmlns') return null;
  if (prefix === 'xml') return { name: local, namespace: XML_NAMESPACE };
  const uri = ns(`xmlns:${prefix}`);
  return uri ? { name: local, namespace: uri } : null;
}
