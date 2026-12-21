// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `readPageImage`: whether a page is exactly one full-page DCT image, optionally with one stencil mask painted
// over it, and where the image's stored bytes are. The accepted form is a whitelist: everything else is a
// refusal by name, and the checks run in one fixed order, so a file always gets the same answer (the first rule
// it breaks). The page's content is read by a strict scanner of its own, within fixed caps, never by the object
// parser (which is lenient on purpose); the image and the mask are never decoded.

import { inflateSync } from 'node:zlib';
import { countActive } from './active.ts';
import { findCatalog, readPages, readStructure, surveyDefinitions, type PageNode } from './document.ts';
import { damaged, limitError } from './errors.ts';
import type { PageImageSnapshot } from './options.ts';
import type { Definition, Reader } from './reader.ts';
import type { PageImage, PageImageDetail, PageImageMaskFilter, PageImageRefusal, PageSize } from './types.ts';
import { isName, PdfDict, PdfName, PdfRef, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

// ---- the accepted form ----

/** The caps of the form. They are fixed: no option changes them. */
export const PAGE_IMAGE_CAPS: Readonly<{
  contentStreams: number;
  encodedContentBytes: number;
  decodedContentBytes: number;
  operators: number;
  nesting: number;
  side: number;
  pixels: number;
}> = Object.freeze({
  /** Content streams a page may have. */
  contentStreams: 16,
  /** Bytes of the content streams as stored, all together. */
  encodedContentBytes: 262_144,
  /** Bytes of the content streams after decoding, all together. */
  decodedContentBytes: 65_536,
  /** Operators in the content. */
  operators: 64,
  /** How deep `q` may nest. */
  nesting: 8,
  /** The most pixels on one side of the image. */
  side: 20_000,
  /** The most pixels of the image. */
  pixels: 40_000_000,
});

/** The longest number and the longest name the content may hold, in characters. */
const MAX_NUMBER = 32;
const MAX_NAME = 127;
/** How far an edge of the image, or of the crop box, may be from the media box's, in points. */
const EDGE = 1;
/** Rounding slack for "the clip contains the image": far below anything a file can mean. */
const SLACK = 1e-6;
/**
 * The page: no number of the media box or the crop box beyond BOX_REACH either way, and no side of the media box
 * or of what is shown of it shorter than LEAST_SIDE or longer than BOX_REACH (the page sizes of ISO 32000-1,
 * annex C). Inside them a reader's bitmap of the page at one pixel a point can be made, and an image within 1 pt
 * of the edges is at least 1 pt wide and high, which no reader drops as empty.
 */
const BOX_REACH = 14_400;
const LEAST_SIDE = 3;
/**
 * The matrices of the content: no number of a `cm` or of a clip rectangle beyond REACH either way, and after
 * every `cm` a scale between 1/REACH and REACH and a move within REACH. Readers round a written number and a
 * product in their own ways, a few parts in 10^15 apart; within these bounds, and without a turn or a skew on
 * the way, the place of the image differs between them by far less than SLACK.
 */
const REACH = 100_000;
/**
 * The header of the JPEG: its scan header begins within the first FRAME_BYTES bytes of the data, after at most
 * FRAME_SEGMENTS segments. Nothing of the JPEG beyond that is read. (In real scans it begins within the first
 * 757 bytes, after 3 to 7 segments.)
 */
const FRAME_SEGMENTS = 64;
const FRAME_BYTES = 65_536;
/** Content bytes scanned between two checks of the time limit and the abort, each followed by a turn. */
const SCAN_STEP = 4096;

const PAGE_KEYS = new Set([
  'Type', 'Parent', 'Resources', 'Contents', 'MediaBox', 'CropBox', 'Rotate', 'Thumb', 'BleedBox', 'TrimBox', 'ArtBox', 'Group', 'StructParents', 'Tabs',
  'Metadata', 'PieceInfo', 'LastModified', 'ID', 'PZ', 'B', 'Dur', 'Trans', 'Annots', 'UserUnit',
]);
/** The keys of an ICC profile's stream dictionary. */
const PROFILE_KEYS = new Set(['N', 'Length', 'Filter', 'Alternate']);
const IMAGE_KEYS = new Set(['Type', 'Subtype', 'Width', 'Height', 'BitsPerComponent', 'ColorSpace', 'Filter', 'DecodeParms', 'Length', 'Interpolate', 'Intent', 'Name', 'Metadata']);
const MASK_KEYS = new Set(['Type', 'Subtype', 'Width', 'Height', 'BitsPerComponent', 'ImageMask', 'Filter', 'DecodeParms', 'Length', 'Interpolate', 'Intent', 'Name', 'Metadata']);
const MASK_FILTERS = new Set(['ASCIIHexDecode', 'ASCII85Decode', 'LZWDecode', 'FlateDecode', 'RunLengthDecode', 'CCITTFaxDecode', 'JBIG2Decode', 'DCTDecode', 'JPXDecode']);
/** The parameters a mask's /CCITTFaxDecode may have: whole numbers from the first value up to the side cap, and switches. */
const FAX_NUMBERS = new Map([['K', -1], ['Columns', 1], ['Rows', 0]]);
const FAX_SWITCHES = new Set(['BlackIs1', 'EndOfLine', 'EncodedByteAlign', 'EndOfBlock']);
/** The two switches that may only say their default. */
const FAX_SWITCH_HELD = new Map([['EndOfLine', false], ['EndOfBlock', true]]);
/** /Columns when the parameters do not say it. */
const FAX_COLUMNS = 1728;
/** The image filters a refusal names; any other is `'other'`. */
const NAMED_FILTERS = new Set(['JBIG2Decode', 'JPXDecode', 'CCITTFaxDecode', 'FlateDecode', 'LZWDecode', 'RunLengthDecode']);
const INTENTS = new Set(['AbsoluteColorimetric', 'RelativeColorimetric', 'Saturation', 'Perceptual']);
/** Stream dictionary entries that say the data is elsewhere or needs parameters: never on accepted content. */
const CONTENT_REFUSED_KEYS = ['DecodeParms', 'DP', 'F', 'FFilter', 'FDecodeParms'];
/** The keys a page inherits from the nodes above it. */
const INHERITED = ['MediaBox', 'CropBox', 'Rotate', 'Resources'] as const;

type Operator = 'q' | 'Q' | 'cm' | 'Do' | 're' | 'W' | 'n' | 'ri' | 'g';
const OPERATORS = new Set<string>(['q', 'Q', 'cm', 'Do', 're', 'W', 'n', 'ri', 'g']);
const TEXT_OPERATORS = new Set(['BT', 'ET', 'Tc', 'Tw', 'Tz', 'TL', 'Tf', 'Tr', 'Ts', 'Td', 'TD', 'Tm', 'T*', 'Tj', 'TJ', "'", '"', 'd0', 'd1']);
const INLINE_IMAGE_OPERATORS = new Set(['BI', 'ID', 'EI']);
const PAINT_OPERATORS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'm', 'l', 'c', 'v', 'y', 'h']);
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

