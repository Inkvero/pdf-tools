// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import type { Inspection } from './types.ts';

// The PDF/A part and conformance an XMP packet declares, read in time linear in the text and in short steps.
//
// The rule (as 0.1.0 read it, kept exactly):
//  - The prefixes are those bound by `xmlns:<p>` = the pdfaid namespace (`<p>` a letter or `_`, then letters,
//    digits, `_`, `.`, `-`; JavaScript white space around `=`; either quote on each side), in order of first
//    appearance.
//  - For a prefix `p`, a field (`part`, `conformance`) is the first match anywhere in the text of the attribute
//    form `p:<name>` [space] `=` [space] quote, value, quote; only when there is none, the first match of the element
//    form `<p:<name>>` value `</p:<name>>`. The attribute form is not anchored on the left: `p` may be the end of a
//    longer name. A value has no `<` and no quote (the attribute ends at the first quote of either kind, the element
//    at the first `<`) and loses its leading and trailing white space.
//  - The first prefix with a `part` decides: a `part` that is not 1 to 4, or a conformance that is not one of
//    A B U F E (in either case), gives no claim; no conformance, or an empty one, gives a claim without one.
//
// One pass finds the bindings; a second visits every `:part` and `:conformance` once and serves all prefixes
// together: from the colon it walks back through a trie of the reversed prefixes, so every prefix the text ends
// with there is found in one walk. The walks before two colons never overlap, and neither do the values read, so
// the work is linear in the text. Both passes check the time limit and the abort and yield every STRETCH characters
// of work, so the driver gives the event loop a turn.

/** Characters of work between two yields. */
const STRETCH = 1 << 10;

const NAMESPACE = 'http://www.aiim.org/pdfa/ns/id/';
/** The namespace of the PDF/UA identification schema (ISO 14289), read by the same rule. */
const UA_NAMESPACE = 'http://www.aiim.org/pdfua/ns/id/';
const NAMES = ['part', 'conformance'] as const;

/** JavaScript's `\s`: WhiteSpace and LineTerminator (every one of them is a single UTF-16 unit). */
export const isJsSpace = (c: number): boolean =>
  c === 0x20 ||
  (c >= 0x09 && c <= 0x0d) ||
  c === 0xa0 ||
  c === 0x1680 ||
  (c >= 0x2000 && c <= 0x200a) ||
  c === 0x2028 ||
  c === 0x2029 ||
  c === 0x202f ||
  c === 0x205f ||
  c === 0x3000 ||
  c === 0xfeff;

