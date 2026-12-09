// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A yardstick for the timed tests, not part of the library: a copy of the XML well-formedness check as released in
// 0.2.6 (src/xml.ts and src/scan.ts at commit cd59e19), with only what checkXml calls. support/pace.ts times it on
// 1 MB of XML to tell how fast this machine runs that kind of work, and scales the bound of the test whose call is
// almost all the XML check by it. It is kept apart from src on purpose: if the library's check became slower, a
// yardstick that ran the library's check would slow down with it and widen the very bound meant to catch that.
//
// Never update this copy when src changes; its results are not compared with the library's. If the XML test fails
// after a deliberate change to the library's check, measure the new cost and set that test's bound on purpose;
// refreshing this copy instead would hide the change.
//
// What the copy leaves out: Scan.run (used only by the XMP reading), the hook that hands the Scan to tests, and
// the exports other than checkXml. Everything else is as released.

/** The result of the check (as XmlCheck in src/types.ts). */
interface XmlCheck {
  wellFormed: boolean;
  doctype: boolean;
  root: { name: string; namespace: string | null } | null;
}

// ---- src/scan.ts ----

// The only code that searches, slices or tests patterns on the text the XML check and the XMP reading read.
// Every operation names the end of what it may look at and charges what it touches to one counter; the counter
// drives the checkpoint (time limit, abort, a turn of the event loop) and ends the work past a budget in
// proportion to the length of the text, so no input can make the reading cost more than that.

/** Units of work allowed per character of the text, and on top of that: well above what documents need. */
const WORK_PER_CHAR = 32;
const WORK_BASE = 1 << 16;
/** Units between two checkpoints. */
const STEP = 1 << 14;

/** Thrown when the work passes the budget: the reading ends, failing closed. */
class OverBudget extends Error {}

class Scan {
  /** The work charged so far. */
  count = 0;
  readonly text: string;
  /** The work allowed: past it every method throws OverBudget. */
  readonly budget: number;
  private readonly checkpoint: () => void;
  private next = STEP;

  constructor(text: string, checkpoint: () => void) {
    this.text = text;
    this.checkpoint = checkpoint;
    this.budget = WORK_PER_CHAR * text.length + WORK_BASE;
  }

  /** Charges `units` of work; past the budget the reading ends. */
  charge(units: number): void {
    this.count += units;
    if (this.count > this.budget) throw new OverBudget();
  }

  /** True, after the checkpoint, once STEP units have been charged since the last one: the caller then yields. */
  due(): boolean {
    if (this.count < this.next) return false;
    this.next = this.count + STEP;
    this.checkpoint();
    return true;
  }

  /** The character code at `i`. */
  code(i: number): number {
    if ((this.count += 1) > this.budget) throw new OverBudget();
    return this.text.charCodeAt(i);
  }

  /** Whether `s` stands at `at`. */
  at(s: string, at: number): boolean {
    this.charge(s.length);
    return this.text.startsWith(s, at);
  }

  /** Where `needle` first starts at or after `from` and ends by `to`; -1 when nowhere there. */
  find(needle: string, from: number, to: number): number {
    const end = Math.min(to, this.text.length);
    if (end - from < needle.length) return -1;
    const k = this.text.slice(from, end).indexOf(needle);
    this.charge(k < 0 ? end - from : k + needle.length);
    return k < 0 ? -1 : from + k;
  }

  /** The text from `from` to `to`. */
  take(from: number, to: number): string {
    this.charge(Math.max(0, to - from));
    return this.text.slice(from, to);
  }

  /** The end of the run of XML white space from `at` (at most `max` + 1 characters read). */
  spaces(at: number, max: number): number {
    const t = this.text;
    const end = Math.min(t.length, at + max + 1);
    let i = at;
    for (; i < end; i += 1) {
      const c = t.charCodeAt(i);
      if (c !== 0x20 && c !== 0x0a && c !== 0x09 && c !== 0x0d) break;
    }
    this.charge(i - at + 1);
    return i;
  }