// Byte classes of the content scanner. White space is SP, HT, LF, CR, FF and NUL; VT is not (readers differ on
// it), so it is a byte outside the form.
const WHITE = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) WHITE[c] = 1;
const DELIMITER = new Uint8Array(256);
for (const c of [0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]) DELIMITER[c] = 1;
/** A byte a word is made of. */
const REGULAR = new Uint8Array(256);
for (let c = 0; c < 256; c += 1) REGULAR[c] = WHITE[c] === 0 && DELIMITER[c] === 0 && c !== 0x0b ? 1 : 0;
/** A byte a name may hold: letters, digits, `.`, `_` and `-` (no `#` escape). */
const NAME_BYTE = new Uint8Array(256);
for (let c = 0; c < 256; c += 1) {
  NAME_BYTE[c] = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2e || c === 0x5f || c === 0x2d ? 1 : 0;
}

// ---- refusals ----

/** A refusal on its way out of the checks: thrown where a rule is broken, turned into the result at the top. */
class Refused {
  readonly reason: PageImageRefusal;
  readonly detail: PageImageDetail | undefined;
  constructor(reason: PageImageRefusal, detail?: PageImageDetail) {
    this.reason = reason;
    this.detail = detail;
  }
}

const refuse = (reason: PageImageRefusal, detail?: PageImageDetail): never => {
  throw new Refused(reason, detail);
};

const refusal = (pageIndex: number, reason: PageImageRefusal, detail?: PageImageDetail): PageImage =>
  detail === undefined ? { ok: false, pageIndex, reason } : { ok: false, pageIndex, reason, detail };

// ---- the content scanner ----

type Token =
  | { k: 'number'; v: number }
  | { k: 'name'; v: string }
  | { k: 'operator'; v: Operator }
  /** A token outside the form, classed: nothing after it is read. */
  | { k: 'outside'; detail: 'text' | 'images' | 'paint' | 'operators' }
  /** White space or a comment that goes on: the scanner stopped so that the caller can check the time. */
  | { k: 'gap' }
  | { k: 'end' };

const GAP: Token = { k: 'gap' };
const END: Token = { k: 'end' };
const OUTSIDE: Token = { k: 'outside', detail: 'operators' };

const text = (d: Uint8Array, from: number, to: number): string => Buffer.from(d.buffer, d.byteOffset + from, to - from).toString('latin1');

/**
 * The tokens of one content stream, one at a time. Strict: comments, white space, numbers written as
 * `[+-]digits[.digits]`, names of plain characters and words; a string, an array, a dictionary or any other byte
 * is a token outside the form. No call looks at more than `SCAN_STEP` bytes of white space and comments, and
 * none reads past the token it returns. A comment must end, with an end of line, in the stream it began in,
 * unless that is the last stream: a reader that joins the streams reads on in the next as part of the comment,
 * one that reads them apart does not, so a comment left open there is a token outside the form.
 */
export class ContentScanner {
  private readonly data: Uint8Array;
  /** Where the next token is looked for. */
  at = 0;
  private comment = false;
  /** Whether this is the last content stream of the page. */
  private readonly last: boolean;

  constructor(data: Uint8Array, last: boolean) {
    this.data = data;
    this.last = last;
  }

  next(): Token {
    const d = this.data;
    let i = this.at;
    const stop = i + SCAN_STEP;
    for (;;) {
      if (i >= d.length) {
        this.at = i;
        return this.comment && !this.last ? OUTSIDE : END;
      }
      if (i >= stop) {
        this.at = i;
        return GAP;
      }
      const c = d[i];
      if (this.comment) {
        if (c === 0x0a || c === 0x0d) this.comment = false;
      } else if (c === 0x25) {
        this.comment = true;
      } else if (WHITE[c] === 0) {
        break;
      }
      i += 1;
    }
    const c = d[i];
    if (c === 0x2f) {
      // A name: at most MAX_NAME plain characters, ended by white space, a delimiter or the end.
      const start = i + 1;
      const limit = Math.min(d.length, start + MAX_NAME + 1);
      let j = start;
      while (j < limit && NAME_BYTE[d[j]] === 1) j += 1;
      this.at = j;
      if (j === start || j - start > MAX_NAME || (j < d.length && REGULAR[d[j]] === 1)) return OUTSIDE;
      return { k: 'name', v: text(d, start, j) };
    }
    // A delimiter that begins a string, an array or a dictionary, or a byte no token begins with.
    if (REGULAR[c] === 0) {
      this.at = i + 1;
      return OUTSIDE;
    }
    // A word: a number or an operator. No word of the form is longer than MAX_NUMBER characters.
    const limit = Math.min(d.length, i + MAX_NUMBER + 1);
    let j = i;
    while (j < limit && REGULAR[d[j]] === 1) j += 1;
    this.at = j;
    if (j - i > MAX_NUMBER) return OUTSIDE;
    const word = text(d, i, j);
    if (OPERATORS.has(word)) return { k: 'operator', v: word as Operator };
    if (TEXT_OPERATORS.has(word)) return { k: 'outside', detail: 'text' };
    if (INLINE_IMAGE_OPERATORS.has(word)) return { k: 'outside', detail: 'images' };
    if (PAINT_OPERATORS.has(word)) return { k: 'outside', detail: 'paint' };
    if (NUMBER.test(word)) return { k: 'number', v: Number(word) };
    return OUTSIDE;
  }
}

// ---- geometry ----

/** A rectangle as x0, y0, x1, y1 with x0 <= x1 and y0 <= y1. */
type Rect = [number, number, number, number];
/** A matrix as the six numbers of `cm`. */
type Matrix = [number, number, number, number, number, number];

const rect = (xa: number, ya: number, xb: number, yb: number): Rect => [Math.min(xa, xb), Math.min(ya, yb), Math.max(xa, xb), Math.max(ya, yb)];
const near = (a: Rect, b: Rect): boolean => Math.abs(a[0] - b[0]) <= EDGE && Math.abs(a[1] - b[1]) <= EDGE && Math.abs(a[2] - b[2]) <= EDGE && Math.abs(a[3] - b[3]) <= EDGE;

/**
 * A JBIG2 stream names the size of its page in its first segment. One reader gives the bytes of that page, cut
 * into rows of the mask's /Width, another decodes to the mask's size: so the stream begins with its page
 * information segment (type 48, no referred segments, page 1, 19 bytes of data), and that says the mask's size.
 * The segments after it are not read.
 */