/** `[A-Za-z_]`. */
const isNameStart = (c: number): boolean => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || c === 0x5f;
/** `[\w.-]`. */
const isNameChar = (c: number): boolean => isNameStart(c) || (c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x2d;
const isQuote = (c: number): boolean => c === 0x22 || c === 0x27;

/**
 * A trie of the reversed prefixes, with chains of single children merged (so it has fewer than two nodes per
 * prefix, whatever their length). A node at depth `d` stands for the last `d` characters of `src[node]`; its
 * children are found by `node * 128 + c`, `c` the next character back: prefixes hold only `[A-Za-z0-9_.-]` (the
 * binding rule), so every key added has `c` below 128, and `child` looks up no other character.
 */
class ReversedTrie {
  private readonly depth: number[] = [0];
  private readonly src: string[] = [''];
  /** The prefix's index at a node where one ends, else -1. */
  readonly ends: number[] = [-1];
  private readonly children = new Map<number, number>();

  /**
   * Adds `p` (not empty, not added before) as prefix number `index`. The comparison along an edge can run as long as
   * the prefix: it checks and yields every STRETCH characters, as the passes over the text do.
   */
  *add(p: string, index: number, checkpoint: () => void): Generator<void, void, void> {
    const n = p.length;
    let node = 0;
    let d = 0;
    for (;;) {
      if (d === n) {
        this.ends[node] = index;
        return;
      }
      const key = node * 128 + p.charCodeAt(n - 1 - d);
      const child = this.children.get(key);
      if (child === undefined) {
        this.children.set(key, this.node(n, p, index));
        return;
      }
      const s = this.src[child];
      const to = Math.min(this.depth[child], n);
      let k = d + 1;
      let work = 0;
      while (k < to && s.charCodeAt(s.length - 1 - k) === p.charCodeAt(n - 1 - k)) {
        k += 1;
        if (++work >= STRETCH) {
          work = 0;
          checkpoint();
          yield;
        }
      }
      if (k === this.depth[child]) {
        node = child;
        d = k;
        continue;
      }
      // Split the edge at depth k: a node there, then the old child below it.
      const mid = this.node(k, s, -1);
      this.children.set(key, mid);
      this.children.set(mid * 128 + s.charCodeAt(s.length - 1 - k), child);
      if (k === n) this.ends[mid] = index;
      else this.children.set(mid * 128 + p.charCodeAt(n - 1 - k), this.node(n, p, index));
      return;
    }
  }

  private node(depth: number, src: string, end: number): number {
    this.depth.push(depth);
    this.src.push(src);
    this.ends.push(end);
    return this.depth.length - 1;
  }

  /** The child of `node` for character `c`, or -1. */
  child(node: number, c: number): number {
    // Only a prefix character can lead anywhere; any other (a code of 128 or more would name another node's key)
    // ends the walk.
    if (!isNameChar(c)) return -1;
    return this.children.get(node * 128 + c) ?? -1;
  }

  /** The depth of `node`. */
  depthOf(node: number): number {
    return this.depth[node];
  }

  /** The character at depth `k` (counted back from the end) on the way to `node`. */
  charAt(node: number, k: number): number {
    const s = this.src[node];
    return s.charCodeAt(s.length - 1 - k);
  }
}

/**
 * The offset of the first colon at `from` or after it, or the length of the text when there is none. Most colons are
 * close: the first characters are looked at directly, then the rest is searched natively.
 */
function nextColon(xmp: string, from: number): number {
  const len = xmp.length;
  const near = Math.min(len, from + 16);
  let k = from;
  while (k < near && xmp.charCodeAt(k) !== 0x3a) k += 1;
  if (k < near || k === len) return k;
  const c = xmp.indexOf(':', k);
  return c < 0 ? len : c;
}

/**
 * The prefixes bound to `namespace` (the pdfaid namespace, or another identification schema's), in order of first
 * appearance, each once, and the trie of them reversed (built here, its work charged with the rest).
 */
function* readPrefixes(xmp: string, namespace: string, checkpoint: () => void): Generator<void, { order: string[]; trie: ReversedTrie }, void> {
  const seen = new Set<string>();
  const order: string[] = [];
  const trie = new ReversedTrie();
  const len = xmp.length;
  let work = 0;
  let mark = STRETCH;
  let i = 0;
  for (;;) {
    // The next colon. The distance moved and the colon itself count as work: the search gives way, and counts
    // toward the time limit, at each stretch of it.
    const k = nextColon(xmp, i);
    work += k - i + 1;
    i = k;
    if (work >= mark) {
      mark = work + STRETCH;
      checkpoint();
      yield;
    }
    if (i >= len) return { order, trie };
    const colon = i;
    i += 1;
    if (colon < 5 || !xmp.startsWith('xmlns', colon - 5)) continue;
    let j = colon + 1;
    if (j >= len || !isNameStart(xmp.charCodeAt(j))) continue;
    // The name, then white space, `=`, white space: each run ends before the next colon, so no character is read
    // here for two colons.
    j += 1;
    while (j < len && isNameChar(xmp.charCodeAt(j))) {
      j += 1;
      if (++work >= mark) {
        mark = work + STRETCH;
        checkpoint();
        yield;
      }
    }
    const nameEnd = j;
    while (j < len && isJsSpace(xmp.charCodeAt(j))) {
      j += 1;
      if (++work >= mark) {
        mark = work + STRETCH;
        checkpoint();
        yield;
      }
    }
    if (xmp.charCodeAt(j) !== 0x3d) continue;
    j += 1;
    while (j < len && isJsSpace(xmp.charCodeAt(j))) {
      j += 1;
      if (++work >= mark) {
        mark = work + STRETCH;
        checkpoint();
        yield;
      }
    }
    if (!isQuote(xmp.charCodeAt(j)) || !xmp.startsWith(namespace, j + 1) || !isQuote(xmp.charCodeAt(j + 1 + namespace.length))) continue;
    const p = xmp.slice(colon + 1, nameEnd);
    if (!seen.has(p)) {
      seen.add(p);
      yield* trie.add(p, order.length, checkpoint);
      order.push(p);
    }
    // The look-up, and the insertion into the trie: each in proportion to the prefix.
    work += p.length;
  }
}

/** For every prefix, the first value of each field in the attribute form and in the element form. */
interface Fields {
  attribute: Record<(typeof NAMES)[number], (string | undefined)[]>;
  element: Record<(typeof NAMES)[number], (string | undefined)[]>;
}

function* readFields(xmp: string, prefixes: string[], trie: ReversedTrie, checkpoint: () => void): Generator<void, Fields, void> {
  const fields: Fields = { attribute: { part: [], conformance: [] }, element: { part: [], conformance: [] } };
  const len = xmp.length;
  let work = 0;
  let mark = STRETCH;
  /** The prefixes the text ends with before the current colon, and their lengths. */
  const found: number[] = [];
  const lengths: number[] = [];
  let i = 0;
  for (;;) {
    // The next colon, counted as in readPrefixes.
    const k = nextColon(xmp, i);
    work += k - i + 1;
    i = k;
    if (work >= mark) {
      mark = work + STRETCH;
      checkpoint();
      yield;
    }
    if (i >= len) return fields;
    const colon = i;
    i += 1;
    const name = xmp.startsWith('part', colon + 1) ? NAMES[0] : xmp.startsWith('conformance', colon + 1) ? NAMES[1] : undefined;
    if (name === undefined) continue;
    const afterName = colon + 1 + name.length;

    // Walk back from the colon through the trie: every node where a prefix ends is a prefix the text ends with
    // here. The walk stays within the run of name characters before the colon, which no other colon's walk reads.
    found.length = 0;
    lengths.length = 0;
    let node = 0;
    let d = 0;
    for (;;) {
      if (trie.ends[node] >= 0) {
        found.push(trie.ends[node]);
        lengths.push(d);
      }
      if (colon - 1 - d < 0) break;
      const next = trie.child(node, xmp.charCodeAt(colon - 1 - d));
      if (next < 0) break;
      const to = trie.depthOf(next);
      let k = d + 1;
      while (k < to && colon - 1 - k >= 0 && xmp.charCodeAt(colon - 1 - k) === trie.charAt(next, k)) {
        k += 1;
        if (++work >= mark) {
          mark = work + STRETCH;
          checkpoint();
          yield;
        }
      }
      if (k < to) break;
      node = next;
      d = to;
      if (++work >= mark) {
        mark = work + STRETCH;
        checkpoint();
        yield;
      }
    }
    if (found.length === 0) continue;

    // The attribute form: white space, `=`, white space, a quote, then the value up to the first quote; a `<` or the
    // end of the text first is no match. Two attribute values read never overlap (each one starts after a quote and
    // ends at the next), and the white space runs hold no colon.
    let j = afterName;
    let attribute: string | undefined;
    while (j < len && isJsSpace(xmp.charCodeAt(j))) {
      j += 1;
      if (++work >= mark) {
        mark = work + STRETCH;
        checkpoint();
        yield;
      }
    }
    if (xmp.charCodeAt(j) === 0x3d) {
      j += 1;
      while (j < len && isJsSpace(xmp.charCodeAt(j))) {
        j += 1;
        if (++work >= mark) {
          mark = work + STRETCH;
          checkpoint();
          yield;
        }
      }
      if (isQuote(xmp.charCodeAt(j))) {
        j += 1;
        let first = -1;
        let last = -1;
        for (; j < len; j += 1) {
          const c = xmp.charCodeAt(j);
          if (isQuote(c) || c === 0x3c) break;
          if (!isJsSpace(c)) {
            if (first < 0) first = j;
            last = j;
          }
          if (++work >= mark) {
            mark = work + STRETCH;
            checkpoint();
            yield;
          }
        }
        if (j < len && isQuote(xmp.charCodeAt(j))) attribute = first < 0 ? '' : xmp.slice(first, last + 1);
      }
    }
    if (attribute !== undefined) {
      const values = fields.attribute[name];
      for (const k of found) if (values[k] === undefined) values[k] = attribute;
    }

    // The element form needs `<` right before the prefix and `>` right after the name: only the prefix the whole
    // run of name characters spells can have it. Such elements start with `<` and their values hold none, so two
    // values read never overlap.
    if (xmp.charCodeAt(afterName) !== 0x3e) continue;
    let owner = -1;
    for (let f = 0; f < found.length; f += 1) {
      if (colon - 1 - lengths[f] >= 0 && xmp.charCodeAt(colon - 1 - lengths[f]) === 0x3c) owner = found[f];
    }
    if (owner < 0 || fields.element[name][owner] !== undefined) continue;
    let e = afterName + 1;
    let first = -1;
    let last = -1;
    for (; e < len; e += 1) {
      const c = xmp.charCodeAt(e);
      if (c === 0x3c) break;
      if (!isJsSpace(c)) {
        if (first < 0) first = e;
        last = e;
      }
      if (++work >= mark) {
        mark = work + STRETCH;
        checkpoint();
        yield;
      }
    }
    // The end tag names the same prefix: as long as the prefix, which the walk above already read once.
    if (e < len && xmp.startsWith(`</${prefixes[owner]}:${name}>`, e)) fields.element[name][owner] = first < 0 ? '' : xmp.slice(first, last + 1);
  }
}

/**
 * The PDF/A part and conformance an XMP packet declares (any prefix bound to the pdfaid namespace). `checkpoint`
 * (the time limit and the abort) is called before every yield.
 */
export function* pdfaClaim(xmp: string, checkpoint: () => void): Generator<void, Inspection['pdfa'], void> {
  const { order: prefixes, trie } = yield* readPrefixes(xmp, NAMESPACE, checkpoint);
  if (prefixes.length === 0) return null;
  const fields = yield* readFields(xmp, prefixes, trie, checkpoint);
  const field = (k: number, name: (typeof NAMES)[number]): string | undefined => fields.attribute[name][k] ?? fields.element[name][k];
  for (let k = 0; k < prefixes.length; k += 1) {
    const part = field(k, 'part');
    if (part === undefined) continue;
    if (part.length !== 1 || !/^[1-4]$/.test(part)) return null;
    const c = field(k, 'conformance');
    if (c === undefined || c === '') return { part: Number(part) as 1 | 2 | 3 | 4, conformance: null };
    // Three or more UTF-16 units are two or more code points, which upper-case to two or more: never one letter.
    if (c.length > 2) return null;
    const upper = c.toUpperCase();
    if (!/^[ABUFE]$/.test(upper)) return null;
    return { part: Number(part) as 1 | 2 | 3 | 4, conformance: upper as 'A' | 'B' | 'U' | 'F' | 'E' };
  }
  return null;
}

/**
 * The PDF/UA part an XMP packet declares (`pdfuaid:part`, any prefix bound to the PDF/UA identification namespace),
 * read by the rule of `pdfaClaim`: the first prefix with a `part` decides, and a part of one digit from 1 to 9 is a
 * claim. `checkpoint` is called before every yield.
 */
export function* pdfuaClaim(xmp: string, checkpoint: () => void): Generator<void, number | null, void> {
  const { order: prefixes, trie } = yield* readPrefixes(xmp, UA_NAMESPACE, checkpoint);
  if (prefixes.length === 0) return null;
  const fields = yield* readFields(xmp, prefixes, trie, checkpoint);
  for (let k = 0; k < prefixes.length; k += 1) {
    const part = fields.attribute.part[k] ?? fields.element.part[k];
    if (part === undefined) continue;
    return /^[1-9]$/.test(part) ? Number(part) : null;
  }
  return null;
}