  /** The end of the run of ASCII name characters (letters, digits, `_`, `.`, `-`, `:`) from `at` (at most `max` + 1 read). */
  nameEnd(at: number, max: number): number {
    const t = this.text;
    const end = Math.min(t.length, at + max + 1);
    let i = at;
    for (; i < end; i += 1) {
      const c = t.charCodeAt(i);
      if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x3a) || c === 0x5f || c === 0x2e || c === 0x2d)) break;
    }
    this.charge(i - at + 1);
    return i;
  }

  /** The end of the run of characters content needs no look at (not `&`, `<`, `>`, `]`) from `at` (at most `max` + 1 read). */
  plainEnd(at: number, max: number): number {
    const t = this.text;
    const end = Math.min(t.length, at + max + 1);
    let i = at;
    for (; i < end; i += 1) {
      const c = t.charCodeAt(i);
      if (c === 0x26 || c === 0x3c || c === 0x3e || c === 0x5d) break;
    }
    this.charge(i - at + 1);
    return i;
  }

  // ---- short strings already taken from the text, or capped: each operation charges their length ----

  /** Where `needle` first stands in `s`; -1 when nowhere. */
  index(s: string, needle: string): number {
    this.charge(s.length);
    return s.indexOf(needle);
  }

  /** A part of `s`. */
  part(s: string, from: number, to = s.length): string {
    this.charge(Math.max(0, to - from));
    return s.slice(from, to);
  }

  /** The match of `re` on `s`, which must be at most `cap` characters (null when longer: no pattern runs on it). */
  match(re: RegExp, s: string, cap: number): RegExpExecArray | null {
    if (s.length > cap) return null;
    this.charge(s.length);
    re.lastIndex = 0;
    return re.exec(s);
  }

  /** Whether `re` matches `s`, which must be at most `cap` characters (false when longer: no pattern runs on it). */
  fits(re: RegExp, s: string, cap: number): boolean {
    if (s.length > cap) return false;
    this.charge(s.length);
    re.lastIndex = 0;
    return re.test(s);
  }
}

// ---- src/xml.ts ----

// A strict well-formedness check of an XML 1.0 document, without a DTD: the XML declaration, comments,
// processing instructions, CDATA sections, start and end tags with their attributes, character data with the
// five predefined entities and character references, legal characters and names. A document with a DOCTYPE is
// never well-formed here: its internal subset is not read, so no entity is ever expanded and no external
// subset fetched. This check's own reading of a stated subset of XML 1.0 is what is called well-formed: UTF-8 (one
// byte order mark at most), names in ASCII (letters, digits, `_`, `.`, `-`; one colon at most, between two non-empty
// parts that start with a letter or `_`), namespaces resolved and checked on every element, and the limits below.
//
// One pass, no recursion (open elements are kept on a list), every search moves forward, so the time is linear
// in the size of the document; it yields and checks the budget every few thousand steps.


const NOT: XmlCheck = { wellFormed: false, doctype: false, root: null };
const notWellFormed = (): XmlCheck => ({ ...NOT });


/** A qualified name in the subset read: one or two parts, each starting with a letter or `_`. */
const QNAME = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';
/**
 * A character not allowed in a namespace name of the subset read: outside printable ASCII, or one RFC 3986 allows
 * nowhere in a URI (space, `<`, `>`, `"`, `{`, `}`, `|`, `\`, `^`, a backquote, and the brackets, which this check
 * does not tell apart from their use in an address). One character class: no backtracking, whatever the length.
 */
const NOT_URI = /[^\x21-\x7e]|[<>"{}|\\^`[\]]/;
/** A `%` not followed by two hex digits. */
const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/;
/** Limits of the subset read, well above what producers write: bytes of a namespace name as written, of a name, levels of nesting, attributes of one element. */
const MAX_NAMESPACE = 2048;
const MAX_NAME = 1024;
const MAX_DEPTH = 200;
const MAX_ATTRIBUTES = 1024;
/** An xml:id: a name without a colon. */
const ID = /^[A-Za-z_][A-Za-z0-9._-]*$/;
/** A character that is not a Char. */
const ILLEGAL = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
/** The XML declaration: version 1.0, then optional encoding and standalone, in this order. */
const DECLARATION =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const PREDEFINED = new Map([['lt', '<'], ['gt', '>'], ['amp', '&'], ['apos', "'"], ['quot', '"']]);
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

const isSpace = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isChar = (n: number): boolean => n === 0x09 || n === 0x0a || n === 0x0d || (n >= 0x20 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff);

/**
 * The text of the document: valid UTF-8, with or without one byte order mark at the start; null when the bytes are
 * not that (UTF-16 and UTF-32 are outside the subset read). A second byte order mark is text before the root.
 */
function decodeText(b: Uint8Array): string | null {
  try {
    const start = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b.subarray(start));
  } catch {
    return null;
  }
}