function pageInformationSays(data: Uint8Array, width: number, height: number): boolean {
  const u32 = (at: number): number => ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0;
  return data.length >= 30 && data[4] === 48 && data[5] === 0 && data[6] === 1 && u32(7) === 19 && u32(11) === width && u32(15) === height;
}
const contains = (outer: Rect, inner: Rect): boolean => outer[0] <= inner[0] + SLACK && outer[1] <= inner[1] + SLACK && outer[2] >= inner[2] - SLACK && outer[3] >= inner[3] - SLACK;
/** `m` applied before `n` (what `cm` does to the matrix in force). */
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

/** Whether `outer` holds `inner` on every edge, as written (no slack). */
const within = (outer: Rect, inner: Rect): boolean => inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
/** Whether the sides of `r` are sides a page may have. */
const sized = (r: Rect): boolean => r[2] - r[0] >= LEAST_SIDE && r[3] - r[1] >= LEAST_SIDE && r[2] - r[0] <= BOX_REACH && r[3] - r[1] <= BOX_REACH;
const reach = (x: number): boolean => Math.abs(x) <= REACH;
const scale = (x: number): boolean => Math.abs(x) <= REACH && Math.abs(x) >= 1 / REACH;
/**
 * Whether `cm` with the numbers `m` leaves a matrix pdf.js and poppler hold alike: `m` a scale and a move within
 * REACH, and `ctm`, the matrix in force after it, a scale and a move within the bounds of REACH.
 */
const steady = (m: Matrix, ctm: Matrix): boolean =>
  m[1] === 0 && m[2] === 0 && reach(m[0]) && reach(m[3]) && reach(m[4]) && reach(m[5]) && scale(ctm[0]) && scale(ctm[3]) && reach(ctm[4]) && reach(ctm[5]);

interface GraphicsState {
  ctm: Matrix;
  /**
   * The matrix in force came through a `cm` that was not steady (a turn or a skew, also one undone later, or a
   * number out of bounds): where it puts things is not the same for pdf.js and poppler.
   */
  loose: boolean;
  /** The intersection of every clip in force, in default user space; null for none. */
  clip: Rect | null;
  /** A clip in force was set under a loose matrix, or by a rectangle with a number out of bounds. */
  clipTurned: boolean;
}

/**
 * What is painted at `placed` is not shown whole and alike by every reader: a clip in force cuts it, or one was
 * set where readers do not agree on its place.
 */
const cut = (state: GraphicsState, placed: Rect): boolean => state.clipTurned || (state.clip !== null && !contains(state.clip, placed));

// ---- reading objects with one reading ----

const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 0x30 && c <= 0x39;
const isStream = (v: PdfValue | undefined): v is PdfDict => v instanceof PdfDict && v.stream !== undefined;

/**
 * Whether the object of definition `d` is a whole number written in digits with an optional sign, in the one
 * plain form: `num gen obj`, white space, the number, white space.
 */
export function wholeObject(reader: Reader, d: Definition): boolean {
  if (d.container) return d.digits === true;
  const b = reader.bytes;
  let i = d.offset;
  const digits = (most: number): boolean => {
    const start = i;
    while (i - start < most && isDigit(b[i])) i += 1;
    return i > start && !isDigit(b[i]);
  };
  const space = (): boolean => {
    const start = i;
    while (i - start < 8 && (b[i] === 0x20 || b[i] === 0x0a || b[i] === 0x0d)) i += 1;
    return i > start;
  };
  if (!digits(10) || !space() || !digits(5) || !space()) return false;
  if (b[i] !== 0x6f || b[i + 1] !== 0x62 || b[i + 2] !== 0x6a) return false;
  i += 3;
  if (!space()) return false;
  if (b[i] === 0x2b || b[i] === 0x2d) i += 1;
  return digits(20) && (b[i] === 0x20 || b[i] === 0x0a || b[i] === 0x0d);
}

/** What the reading keeps of the one image. */
interface ImageFound {
  width: number;
  height: number;
  components: 1 | 3;
  colorSpace: 'DeviceGray' | 'DeviceRGB' | 'ICCBased';
  data: Uint8Array;
}

/**
 * The checks of one page, from the objects on the way to it to the end of its content. Every object it reads
 * through a reference must have exactly one reading (`read`); the first rule broken is thrown as `Refused`.
 */
export class PageReading {
  private readonly reader: Reader;
  private readonly work: Work;
  private readonly leaf: PageNode;
  /** The objects found to have one reading. */
  private readonly single = new Set<number>();
  /** The data of each stream read, cut to its /Length. */
  private readonly extents = new Map<PdfDict, Uint8Array>();
  private steps = 0;

  constructor(reader: Reader, leaf: PageNode) {
    this.reader = reader;
    this.work = reader.work;
    this.leaf = leaf;
  }

  /** One more step of a loop over something as large as the input allows: true when it is time for a turn. */
  private due(): boolean {
    this.steps += 1;
    if ((this.steps & 1023) !== 0) return false;
    this.work.checkpoint();
    return true;
  }

  // ---- one reading ----

  /**
   * The definition reference `ref` leads to, when it is the only reading of that object: the one definition of
   * its number, listed in use by the cross-reference chain under the generation the reference gives, read
   * without anything a reader could read otherwise (a repeated key among it).
   */
  private definition(ref: PdfRef): Definition {
    const { reader } = this;
    const d = reader.inForce(ref.num);
    if (!d || d.gen !== ref.gen) return refuse('NOT_SINGLE_READING');
    if (this.single.has(ref.num)) return d;
    this.oneReading(d);
    if (d.container) {
      // An object in an object stream: the stream that holds it has one reading too.
      const holder = d.container;
      if (reader.inForce(holder.num) !== holder) return refuse('NOT_SINGLE_READING');
      this.oneReading(holder);
    }
    this.single.add(ref.num);
    return d;
  }

  private oneReading(d: Definition): void {
    const { reader } = this;
    let primary = 0;
    // (Every further definition was counted as shadowed or hidden, and the file refused, before any object is
    // read here: what is left are the further readings of this one definition, a handful.)
    for (const other of reader.definitionsOf(d.num)) if (!other.alternateOf) primary += 1;
    if (primary !== 1 || d.alternateOf || d.undecodable || d.irregular) refuse('NOT_SINGLE_READING');
    if (!reader.listedInForce(d.num) || reader.entryGeneration(d.num) !== d.gen) refuse('NOT_SINGLE_READING');
  }