/** The longest reference read (`&#x` and its digits, leading zeros included): a longer one is not read. */
const MAX_REFERENCE = 64;

/** The character a reference names (`lt`, `#65`, `#x41`), or null for one that is not a predefined entity or a legal character. */
function referenced(ref: string, scan: Scan): string | null {
  if (ref.startsWith('#')) {
    const hex = ref.startsWith('#x');
    const digits = scan.part(ref, hex ? 2 : 1);
    if (!scan.fits(hex ? HEX_DIGITS : DIGITS, digits, MAX_REFERENCE)) return null;
    let first = 0;
    while (first < digits.length - 1 && digits.charCodeAt(first) === 0x30) first += 1;
    const significant = scan.part(digits, first);
    const n = Number.parseInt(significant, hex ? 16 : 10);
    return significant.length <= 8 && isChar(n) ? String.fromCodePoint(n) : null;
  }
  return PREDEFINED.get(ref) ?? null;
}
const HEX_DIGITS = /^[0-9A-Fa-f]+$/;
const DIGITS = /^[0-9]+$/;

/**
 * Whether the text from `from` to `to` is well-formed character data (`attribute` false: no `]]>`) or an
 * attribute value (`attribute` true: no `<`), with only references to predefined entities or legal
 * characters. One forward pass: a reference ends at the first `;` within MAX_REFERENCE characters.
 */
function* contentOk(scan: Scan, from: number, to: number, attribute: boolean): Generator<void, boolean, void> {
  let brackets = 0;
  for (let k = from; k < to; k += 1) {
    if (scan.due()) yield;
    // A run of characters that need no look (at most PLAIN_RUN at once, so the checkpoint comes between runs).
    const plain = scan.plainEnd(k, Math.min(to - k, PLAIN_RUN) - 1);
    if (plain > k) {
      brackets = 0;
      k = plain - 1;
      continue;
    }
    const c = scan.code(k);
    if (c === 0x5d) {
      brackets += 1;
      continue;
    }
    if (c === 0x3e && brackets >= 2 && !attribute) return false;
    brackets = 0;
    if (c === 0x3c && attribute) return false;
    if (c !== 0x26) continue;
    const semi = scan.find(';', k + 1, Math.min(to, k + 2 + MAX_REFERENCE));
    if (semi < 0 || referenced(scan.take(k + 1, semi), scan) === null) return false;
    k = semi;
  }
  return true;
}

/**
 * A value as an XML parser reports it: references to the five predefined entities and to characters
 * decoded; in an attribute, white space normalised (XML 1.0, 3.3.3). Null for a reference that is neither.
 * Charged to `scan`, and yields when it is due.
 */