  /** `definition`, and for a stream the extent of its data: what /Length says, or that and one end of line. */
  private read(ref: PdfRef): Definition {
    const d = this.definition(ref);
    const dict = d.value;
    if (isStream(dict) && !this.extents.has(dict)) this.extents.set(dict, this.extent(dict));
    return d;
  }

  private extent(dict: PdfDict): Uint8Array {
    const declared = dict.get('Length');
    let length: number;
    if (typeof declared === 'number') {
      if (dict.reals?.includes('Length')) return refuse('NOT_SINGLE_READING');
      length = declared;
    } else if (declared instanceof PdfRef) {
      const holder = this.definition(declared);
      if (typeof holder.value !== 'number' || !wholeObject(this.reader, holder)) return refuse('NOT_SINGLE_READING');
      length = holder.value;
    } else {
      return refuse('NOT_SINGLE_READING');
    }
    const { data } = dict.stream!;
    if (!Number.isSafeInteger(length) || length < 0 || length > data.length) return refuse('NOT_SINGLE_READING');
    // The data in force may hold the end of line before `endstream` (when /Length is a reference); more than
    // that, or anything else, is data whose extent readers find differently.
    const rest = data.length - length;
    const endOfLine = (rest === 1 && (data[length] === 0x0a || data[length] === 0x0d)) || (rest === 2 && data[length] === 0x0d && data[length + 1] === 0x0a);
    if (rest !== 0 && !endOfLine) return refuse('NOT_SINGLE_READING');
    return rest === 0 ? data : data.subarray(0, length);
  }

  /** `v` with every reference followed through `read`; `holder` is the last definition on the way. */
  private follow(v: PdfValue | undefined): { value: PdfValue; holder: Definition | undefined } {
    let value: PdfValue = v ?? null;
    let holder: Definition | undefined;
    for (let hops = 0; value instanceof PdfRef; hops += 1) {
      if (hops >= this.work.limits.maxDepth) return refuse('NOT_SINGLE_READING');
      holder = this.read(value);
      value = holder.value;
    }
    return { value, holder };
  }

  /** The whole number `dict` has at `key`, written in digits (directly, or in the object a reference leads to). */
  private integer(dict: PdfDict, key: string): number | undefined {
    const written = dict.get(key);
    if (written instanceof PdfRef) {
      const { value, holder } = this.follow(written);
      return typeof value === 'number' && Number.isSafeInteger(value) && holder !== undefined && wholeObject(this.reader, holder) ? value : undefined;
    }
    return this.directInteger(dict, key);
  }

  /** The whole number written at `key` in `dict` itself, in digits. */
  private directInteger(dict: PdfDict, key: string): number | undefined {
    const written = dict.get(key);
    return typeof written === 'number' && Number.isSafeInteger(written) && !dict.reals?.includes(key) ? written : undefined;
  }

  /** A box: an array of exactly four numbers, none beyond BOX_REACH, as a rectangle. */
  private box(v: PdfValue | undefined): Rect | null {
    const list = this.follow(v).value;
    if (!Array.isArray(list) || list.length !== 4) return null;
    const n: number[] = [];
    for (const x of list) {
      const number = this.follow(x).value;
      if (typeof number !== 'number' || !(Math.abs(number) <= BOX_REACH)) return null;
      n.push(number);
    }
    return rect(n[0], n[1], n[2], n[3]);
  }

  // ---- the checks ----

  /**
   * The objects on the way to the page: the catalog, then the page tree nodes from the page up to the root.
   * Returns, for each key a page inherits, the dictionary nearest the page that has it.
   */
  *way(): Generator<void, Map<string, PdfDict>, void> {
    const { reader } = this;
    const root = reader.trailer.Root;
    if (!(root instanceof PdfRef) || !(this.follow(root).value instanceof PdfDict)) return refuse('NOT_SINGLE_READING');
    const nearest = new Map<string, PdfDict>();
    for (let n: PageNode | undefined = this.leaf; n; n = n.up) {
      if (this.due()) yield;
      // The reference that led to the node, and the one to its /Kids, are followed again, each object checked.
      if (this.follow(n.via).value !== n.node) return refuse('NOT_SINGLE_READING');
      if (n !== this.leaf) this.follow(n.node.get('Kids'));
      // Readers inherit through /Parent, the walk came through /Kids: both must be the same way. Each node
      // names, by a reference, the node it was reached from, and the root names none.
      const parent = n.node.get('Parent');
      if (n.up ? !(parent instanceof PdfRef) || this.follow(parent).value !== n.up.node : n.node.has('Parent')) return refuse('NOT_SINGLE_READING');
      for (const key of INHERITED) if (!nearest.has(key) && n.node.has(key)) nearest.set(key, n.node);
    }
    return nearest;
  }

  /**
   * The page dictionary and its boxes. Returns the rotation, the media box and the view: what a reader shows of
   * the page, the crop box where the page has one (it lies in the media box), else the media box.
   */
  private page(nearest: Map<string, PdfDict>): { rotate: PageSize['rotate']; media: Rect; view: Rect } {
    const page = this.leaf.node;
    // (A short loop whatever the file holds: a key outside the list ends it, and a dictionary that repeats a key
    // was refused when it was read, so it runs no further than the list is long. The same for the keys of the
    // image and of the mask.)
    for (const [key] of page.entries) if (!PAGE_KEYS.has(key)) return refuse('OTHER_CONTENT', 'page-keys');
    if (page.has('Annots')) {
      const annotations = this.follow(page.get('Annots')).value;
      if (!Array.isArray(annotations) || annotations.length !== 0) return refuse('OTHER_CONTENT', 'annotations');
    }
    let rotate: PageSize['rotate'] = 0;
    const turned = nearest.get('Rotate');
    if (turned) {
      // Quarter turns, at most one whole turn either way: a number pdf.js and poppler hold alike, whatever they hold numbers in.
      const r = this.integer(turned, 'Rotate');
      if (r === undefined || r % 90 !== 0 || r < -360 || r > 360) return refuse('OTHER_CONTENT', 'page-keys');
      rotate = (((r % 360) + 360) % 360) as PageSize['rotate'];
    }
    if (page.has('UserUnit') && this.follow(page.get('UserUnit')).value !== 1) return refuse('OTHER_CONTENT', 'page-keys');
    // (A box without width or height is no box to readers: they fall back to a default page.)
    const media = this.box(nearest.get('MediaBox')?.get('MediaBox'));
    if (!media || !sized(media)) return refuse('OTHER_CONTENT', 'page-keys');
    let view = media;
    const cropped = nearest.get('CropBox');
    if (cropped) {
      // Readers show the crop box where it lies in the media box. For one that reaches beyond it they differ (the
      // part the two share, or the whole media box on that axis), and for one without width or height (the media
      // box, or nothing): so it lies within the media box on every edge, no more than 1 pt from it, and is a page.
      const crop = this.box(cropped.get('CropBox'));
      if (!crop || !within(media, crop) || !near(crop, media) || !sized(crop)) return refuse('NOT_WHOLE_PAGE', 'crop-box');
      view = crop;
    }
    return { rotate, media, view };
  }

  /** The page's resources, once `xobjects` has read them. */
  private resources: PdfDict | undefined;

  /**
   * The XObjects the page's resources name, or undefined for none. Resources, or XObjects, that are there but
   * are no dictionary have no single reading: one reader takes them for empty, another goes on to the node above.
   */
  private xobjects(nearest: Map<string, PdfDict>): PdfDict | undefined {
    const holder = nearest.get('Resources');
    if (!holder) return undefined;
    const resources = this.follow(holder.get('Resources')).value;
    if (!(resources instanceof PdfDict) || resources.stream) return refuse('NOT_SINGLE_READING');
    this.resources = resources;
    if (!resources.has('XObject')) return undefined;
    const named = this.follow(resources.get('XObject')).value;
    if (!(named instanceof PdfDict) || named.stream) return refuse('NOT_SINGLE_READING');
    return named;
  }

  /** The content streams, decoded, in order: at most 16, within the caps on their bytes. */
  private contents(): Uint8Array[] {
    const written = this.leaf.node.get('Contents');
    if (written === undefined || written === null) return refuse('NO_IMAGE');
    let items: PdfValue[];
    if (written instanceof PdfRef) {
      const value = this.read(written).value;
      if (isStream(value)) items = [written];
      else if (Array.isArray(value)) items = value;
      else return refuse('NO_IMAGE');
    } else if (Array.isArray(written)) {
      items = written;
    } else {
      return refuse('NO_IMAGE');
    }
    if (items.length > PAGE_IMAGE_CAPS.contentStreams) return refuse('OTHER_CONTENT', 'content-limits');
    const parts: Uint8Array[] = [];
    let others = 0;
    let encoded = 0;
    let decoded = 0;
    for (const item of items) {
      const dict = item instanceof PdfRef ? this.read(item).value : null;
      if (!isStream(dict)) {
        // An array that holds streams and something else: readers skip the entry, or give up on the page.
        if (parts.length > 0) return refuse('NOT_SINGLE_READING');
        others += 1;
        continue;
      }
      if (others > 0) return refuse('NOT_SINGLE_READING');
      // No filter, or exactly one /FlateDecode without parameters: every other filter or chain is refused.
      if (CONTENT_REFUSED_KEYS.some((key) => dict.has(key))) return refuse('OTHER_CONTENT', 'content-filter');
      const filter = this.follow(dict.get('Filter')).value;
      let flate: boolean;
      if (filter === null || (Array.isArray(filter) && filter.length === 0)) flate = false;
      else if (isName(filter, 'FlateDecode') || (Array.isArray(filter) && filter.length === 1 && isName(filter[0], 'FlateDecode'))) flate = true;
      else return refuse('OTHER_CONTENT', 'content-filter');
      const stored = this.extents.get(dict)!;
      encoded += stored.length;
      if (encoded > PAGE_IMAGE_CAPS.encodedContentBytes) return refuse('OTHER_CONTENT', 'content-limits');
      const data = flate ? this.inflate(stored, PAGE_IMAGE_CAPS.decodedContentBytes - decoded) : stored;
      decoded += data.length;
      if (decoded > PAGE_IMAGE_CAPS.decodedContentBytes) return refuse('OTHER_CONTENT', 'content-limits');
      parts.push(data);
    }
    if (parts.length === 0) return refuse('NO_IMAGE');
    return parts;
  }