function* xmlValue(raw: string, attribute: boolean, scan: Scan): Generator<void, string | null, void> {
  // Most values hold nothing to decode or normalise.
  if (!scan.fits(attribute ? TO_NORMALISE : TO_DECODE, raw, raw.length)) return raw;
  // The result is built from runs: each unchanged run taken whole, each replacement added, all joined once.
  const parts: string[] = [];
  let run = 0;
  for (let k = 0; k < raw.length; k += 1) {
    scan.charge(1);
    if (scan.due()) yield;
    const c = raw.charCodeAt(k);
    let replaced: string | null;
    const from = k;
    if (c === 0x26) {
      const semi = scan.index(scan.part(raw, k + 1, Math.min(raw.length, k + 2 + MAX_REFERENCE)), ';');
      replaced = semi < 0 ? null : referenced(scan.part(raw, k + 1, k + 1 + semi), scan);
      if (replaced === null) return null;
      k += 1 + semi;
    } else if (c === 0x0d) {
      // An end of line is one line feed, CR LF included.
      if (raw.charCodeAt(k + 1) === 0x0a) k += 1;
      replaced = attribute ? ' ' : '\n';
    } else if (attribute && (c === 0x0a || c === 0x09)) {
      replaced = ' ';
    } else {
      continue;
    }
    if (from > run) parts.push(scan.part(raw, run, from));
    parts.push(replaced);
    run = k + 1;
  }
  if (run < raw.length) parts.push(scan.part(raw, run));
  return parts.join('');
}
/** The longest run of plain content read at once (the checkpoint comes between runs). */
const PLAIN_RUN = 1 << 14;
const TO_NORMALISE = /[&\r\n\t]/;
const TO_DECODE = /[&\r]/;

/** Characters tested for legality in one step. */
const CHUNK = 1 << 16;

/**
 * The well-formedness of `bytes` as an XML document. All work on the text goes through one Scan (see scan.ts): it
 * yields and calls `checkpoint` as the work is charged, and a document whose check would pass the work budget is
 * not well-formed. `scan` receives the Scan, for tests that read the work done.
 */
export function* checkXml(bytes: Uint8Array, checkpoint: () => void): Generator<void, XmlCheck, void> {
  const text = decodeText(bytes);
  if (text === null) return notWellFormed();
  return yield* checkText(text, checkpoint);
}

/** The well-formedness of a document already decoded by decodeText (see checkXml). */
function* checkText(text: string, checkpoint: () => void): Generator<void, XmlCheck, void> {
  const scan = new Scan(text, checkpoint);
  try {
    return yield* check(scan);
  } catch (error) {
    if (error instanceof OverBudget) return notWellFormed();
    throw error;
  }
}