  /**
   * Exactly one whole zlib stream (and at most one end of line after it), inflated into at most `room` bytes (what the cap on the decoded content leaves), and
   * within the limits of the call. The input is bounded by the cap on the stored content.
   */
  private inflate(data: Uint8Array, room: number): Uint8Array {
    const budget = this.work.inflateRoom();
    const most = Math.min(room, budget.room);
    const over = (): never => {
      if (budget.room < room) throw limitError(budget.limit, this.work.limits[budget.limit], 'a stream decompresses to too many bytes');
      return refuse('OTHER_CONTENT', 'content-limits');
    };
    let out: Buffer;
    let read: number;
    try {
      const inflated = inflateSync(data, { maxOutputLength: Math.max(1, most), info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      out = inflated.buffer;
      read = inflated.engine.bytesWritten;
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) return over();
      throw damaged('compressed data');
    }
    if (out.length > most) return over();
    // Exactly one whole zlib stream, and after it at most the one end of line (CR, LF or CR LF) a /Length takes
    // in when it counts the line end before `endstream`. Any other byte after the stream is data readers treat
    // differently (some stop at the end of the stream, some go on, some give up on it).
    const rest = data.length - read;
    const endOfLine = (rest === 1 && (data[read] === 0x0a || data[read] === 0x0d)) || (rest === 2 && data[read] === 0x0d && data[read + 1] === 0x0a);
    if (rest !== 0 && !endOfLine) throw damaged('compressed data');
    this.work.inflate(out.length);
    return out;
  }

  /** The image's filter: exactly one /DCTDecode, as a name or a one-element array. */
  private *imageFilter(dict: PdfDict): Generator<void, void, void> {
    const filter = this.follow(dict.get('Filter')).value;
    let names: (string | null)[];
    if (filter === null) names = [];
    else if (filter instanceof PdfName) names = [filter.name];
    else if (Array.isArray(filter)) {
      // (A chain is as long as the file makes it: whether it holds /DCTDecode decides the detail.)
      names = [];
      for (const entry of filter) {
        if (this.due()) yield;
        const name = this.follow(entry).value;
        names.push(name instanceof PdfName ? name.name : null);
      }
    } else names = [null];
    if (names.length === 1 && names[0] === 'DCTDecode') return;
    if (names.length > 1) return refuse('UNSUPPORTED_FILTER', names.includes('DCTDecode') ? 'filter-chain' : 'other');
    const only = names[0];
    return refuse('UNSUPPORTED_FILTER', only !== undefined && only !== null && NAMED_FILTERS.has(only) ? (only as PageImageDetail) : 'other');
  }

  /**
   * Whether the header of the JPEG `data` has exactly one frame header, of a baseline or a progressive frame, that
   * gives 8-bit samples, `width`, `height` and `components`. The data must begin with the start marker, then
   * segments of tables, application data or comments with the one frame header among them, then the scan header;
   * fill bytes, any other marker or frame, a second frame header, or a scan header beyond the caps, and it does
   * not. A reader that decodes the JPEG at its own size and scales the result, and one that reads rows as wide as
   * the dictionary says from it, show the same picture only when the two say the same. Only these markers are
   * read: nothing of the image is decoded.
   */
  private *frame(data: Uint8Array, width: number, height: number, components: number): Generator<void, boolean, void> {
    const end = Math.min(data.length, FRAME_BYTES);
    if (end < 2 || data[0] !== 0xff || data[1] !== 0xd8) return false;
    let at = 2;
    let fits: boolean | undefined;
    for (let segments = 0; segments <= FRAME_SEGMENTS; segments += 1) {
      if (this.due()) yield;
      if (at + 4 > end || data[at] !== 0xff) return false;
      const marker = data[at + 1];
      const length = data[at + 2] * 256 + data[at + 3];
      // The scan header: what the one frame header before it said.
      if (marker === 0xda) return fits === true;
      if (marker === 0xc0 || marker === 0xc2) {
        if (fits !== undefined || at + 10 > end || length !== 8 + 3 * data[at + 9]) return false;
        fits = data[at + 4] === 8 && data[at + 5] * 256 + data[at + 6] === height && data[at + 7] * 256 + data[at + 8] === width && data[at + 9] === components;
      } else {
        // Quantisation and Huffman tables, the restart interval, application data, a comment.
        const known = marker === 0xdb || marker === 0xc4 || marker === 0xdd || (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
        if (!known || length < 2) return false;
      }
      at += 2 + length;
    }
    return false;
  }

  /** The image dictionary: its filter, its keys, its bit depth and colour space, its size, then the JPEG's own. */
  *image(dict: PdfDict): Generator<void, ImageFound, void> {
    yield* this.imageFilter(dict);
    for (const [key] of dict.entries) if (!IMAGE_KEYS.has(key)) return refuse('UNSUPPORTED_IMAGE');
    if (dict.has('DecodeParms')) {
      const parms = this.follow(dict.get('DecodeParms')).value;
      if (!(parms instanceof PdfDict) || parms.stream || parms.entries.length !== 0) return refuse('UNSUPPORTED_IMAGE');
    }
    if (this.integer(dict, 'BitsPerComponent') !== 8) return refuse('UNSUPPORTED_IMAGE');
    // The image dictionary alone names the colour space, so the resources name none: a /DefaultGray, /DefaultRGB
    // or /DefaultCMYK there gives a device space (the image's, and the grey a mask is filled with) another
    // meaning for poppler and none for pdf.js. Nothing in the form uses any other entry of it.
    if (this.resources?.has('ColorSpace')) return refuse('UNSUPPORTED_IMAGE');
    const space = this.follow(dict.get('ColorSpace')).value;
    let components: 1 | 3;
    let colorSpace: ImageFound['colorSpace'];
    if (isName(space, 'DeviceGray')) [components, colorSpace] = [1, 'DeviceGray'];
    else if (isName(space, 'DeviceRGB')) [components, colorSpace] = [3, 'DeviceRGB'];
    else if (Array.isArray(space) && space.length === 2 && isName(space[0], 'ICCBased') && space[1] instanceof PdfRef) {
      // The profile is not read: only its dictionary, which is /N, the stream's /Length and /Filter (none, or
      // /FlateDecode), and an /Alternate that is the device space of as many components. pdf.js without its ICC
      // engine paints with an /Alternate of that many components, poppler with the profile when it can read it:
      // any other alternate (an Indexed or Lab space) is a second picture.
      const profile = this.read(space[1]).value;
      if (!isStream(profile)) return refuse('UNSUPPORTED_IMAGE');
      const n = this.directInteger(profile, 'N');
      if (n !== 1 && n !== 3) return refuse('UNSUPPORTED_IMAGE');
      for (const [key] of profile.entries) if (!PROFILE_KEYS.has(key)) return refuse('UNSUPPORTED_IMAGE');
      if (profile.has('Filter') && !isName(profile.get('Filter'), 'FlateDecode')) return refuse('UNSUPPORTED_IMAGE');
      if (profile.has('Alternate') && !isName(profile.get('Alternate'), n === 1 ? 'DeviceGray' : 'DeviceRGB')) return refuse('UNSUPPORTED_IMAGE');
      [components, colorSpace] = [n, 'ICCBased'];
    } else return refuse('UNSUPPORTED_IMAGE');
    const width = this.directInteger(dict, 'Width');
    const height = this.directInteger(dict, 'Height');
    if (width === undefined || height === undefined) return refuse('UNSUPPORTED_IMAGE');
    if (width < 1 || height < 1 || width > PAGE_IMAGE_CAPS.side || height > PAGE_IMAGE_CAPS.side || width * height > PAGE_IMAGE_CAPS.pixels) return refuse('TOO_LARGE');
    const data = this.extents.get(dict)!;
    if (!(yield* this.frame(data, width, height, components))) return refuse('UNSUPPORTED_IMAGE');
    return { width, height, components, colorSpace, data };
  }

  /** The dictionary of a stencil mask: described, never decoded. */
  private mask(dict: PdfDict): { width: number; height: number; filter: PageImageMaskFilter } {
    for (const [key] of dict.entries) if (!MASK_KEYS.has(key)) return refuse('OTHER_CONTENT', 'images');
    if (this.integer(dict, 'BitsPerComponent') !== 1) return refuse('OTHER_CONTENT', 'images');
    let filter: PageImageMaskFilter = null;
    if (dict.has('Filter')) {
      let name = this.follow(dict.get('Filter')).value;
      if (Array.isArray(name)) {
        if (name.length !== 1) return refuse('OTHER_CONTENT', 'images');
        name = this.follow(name[0]).value;
      }
      if (!(name instanceof PdfName) || !MASK_FILTERS.has(name.name)) return refuse('OTHER_CONTENT', 'images');
      filter = name.name as PageImageMaskFilter;
    }
    // The size, within the caps of the image: far inside what any reader takes for an image.
    const width = this.directInteger(dict, 'Width');
    const height = this.directInteger(dict, 'Height');
    if (width === undefined || height === undefined || width < 1 || height < 1) return refuse('OTHER_CONTENT', 'images');
    if (width > PAGE_IMAGE_CAPS.side || height > PAGE_IMAGE_CAPS.side || width * height > PAGE_IMAGE_CAPS.pixels) return refuse('OTHER_CONTENT', 'images');
    this.maskParameters(dict, filter, width, height);
    return { width, height, filter };
  }

  /**
   * The parameters of the mask's filter: none, or an empty dictionary; for /CCITTFaxDecode a dictionary of /K,
   * /Columns and /Rows as whole numbers in digits within the side cap, and of switches that are true or false;
   * for /JBIG2Decode a dictionary of /JBIG2Globals. A reader that takes only whole numbers falls back to a default
   * where another reads the value written, and each has its own largest number.
   *
   * CCITT data has no size of its own. One reader decodes rows of /Columns bits and cuts the bytes into rows of
   * /Width, another gives /Columns, /Rows and the mask's size to its decoder: so /Columns (1,728 when absent) is
   * the mask's /Width and /Rows, when present, its /Height. /EndOfLine and /EndOfBlock stay at their defaults:
   * one of the two readers decodes without /EndOfBlock, and they differ on /EndOfLine true.
   */
  private maskParameters(dict: PdfDict, filter: PageImageMaskFilter, width: number, height: number): void {
    if (!dict.has('DecodeParms')) {
      if (filter === 'CCITTFaxDecode' && width !== FAX_COLUMNS) return refuse('OTHER_CONTENT', 'images');
      return;
    }
    let columns = FAX_COLUMNS;
    const parms = this.follow(dict.get('DecodeParms')).value;
    if (!(parms instanceof PdfDict) || parms.stream) return refuse('OTHER_CONTENT', 'images');
    // (A short loop: no more entries than the lists have names.)
    if (parms.entries.length > FAX_NUMBERS.size + FAX_SWITCHES.size) return refuse('OTHER_CONTENT', 'images');
    for (const [key, value] of parms.entries) {
      const least = filter === 'CCITTFaxDecode' ? FAX_NUMBERS.get(key) : undefined;
      if (least !== undefined) {
        const n = this.directInteger(parms, key);
        if (n === undefined || n < least || n > PAGE_IMAGE_CAPS.side) return refuse('OTHER_CONTENT', 'images');
        if (key === 'Columns') columns = n;
        if (key === 'Rows' && n !== height) return refuse('OTHER_CONTENT', 'images');
      } else if (filter === 'CCITTFaxDecode' && FAX_SWITCHES.has(key)) {
        if (typeof value !== 'boolean') return refuse('OTHER_CONTENT', 'images');
        if (FAX_SWITCH_HELD.has(key) && value !== FAX_SWITCH_HELD.get(key)) return refuse('OTHER_CONTENT', 'images');
      } else if (!(filter === 'JBIG2Decode' && key === 'JBIG2Globals' && value instanceof PdfRef)) {
        return refuse('OTHER_CONTENT', 'images');
      }
    }
    if (filter === 'CCITTFaxDecode' && columns !== width) return refuse('OTHER_CONTENT', 'images');
  }

  /**
   * The content, token by token: a small machine over the matrix, the clip and the images painted. The first
   * token outside the form is the answer, and nothing after it is read.
   */
  *content(parts: Uint8Array[], xobjects: PdfDict | undefined, view: Rect): Generator<void, { image: ImageFound; mask: { width: number; height: number; filter: PageImageMaskFilter } | null }, void> {
    let operators = 0;
    const stack: GraphicsState[] = [];
    let state: GraphicsState = { ctm: [1, 0, 0, 1, 0, 0], loose: false, clip: null, clipTurned: false };
    // A rectangle waits for `W`, then for `n`: only then is it a clip and nothing else.
    let pending: 'none' | 're' | 'W' = 'none';
    let pendingRect: Rect = [0, 0, 0, 0];
    let pendingTurned = false;
    let image: ImageFound | null = null;
    let mask: { width: number; height: number; filter: PageImageMaskFilter } | null = null;
    // The operands before an operator: no operator of the form takes more than six, so no more are kept.
    const numbers: number[] = [];
    let name: string | undefined;
    let operands = 0;
    let plain = true;
    let scanned = 0;
    const numeric = (count: number): number[] => (operands === count && plain ? numbers : refuse('OTHER_CONTENT', 'operators'));

    for (let index = 0; index < parts.length; index += 1) {
      const scanner = new ContentScanner(parts[index], index === parts.length - 1);
      for (;;) {
        const from = scanner.at;
        const token = scanner.next();
        scanned += scanner.at - from;
        if (scanned >= SCAN_STEP) {
          scanned = 0;
          this.work.checkpoint();
          yield;
        }
        if (token.k === 'gap') continue;
        if (token.k === 'end') break;
        // A rectangle is classed by the token after it: `W` keeps it a clip, anything else paints it or leaves
        // it; the same for the token after `re W`.
        if (pending === 're' && !(token.k === 'operator' && token.v === 'W')) return refuse('OTHER_CONTENT', 'paint');
        if (pending === 'W' && !(token.k === 'operator' && token.v === 'n')) return refuse('OTHER_CONTENT', 'paint');
        if (token.k === 'outside') return refuse('OTHER_CONTENT', token.detail);
        if (token.k === 'number') {
          if (operands < 6) numbers.push(token.v);
          operands += 1;
          continue;
        }
        if (token.k === 'name') {
          if (operands === 0) name = token.v;
          operands += 1;
          plain = false;
          continue;
        }
        const operator = token.v;
        if (operator === 'n' && pending !== 'W') return refuse('OTHER_CONTENT', 'paint');
        operators += 1;
        if (operators > PAGE_IMAGE_CAPS.operators) return refuse('OTHER_CONTENT', 'content-limits');
        switch (operator) {
          case 'q':
            numeric(0);
            stack.push(state);
            if (stack.length > PAGE_IMAGE_CAPS.nesting) return refuse('OTHER_CONTENT', 'content-limits');
            break;
          case 'Q':
            numeric(0);
            if (stack.length === 0) return refuse('OTHER_CONTENT', 'operators');
            state = stack.pop()!;
            break;
          case 'cm': {
            const m = numeric(6) as Matrix;
            const ctm = multiply(m, state.ctm);
            state = { ...state, ctm, loose: state.loose || !steady(m, ctm) };
            break;
          }
          case 'ri':
            if (operands !== 1 || name === undefined || !INTENTS.has(name)) return refuse('OTHER_CONTENT', 'operators');
            break;
          case 'g': {
            const [grey] = numeric(1);
            if (!(grey >= 0 && grey <= 1)) return refuse('OTHER_CONTENT', 'operators');
            break;
          }
          case 're': {
            const [x, y, w, h] = numeric(4);
            const c = state.ctm;
            pendingTurned = state.loose || !reach(x) || !reach(y) || !reach(w) || !reach(h);
            pendingRect = rect(x * c[0] + c[4], y * c[3] + c[5], (x + w) * c[0] + c[4], (y + h) * c[3] + c[5]);
            pending = 're';
            break;
          }
          case 'W':
            numeric(0);
            if (pending !== 're') return refuse('OTHER_CONTENT', 'operators');
            pending = 'W';
            break;
          case 'n': {
            numeric(0);
            const c = state.clip;
            const r = pendingRect;
            state = {
              ctm: state.ctm,
              loose: state.loose,
              clip: c ? [Math.max(c[0], r[0]), Math.max(c[1], r[1]), Math.min(c[2], r[2]), Math.min(c[3], r[3])] : r,
              clipTurned: state.clipTurned || pendingTurned,
            };
            pending = 'none';
            break;
          }
          case 'Do': {
            if (operands !== 1 || name === undefined) return refuse('OTHER_CONTENT', 'operators');
            // A name the resources do not define leads nowhere, as a reference to a missing object does.
            if (!xobjects || !xobjects.has(name)) return refuse('NOT_SINGLE_READING');
            const named = xobjects.get(name);
            const dict = named instanceof PdfRef ? this.read(named).value : null;
            if (!isStream(dict)) return refuse('OTHER_CONTENT', 'operators');
            // A form XObject (or anything that is not an image) is content of its own.
            if (!isName(this.follow(dict.get('Subtype')).value, 'Image')) return refuse('OTHER_CONTENT', 'operators');
            if (dict.has('Type') && !isName(dict.get('Type'), 'XObject')) return refuse('OTHER_CONTENT', 'operators');
            const c = state.ctm;
            if (this.follow(dict.get('ImageMask')).value !== true) {
              if (image) return refuse('MORE_THAN_ONE_IMAGE');
              const found = yield* this.image(dict);
              // Upright, not mirrored, and every edge within 1 pt of the edge of what a reader shows: the crop box
              // where there is one, not the media box it may itself be 1 pt away from.
              if (c[1] !== 0 || c[2] !== 0 || !(c[0] > 0) || !(c[3] > 0)) return refuse('NOT_WHOLE_PAGE', 'placement');
              const placed: Rect = [c[4], c[5], c[4] + c[0], c[5] + c[3]];
              if (!near(placed, view)) return refuse('NOT_WHOLE_PAGE', 'placement');
              if (cut(state, placed)) return refuse('NOT_WHOLE_PAGE', 'clip');
              // Upright by the numbers here, through a matrix that is not the same for every reader (a turn undone,
              // a number out of bounds): the place is not one every reader gives it.
              if (state.loose) return refuse('NOT_WHOLE_PAGE', 'placement');
              image = found;
            } else {
              if (!image) return refuse('OTHER_CONTENT', 'images');
              if (mask) return refuse('MORE_THAN_ONE_IMAGE');
              const found = this.mask(dict);
              // A mask that is a JPEG: its one frame header says the size too, and one component.
              if (found.filter === 'DCTDecode' && !(yield* this.frame(this.extents.get(dict)!, found.width, found.height, 1))) return refuse('OTHER_CONTENT', 'images');
              // A mask that is JBIG2: its page information says the size too.
              if (found.filter === 'JBIG2Decode' && !pageInformationSays(this.extents.get(dict)!, found.width, found.height)) return refuse('OTHER_CONTENT', 'images');
              const placed = rect(c[4], c[5], c[4] + c[0], c[5] + c[3]);
              // The clip rule of the image, before the matrix as there: a mask that a clip cuts is not the mask a
              // reader shows.
              if (cut(state, placed)) return refuse('NOT_WHOLE_PAGE', 'clip');
              if (state.loose) return refuse('OTHER_CONTENT', 'images');
              // Inside what a reader shows, as the image is held to it: the crop box where there is one. A mask in
              // the band between it and the media box is one a reader cuts or leaves out.
              if (!contains(view, placed)) return refuse('OTHER_CONTENT', 'images');
              mask = found;
            }
            break;
          }
        }
        numbers.length = 0;
        name = undefined;
        operands = 0;
        plain = true;
      }
      // Operands belong to an operator of their own stream (`re W n` may run over the end of one).
      if (operands > 0) return refuse('OTHER_CONTENT', 'operators');
    }
    // The end of the content is what follows a rectangle left waiting.
    if (pending !== 'none') return refuse('OTHER_CONTENT', 'paint');
    if (!image) return refuse('NO_IMAGE');
    return { image, mask };
  }

  /** Every check of the page, in order. */
  *run(pageIndex: number): Generator<void, PageImage, void> {
    try {
      const nearest = yield* this.way();
      const xobjects = this.xobjects(nearest);
      const { rotate, view } = this.page(nearest);
      const parts = this.contents();
      const { image, mask } = yield* this.content(parts, xobjects, view);
      return { ok: true, pageIndex, rotate, image: { width: image.width, height: image.height, components: image.components, colorSpace: image.colorSpace, filter: 'DCTDecode', data: image.data }, mask };
    } catch (error) {
      if (error instanceof Refused) return refusal(pageIndex, error.reason, error.detail);
      throw error;
    }
  }
}

/**
 * The whole call: the file is read as `inspect` reads it, as far as it takes to know that it has one reading
 * (without the metadata and the embedded files); then the page.
 */
export function* readImagePage(snapshot: PageImageSnapshot, work: Work): Generator<void, PageImage, void> {
  const { pageIndex } = snapshot;
  const { reader } = yield* readStructure(snapshot.bytes, work);
  // An encrypted file is refused whether or not it needs a password: nothing in it is decrypted.
  if (reader.trailer.Encrypt !== undefined || reader.trailerDicts().some((t) => t.has('Encrypt'))) return refusal(pageIndex, 'ENCRYPTED');
  yield* reader.readObjectStreams();
  const catalog = findCatalog(reader);
  const { picked, regular } = yield* readPages(reader, catalog, pageIndex);
  const active = yield* countActive(reader);
  const shadowed = yield* reader.shadowedCount();
  const { linearized, hidden } = yield* surveyDefinitions(reader);
  // One reading of the file as a whole. A linearized file is refused by name (its two cross-reference sections
  // are not read as one here); then more than one revision; then anything that needed repair or stayed open.
  if (linearized) return refusal(pageIndex, 'NOT_SINGLE_READING', 'linearized');
  if (reader.revisions(false) > 1) return refusal(pageIndex, 'NOT_SINGLE_READING', 'revisions');
  if (reader.repaired || reader.pagesRepaired || shadowed > 0 || hidden > 0 || active.unresolved > 0) return refusal(pageIndex, 'NOT_SINGLE_READING');
  // One reading of which page has which index: readers that count by /Count, or tell pages from nodes otherwise,
  // or refuse a kid written in place or met twice, must all find the same pages (see readPages).
  if (!regular) return refusal(pageIndex, 'NOT_SINGLE_READING');
  if (!picked) return refusal(pageIndex, 'NO_PAGE');
  // The lookups from here on only note what they find, as those of the embedded files do.
  reader.quiet = true;
  try {
    return yield* new PageReading(reader, picked).run(pageIndex);
  } finally {
    reader.quiet = false;
  }
}