function* check(scan: Scan): Generator<void, XmlCheck, void> {
  const n = scan.text.length;
  for (let k = 0; k < n; ) {
    yield;
    scan.due();
    // A chunk does not end between the two halves of a surrogate pair.
    let end = Math.min(n, k + CHUNK);
    const last = scan.code(end - 1);
    if (end < n && last >= 0xd800 && last <= 0xdbff) end += 1;
    if (scan.fits(ILLEGAL, scan.take(k, end), CHUNK + 1)) return notWellFormed();
    k = end;
  }
  /** The name at `at` (at most MAX_NAME + 1 characters are read), or undefined when none starts there. */
  const name = (at: number): string | undefined => {
    const c = scan.code(at);
    if (!(isNameStart(c) || c === 0x3a)) return undefined;
    return scan.take(at, scan.nameEnd(at, MAX_NAME));
  };
  const skipSpace = (at: number): number => scan.spaces(at, n);
  /** A name read by `name` is a qualified name when it has no colon (it starts with a letter or `_`), else when it matches QNAME. */
  const qualified = (s: string): boolean => (s.charCodeAt(0) !== 0x3a && scan.index(s, ':') < 0) || scan.fits(QNAME, s, MAX_NAME);

  let i = 0;
  // The XML declaration, only at the very start; its encoding must be the one of the bytes.
  if (scan.at('<?xml', 0) && isSpace(scan.code(5))) {
    const end = scan.find('?>', 0, MAX_DECLARATION);
    const m = end < 0 ? null : scan.match(DECLARATION, scan.take(0, end + 2), MAX_DECLARATION);
    if (!m || m[0].length !== end + 2) return notWellFormed();
    const encoding = (m[1] ?? m[2])?.toLowerCase();
    if (encoding !== undefined && encoding !== 'utf-8') return notWellFormed();
    i = end + 2;
  }

  const open: string[] = [];
  // The namespace bindings in scope: prefix to a stack of namespaces, pushed when an element declares one and
  // popped when it ends (each binding once: the cost of scope is that of the declarations).
  const bound: (string[] | null)[] = [];
  const scope = new Map<string, string[]>([['xml', [XML_NAMESPACE]]]);
  const lookup = (prefix: string): string | undefined => scope.get(prefix)?.at(-1);
  const unbind = (prefixes: string[] | null): void => {
    for (const p of prefixes ?? []) scope.get(p)!.pop();
  };
  let rooted = false;
  let root: XmlCheck['root'] = null;
  const prefixOf = (qname: string): string | null => {
    const colon = scan.index(qname, ':');
    return colon < 0 ? null : scan.part(qname, 0, colon);
  };
  const bad = (qname: string, attribute: boolean): boolean => {
    const prefix = prefixOf(qname);
    if (prefix === null) return false;
    return attribute && prefix === 'xmlns' ? false : lookup(prefix) === undefined;
  };
  while (i < n) {
    if (scan.due()) yield;
    if (scan.code(i) !== 0x3c) {
      // Character data, up to the next markup.
      const next = scan.find('<', i, n);
      const end = next < 0 ? n : next;
      if (open.length === 0) {
        // Outside the root element only whitespace may stand.
        if (skipSpace(i) < end) return notWellFormed();
      } else {
        if (!(yield* contentOk(scan, i, end, false))) return notWellFormed();
      }
      i = end;
      continue;
    }
    const c1 = scan.code(i + 1);
    if (c1 === 0x21) {
      // `<!`: a comment, a CDATA section, a DOCTYPE, or nothing well-formed.
      if (scan.at('<!--', i)) {
        // The first `--` in a comment must end it.
        const dashes = scan.find('--', i + 4, n);
        if (dashes < 0 || scan.code(dashes + 2) !== 0x3e) return notWellFormed();
        i = dashes + 3;
        continue;
      }
      if (scan.at('<![CDATA[', i)) {
        const end = scan.find(']]>', i + 9, n);
        if (open.length === 0 || end < 0) return notWellFormed();
        i = end + 3;
        continue;
      }
      if (scan.at('<!DOCTYPE', i)) return { wellFormed: false, doctype: true, root: null };
      return notWellFormed();
    }
    if (c1 === 0x3f) {
      // A processing instruction: its target a name without a colon, of at most MAX_NAME bytes, never `xml`.
      const target = name(i + 2);
      if (!target || target.length > MAX_NAME || target.toLowerCase() === 'xml' || scan.index(target, ':') >= 0) return notWellFormed();
      const after = i + 2 + target.length;
      const end = scan.find('?>', after, n);
      if (end < 0 || (end > after && !isSpace(scan.code(after)))) return notWellFormed();
      i = end + 2;
      continue;
    }
    if (c1 === 0x2f) {
      // An end tag: the name of the open element, then only whitespace.
      const tag = name(i + 2);
      if (!tag || open.at(-1) !== tag) return notWellFormed();
      const j = skipSpace(i + 2 + tag.length);
      if (scan.code(j) !== 0x3e) return notWellFormed();
      open.pop();
      unbind(bound.pop()!);
      i = j + 1;
      continue;
    }
    // A start tag. After the root element has ended, no other may start.
    if (rooted && open.length === 0) return notWellFormed();
    const tag = name(i + 1);
    if (!tag || tag.length > MAX_NAME || !qualified(tag) || open.length >= MAX_DEPTH) return notWellFormed();
    let j = i + 1 + tag.length;
    /** The namespace declarations of this element. */
    let declared: [string, string][] | null = null;
    // Attribute names, to find a repeated one; values are kept for the root element only.
    const names = new Set<string>();
    const values = rooted ? null : new Map<string, string>();
    let empty = false;
    for (;;) {
      if (scan.due()) yield;
      const before = j;
      j = skipSpace(j);
      if (scan.code(j) === 0x3e) break;
      if (scan.code(j) === 0x2f && scan.code(j + 1) === 0x3e) {
        empty = true;
        j += 1;
        break;
      }
      // Attributes are separated by whitespace.
      if (j === before) return notWellFormed();
      const key = name(j);
      if (!key || key.length > MAX_NAME || !qualified(key) || names.has(key) || names.size >= MAX_ATTRIBUTES) return notWellFormed();
      names.add(key);
      j = skipSpace(j + key.length);
      if (scan.code(j) !== 0x3d) return notWellFormed();
      j = skipSpace(j + 1);
      const quote = scan.code(j);
      if (quote !== 0x22 && quote !== 0x27) return notWellFormed();
      const close = scan.find(quote === 0x22 ? '"' : "'", j + 1, n);
      if (close < 0) return notWellFormed();
      if (key === 'xmlns' || key.startsWith('xmlns:')) {
        // A namespace name: at most MAX_NAMESPACE bytes as written, with no reference in it (the length decided
        // first, then the value searched).
        if (close - j - 1 > MAX_NAMESPACE || scan.find('&', j + 1, close) >= 0) return notWellFormed();
        (declared ??= []).push([key === 'xmlns' ? '' : scan.part(key, 6), scan.take(j + 1, close)]);
      }
      if (!(yield* contentOk(scan, j + 1, close, true))) return notWellFormed();
      if (values) values.set(key, close - j - 1 > MAX_NAMESPACE ? '' : scan.take(j + 1, close));
      if (key === 'xml:id' && (close - j - 1 > MAX_NAME || !scan.fits(ID, scan.take(j + 1, close), MAX_NAME))) return notWellFormed();
      j = close + 1;
    }
    // Namespaces, on every element: the declarations kept to the rules for xml and xmlns, every prefix used bound,
    // no two attributes with one expanded name.
    let prefixes: string[] | null = null;
    for (const [prefix, uri] of declared ?? []) {
      if (scan.fits(NOT_URI, uri, MAX_NAMESPACE) || scan.fits(BAD_ESCAPE, uri, MAX_NAMESPACE) || uri.startsWith(':') || prefix === 'xmlns' || (prefix !== '' && uri === '') || uri === XMLNS_NAMESPACE || (uri === XML_NAMESPACE) !== (prefix === 'xml')) {
        unbind(prefixes);
        return notWellFormed();
      }
      let list = scope.get(prefix);
      if (!list) scope.set(prefix, (list = []));
      list.push(uri);
      (prefixes ??= []).push(prefix);
    }
    let expanded: Set<string> | null = null;
    let wrong = bad(tag, false) || tag.startsWith('xmlns:');
    for (const key of names) {
      if (wrong) break;
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      if (bad(key, true)) wrong = true;
      else {
        const prefix = prefixOf(key);
        if (prefix !== null) {
          const id = `${lookup(prefix)} ${scan.part(key, prefix.length + 1)}`;
          if ((expanded ??= new Set()).has(id)) wrong = true;
          expanded.add(id);
        }
      }
    }
    if (wrong) {
      unbind(prefixes);
      return notWellFormed();
    }
    if (!rooted) {
      rooted = true;
      root = yield* rootName(tag, values!, scan);
      if (!root) return notWellFormed();
    }
    if (!empty) {
      open.push(tag);
      bound.push(prefixes);
    } else unbind(prefixes);
    i = j + 1;
  }
  if (!rooted || open.length > 0) return notWellFormed();
  return { wellFormed: true, doctype: false, root };
}

/** The longest XML declaration read. */
const MAX_DECLARATION = 256;
const isNameStart = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;

/** The root element's local name and namespace, through the root's own namespace declarations; null when its prefix is not bound. */
function* rootName(tag: string, attributes: Map<string, string>, scan: Scan): Generator<void, XmlCheck['root'], void> {
  // A namespace is an attribute value: as a parser reports it, references decoded, white space normalised.
  // Readers differ on space around it (saxes trims Unicode white space, libxml2 keeps it): the root is then
  // not read.
  const colon = scan.index(tag, ':');
  const prefix = colon < 0 ? null : scan.part(tag, 0, colon);
  const local = colon < 0 ? tag : scan.part(tag, colon + 1);
  if (prefix === 'xmlns') return null;
  if (prefix === 'xml') return { name: local, namespace: XML_NAMESPACE };
  const raw = attributes.get(prefix === null ? 'xmlns' : `xmlns:${prefix}`);
  const v = raw === undefined ? null : yield* xmlValue(raw, true, scan);
  if (v !== null && v !== v.trim()) return null;
  if (prefix === null) return { name: tag, namespace: v || null };
  return v ? { name: local, namespace: v } : null;
}
