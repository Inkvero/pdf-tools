// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An independent oracle for the page-image tests. It reads the MODEL a file was built from (not the file, and
// not the library) and says whether the page has the accepted form: one full-page DCT image painted once,
// optionally one stencil mask over it, content of a few whitelisted operators, no annotation or other thing
// that could change what a viewer shows. `inForm: true` carries the result `readPageImage` must give;
// `inForm: null` marks the few cases where the rules leave both answers open (either is fine);
// `inForm: false` means `ok: true` is a false accept (the blocking harm).
//
// It is written from the documented rules, as a plain checker, and shares no code with the engine.

import { encodePart } from './page-image-build.mjs';

const PAGE_KEYS = new Set('Type Parent Resources Contents MediaBox CropBox Rotate Thumb BleedBox TrimBox ArtBox Group StructParents Tabs Metadata PieceInfo LastModified ID PZ B Dur Trans Annots UserUnit'.split(' '));
const IMAGE_KEYS = new Set('Type Subtype Width Height BitsPerComponent ColorSpace Filter DecodeParms Length Interpolate Intent Name Metadata'.split(' '));
const MASK_KEYS = new Set([...IMAGE_KEYS, 'ImageMask'].filter((k) => k !== 'ColorSpace'));
const MASK_FILTERS = new Set(['ASCIIHexDecode', 'ASCII85Decode', 'JPXDecode', 'CCITTFaxDecode', 'JBIG2Decode', 'FlateDecode', 'RunLengthDecode', 'LZWDecode', 'DCTDecode']);
const INTENTS = new Set(['Perceptual', 'AbsoluteColorimetric', 'RelativeColorimetric', 'Saturation']);
export const CAPS = { decoded: 65536, encoded: 262144, operators: 64, depth: 8, parts: 16, maxDim: 20000, pixels: 40000000 };
// The bounds on numbers. A page: box numbers up to 14,400 either way, sides from 3 to 14,400. The content: the
// numbers of `cm` and of a clip rectangle up to 100,000 either way, and after a `cm` scales from 1/100,000 to
// 100,000 and a move up to 100,000. /Rotate: one whole turn either way.
export const BOUNDS = { box: 14400, side: 3, matrix: 100000, turn: 360 };
const FAX_NUMBERS = { K: -1, Columns: 1, Rows: 0 };
const PROFILE_KEYS = new Set(['N', 'Filter', 'Alternate']);
/** A name as readers take it: `#xx` is the character with that code. */
const unescaped = (name) => name.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const FAX_SWITCHES = new Set(['BlackIs1', 'EndOfLine', 'EncodedByteAlign', 'EndOfBlock']);

const NUM = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
const WHITE = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set('()<>[]{}/%'.split('').map((c) => c.charCodeAt(0)));
const OPERATORS = new Set(['q', 'Q', 'cm', 'Do', 're', 'W', 'n', 'ri', 'g']);

const no = (why) => ({ inForm: false, why });

/**
 * What the one frame header of a JPEG says: `{ bits, height, width, components }`, or null when the data is not
 * SOI, up to 64 segments (tables, application data, comments, and exactly one baseline or progressive frame
 * header) and then the scan header, within the first 65,536 bytes.
 */
function frameOf(data) {
  const d = Buffer.from(data.subarray(0, 65536));
  if (d.length < 2 || d.readUInt16BE(0) !== 0xffd8) return null;
  let i = 2;
  let found = null;
  for (let n = 0; n < 65; n++) {
    if (i + 4 > d.length || d[i] !== 0xff) return null;
    const marker = d[i + 1];
    const size = d.readUInt16BE(i + 2);
    if (marker === 0xda) return found;
    if (marker === 0xc0 || marker === 0xc2) {
      if (found || i + 10 > d.length || size !== 8 + 3 * d[i + 9]) return null;
      found = { bits: d[i + 4], height: d.readUInt16BE(i + 5), width: d.readUInt16BE(i + 7), components: d[i + 9] };
    } else if (!([0xdb, 0xc4, 0xdd, 0xfe].includes(marker) || (marker & 0xf0) === 0xe0) || size < 2) return null;
    i += 2 + size;
  }
  return null;
}
/**
 * A JBIG2 stream begins with its page information segment (type 48, no referred segments, page 1, 19 bytes of
 * data), and that says `width` x `height`.
 */
const pageInformationSays = (data, width, height) => {
  const b = Buffer.from(data);
  return b.length >= 30 && b[4] === 48 && b[5] === 0 && b[6] === 1 && b.readUInt32BE(7) === 19 && b.readUInt32BE(11) === width && b.readUInt32BE(15) === height;
};
const frameSays = (data, width, height, components) => {
  const f = frameOf(Buffer.from(data));
  return f !== null && f.bits === 8 && f.width === width && f.height === height && f.components === components;
};

/** Strict tokeniser: tokens are {t:'num'|'name'|'op', v}; returns null at the first byte outside the forms. */
function tokenise(text) {
  const b = Buffer.from(text, 'latin1');
  const out = [];
  let i = 0;
  while (i < b.length) {
    const c = b[i];
    if (WHITE.has(c)) {
      i++;
    } else if (c === 0x25) {
      while (i < b.length && b[i] !== 10 && b[i] !== 13) i++;
      // a comment that runs to the end of the text: it is open where the next part begins
      if (i >= b.length) out.open = true;
    } else if (c === 0x2f) {
      let j = i + 1;
      while (j < b.length && !WHITE.has(b[j]) && !DELIM.has(b[j])) j++;
      const s = b.subarray(i + 1, j).toString('latin1');
      if (!/^[A-Za-z0-9._-]{1,127}$/.test(s)) return null;
      out.push({ t: 'name', v: s });
      i = j;
    } else if (DELIM.has(c)) {
      return null;
    } else {
      let j = i;
      while (j < b.length && !WHITE.has(b[j]) && !DELIM.has(b[j])) j++;
      const s = b.subarray(i, j).toString('latin1');
      if (/^[0-9+.-]/.test(s)) {
        if (s.length > 32 || !NUM.test(s)) return null;
        out.push({ t: 'num', v: Number(s) });
      } else {
        if (!OPERATORS.has(s)) return null;
        out.push({ t: 'op', v: s });
      }
      i = j;
    }
  }
  return out;
}

const mul = (m, c) => [
  m[0] * c[0] + m[1] * c[2],
  m[0] * c[1] + m[1] * c[3],
  m[2] * c[0] + m[3] * c[2],
  m[2] * c[1] + m[3] * c[3],
  m[4] * c[0] + m[5] * c[2] + c[4],
  m[4] * c[1] + m[5] * c[3] + c[5],
];
const nums = (s) => {
  if (typeof s !== 'string') return null;
  const m = /^\[\s*([^\]]*?)\s*\]$/.exec(s);
  if (!m) return null;
  const parts = m[1].split(/\s+/).filter(Boolean);
  return parts.every((p) => NUM.test(p)) ? parts.map(Number) : null;
};
const nameOf = (s) => (typeof s === 'string' && /^\/[A-Za-z0-9._-]+$/.test(s) ? s.slice(1) : null);

/**
 * @param model the model the file was built from
 * @param options `{ pageIndex }` as given to the call
 * @returns `{ inForm, why, expected? }`; for an in-form page, `expected` is what `ok: true` must carry
 *   (without the bytes: `data` must equal `expected.data`).
 */
export function oracle(model, options = {}) {
  const m = model;
  for (const k of Object.keys(options)) if (k !== 'pageIndex' && k !== 'limits' && k !== 'signal') return no('unknown option (an error is the answer)');
  const idx = options.pageIndex === undefined ? 0 : options.pageIndex;
  if (!Number.isSafeInteger(idx) || idx < 0) return no('bad pageIndex (an error is the answer)');
  if (m.encrypt) return no('encrypted');
  const total = m.leadingPages + 1 + m.trailingPages;
  if (idx >= total) return no('no such page');
  if (idx !== m.leadingPages) return no('that page is a blank page');
  if (m.update || m.linearized || m.linearizedMark) return no('more than one revision');
  // (An object is defined a second time only if the file has it: with the resources written in the page, there
  // is no resources object, and a content part past the last does not exist.)
  const written = (name) => name === 'catalog' || name === 'pages' || name === 'page' || (name === 'resources' ? !m.resourcesInline : /^c\d+$/.test(name) ? Number(name.slice(1)) < m.parts.length : name in m.objs);
  if (m.damage || (m.shadow && m.shadow.some(written))) return no('not a single reading');

  // stream extents: every stream read must have /Length = its data (direct, or by a reference to an integer)
  const badLength = (l) => l !== 'direct' && l !== 'indirect' && l !== 0 && l !== 1;
  const readNames = new Set(['image', 'mask', 'icc']);
  for (const v of Object.values((m.resources && m.resources.XObject) || {})) {
    const r = typeof v === 'string' ? /^@([A-Za-z0-9_]+)$/.exec(v) : null;
    if (r) readNames.add(r[1]);
  }
  for (const [k, o] of Object.entries(m.objs)) if (o.data !== undefined && badLength(o.length) && readNames.has(k)) return no('stream extent ' + k);
  for (const p of m.parts) if (badLength(p.length)) return no('stream extent of a content part');

  const eff = (k) => (k in m.page ? m.page[k] : ['Resources', 'MediaBox', 'CropBox', 'Rotate'].includes(k) ? m.pagesDict[k] : undefined);

  // the way up: the page names the page tree node by a reference, and that node, the root, names no parent
  if (m.midNode ? m.page.Parent !== '@mid' : m.page.Parent !== '@pages' && m.page.Parent !== '2 0 R') return no('/Parent of the page');
  if ('Parent' in m.pagesDict) return no('/Parent on the root');
  // the page tree: every node typed, counted and listed as every reader takes it
  if (m.kidsExtra) return no('a kid that is no reference to a page of its own');
  if ('Count' in m.pagesDict && m.pagesDict.Count !== String(total)) return no('/Count of the root');
  if ('Type' in m.pagesDict && m.pagesDict.Type !== '/Pages') return no('/Type of the root');
  if ('Kids' in m.pagesDict) return no('/Kids of the root');
  if (m.page.Type !== '/Page') return no('/Type of the page');
  if (m.midNode && m.midDict) {
    const d = m.midDict;
    if (('Parent' in d && d.Parent !== '2 0 R' && d.Parent !== '@pages') || ('Count' in d && d.Count !== '1') || ('Type' in d && d.Type !== '/Pages') || 'Kids' in d) return no('the node above the page');
  }

  // the page dictionary
  for (const k of Object.keys(m.page)) if (!PAGE_KEYS.has(k)) return no('page key ' + k);
  if ('Annots' in m.page && !/^\[\s*\]$/.test(m.page.Annots)) return no('Annots');
  if ('UserUnit' in m.page && !(NUM.test(m.page.UserUnit) && Number(m.page.UserUnit) === 1)) return no('UserUnit');
  const mb = nums(eff('MediaBox'));
  if (!mb || mb.length !== 4) return no('MediaBox');
  const media = [Math.min(mb[0], mb[2]), Math.min(mb[1], mb[3]), Math.max(mb[0], mb[2]), Math.max(mb[1], mb[3])];
  if (!(media[2] > media[0] && media[3] > media[1])) return no('empty MediaBox');
  const far = (b) => b.some((v) => Math.abs(v) > BOUNDS.box);
  const sides = (b) => [b[2] - b[0], b[3] - b[1]].every((v) => v >= BOUNDS.side && v <= BOUNDS.box);
  if (far(media) || !sides(media)) return no('MediaBox beyond the bounds of a page');
  let view = media;
  const cb = eff('CropBox');
  if (cb !== undefined) {
    const c = nums(cb);
    if (!c || c.length !== 4) return no('CropBox');
    const cc = [Math.min(c[0], c[2]), Math.min(c[1], c[3]), Math.max(c[0], c[2]), Math.max(c[1], c[3])];
    if (cc.some((v, i) => Math.abs(v - media[i]) > 1)) return no('CropBox differs');
    // a crop box that leaves the media box on an edge: readers do not show the same part of the page
    if (cc[0] < media[0] || cc[1] < media[1] || cc[2] > media[2] || cc[3] > media[3]) return no('CropBox beyond the MediaBox');
    if (!sides(cc)) return no('CropBox too small');
    // what a reader shows: the crop box
    view = cc;
  }
  let rotate = 0;
  const rt = eff('Rotate');
  if (rt !== undefined) {
    if (!/^[+-]?\d+$/.test(rt) || Number(rt) % 90 !== 0) return no('Rotate');
    if (Math.abs(Number(rt)) > BOUNDS.turn) return no('Rotate beyond a whole turn');
    rotate = (((Number(rt) % 360) + 360) % 360);
  }

  // contents
  const ct = m.page.Contents;
  let partsIn;
  if (ct === '@contents') partsIn = m.parts.map((_, i) => i);
  else {
    const refs = typeof ct === 'string' ? [...ct.matchAll(/@([A-Za-z0-9_]+)/g)].map((x) => x[1]) : [];
    if (!refs.length || ct.replace(/@[A-Za-z0-9_]+|[\s[\]]/g, '') !== '') return no('Contents form');
    partsIn = refs.map((r) => (/^c\d+$/.test(r) && Number(r.slice(1)) < m.parts.length ? Number(r.slice(1)) : -1));
    if (partsIn.includes(-1)) return no('Contents refers to a non-content object');
  }
  if (partsIn.length === 0) return no('no content');
  if (partsIn.length > CAPS.parts) return no('too many parts');
  let decoded = 0;
  let encodedBytes = 0;
  for (const i of partsIn) {
    const p = m.parts[i];
    if (p.dict && Object.keys(p.dict).length) return no('DecodeParms or other keys on a content part');
    const f = p.filter == null ? [] : Array.isArray(p.filter) ? p.filter : [p.filter];
    // One /FlateDecode, its data one whole zlib stream, and after it at most one end of line: what the writer's
    // filter adds, and the line end a /Length one longer takes in.
    const TAILS = { Flate: '', FlateLF: '\n', FlateCR: '\r', FlateCRLF: '\r\n' };
    if (f.length > 1 || (f.length === 1 && !(f[0] in TAILS))) return no('content filter (or compressed data that is not one whole stream)');
    if (f.length === 1 && !['', '\n', '\r', '\r\n'].includes(TAILS[f[0]] + (p.length === 1 ? '\n' : ''))) return no('more than one end of line after the compressed data');
    decoded += Buffer.byteLength(p.text, 'latin1');
    encodedBytes += encodePart(p).data.length;
  }
  if (decoded > CAPS.decoded) return no('decoded content cap');
  if (encodedBytes > CAPS.encoded) return no('encoded content cap');

  // resources
  const rv = m.resourcesInline ? m.resources : eff('Resources');
  let res;
  if (rv === '@resources') res = m.resources;
  else if (rv && typeof rv === 'object') res = rv;
  else if (typeof rv === 'string') {
    const lit = /^<<\s*\/XObject\s*<<(.*)>>\s*>>$/.exec(rv);
    if (lit) res = { XObject: Object.fromEntries([...lit[1].matchAll(/\/([A-Za-z0-9._-]+)\s+(@[A-Za-z0-9_]+)/g)].map((x) => [x[1], x[2]])) };
    else if (/^<<\s*>>$/.test(rv)) res = {};
    else return no('Resources not a usable dictionary');
  } else return no('no Resources');
  const xo = res && typeof res === 'object' ? res.XObject : undefined;
  const lookup = (name) => {
    if (!xo || typeof xo !== 'object') return undefined;
    const v = xo[name];
    const r = typeof v === 'string' ? /^@([A-Za-z0-9_]+)$/.exec(v) : null;
    return r ? m.objs[r[1]] : undefined;
  };

  // walk the operators
  let ctm = [1, 0, 0, 1, 0, 0];
  let clip = null;
  let turned = false;
  // The matrix in force came through a `cm` with a turn or a skew, or with a number beyond the bounds.
  let loose = false;
  const inside = (v) => Math.abs(v) <= BOUNDS.matrix;
  const scaled = (v) => inside(v) && Math.abs(v) >= 1 / BOUNDS.matrix;
  const stack = [];
  let ops = 0;
  const painted = []; // {name, obj, ctm}
  let unsure = null;
  const flat = [];
  for (let at = 0; at < partsIn.length; at++) {
    const i = partsIn[at];
    // (A part without a filter whose /Length takes in the end of line before `endstream` ends with that end of line.)
    const toks = tokenise(m.parts[i].text + (m.parts[i].length === 1 && !m.parts[i].filter ? '\n' : ''));
    // A part other than the last (in the order /Contents lists them) must end its comments itself: joined with
    // the next part, an open comment takes in the start of that part.
    if (toks && toks.open && at < partsIn.length - 1) return no('a comment left open at the end of a part that is not the last');
    if (!toks) return no('a token outside the form');
    toks.forEach((t) => flat.push({ t }));
    flat.push({ t: { t: 'end' } });
  }
  let args = [];
  for (let k = 0; k < flat.length; k++) {
    const t = flat[k].t;
    if (t.t === 'end') {
      if (args.length) return no('operands left at the end of a part');
      continue;
    }
    if (t.t !== 'op') {
      args.push(t);
      if (args.length > 6) return no('too many operands');
      continue;
    }
    if (++ops > CAPS.operators) return no('operator cap');
    const a = args;
    args = [];
    const allNum = (n) => a.length === n && a.every((x) => x.t === 'num');
    switch (t.v) {
      case 'q':
        if (a.length) return no('q operands');
        stack.push({ ctm, clip, turned, loose });
        if (stack.length > CAPS.depth) return no('q depth');
        break;
      case 'Q':
        if (a.length) return no('Q operands');
        if (!stack.length) return no('Q without q');
        ({ ctm, clip, turned, loose } = stack.pop());
        break;
      case 'cm':
        if (!allNum(6)) return no('cm operands');
        ctm = mul(a.map((x) => x.v), ctm);
        if (a[1].v !== 0 || a[2].v !== 0 || !a.every((x) => inside(x.v)) || !scaled(ctm[0]) || !scaled(ctm[3]) || !inside(ctm[4]) || !inside(ctm[5])) loose = true;
        break;
      case 're': {
        if (!allNum(4)) return no('re operands');
        const rest = [];
        for (let j = k + 1; j < flat.length && rest.length < 2; j++) if (flat[j].t.t !== 'end') rest.push(j);
        const [wj, nj] = rest;
        if (rest.length < 2 || flat[wj].t.t !== 'op' || flat[wj].t.v !== 'W' || flat[nj].t.t !== 'op' || flat[nj].t.v !== 'n') return no('re not followed by W n');
        if (ops + 2 > CAPS.operators) return no('operator cap');
        ops += 2;
        k = nj;
        // A clip set under a matrix with a rotation or skew term counts only while it is in force, at the image.
        const [x, y, w, h] = a.map((v) => v.v);
        if (loose || ![x, y, w, h].every(inside)) turned = true;
        const xs = [ctm[0] * x + ctm[4], ctm[0] * (x + w) + ctm[4]];
        const ys = [ctm[3] * y + ctm[5], ctm[3] * (y + h) + ctm[5]];
        const r = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        clip = clip ? [Math.max(clip[0], r[0]), Math.max(clip[1], r[1]), Math.min(clip[2], r[2]), Math.min(clip[3], r[3])] : r;
        break;
      }
      case 'W':
      case 'n':
        return no('W or n alone');
      case 'ri':
        if (a.length !== 1 || a[0].t !== 'name' || !INTENTS.has(a[0].v)) return no('ri operand');
        break;
      case 'g':
        if (!allNum(1) || a[0].v < 0 || a[0].v > 1) return no('g operand');
        break;
      case 'Do':
        if (a.length !== 1 || a[0].t !== 'name') return no('Do operand');
        painted.push({ name: a[0].v, obj: lookup(a[0].v), ctm: [...ctm], clip: clip && [...clip], turned, loose });
        if (painted.length > 2) return no('more than two Do');
        break;
    }
  }

  if (painted.length === 0) return no('no image');
  const img = painted[0];
  if (!img.obj || img.obj.plain !== undefined || img.obj.data === undefined) return no('Do of something that is not a stream');
  const d = img.obj.dict;
  if (d.Subtype !== '/Image') return no('not an image');
  for (const k of Object.keys(d)) if (!IMAGE_KEYS.has(k)) return no('image key ' + k);
  if (d.Type !== undefined && d.Type !== '/XObject') return no('image Type');
  if ('DecodeParms' in d && !/^<<\s*>>$/.test(d.DecodeParms)) return no('DecodeParms');
  if (!/^(\/DCTDecode|\[\s*\/DCTDecode\s*\])$/.test(d.Filter ?? '')) return no('image filter');
  if (d.BitsPerComponent !== '8') return no('BitsPerComponent');
  if (!/^\d+$/.test(d.Width ?? '') || !/^\d+$/.test(d.Height ?? '')) return no('Width/Height not direct integers');
  const w = Number(d.Width);
  const h = Number(d.Height);
  if (w < 1 || h < 1 || w > CAPS.maxDim || h > CAPS.maxDim || w * h > CAPS.pixels) return no('size caps');
  // the resources name no colour space: a default one there changes what a device space means to some readers
  if (res && typeof res === 'object' && Object.keys(res).some((k) => unescaped(k) === 'ColorSpace')) return no('a /ColorSpace in the resources');
  let components;
  let colorSpace;
  if (d.ColorSpace === '/DeviceGray') [components, colorSpace] = [1, 'DeviceGray'];
  else if (d.ColorSpace === '/DeviceRGB') [components, colorSpace] = [3, 'DeviceRGB'];
  else {
    const c = /^\[\s*\/ICCBased\s+@([A-Za-z0-9_]+)\s*\]$/.exec(d.ColorSpace ?? '');
    const icc = c && m.objs[c[1]];
    if (!icc || icc.data === undefined) return no('colour space');
    if (!/^[13]$/.test(icc.dict.N ?? '')) return no('ICC N');
    // the profile's dictionary: /N, the filter (none, or /FlateDecode) and the alternate (none, or the device
    // space of as many components); the writer adds /Length, and /Filter /FlateDecode when it compresses
    for (const k of Object.keys(icc.dict)) if (!PROFILE_KEYS.has(k)) return no('ICC profile key ' + k);
    if (!icc.flate && icc.dict.Filter !== undefined && icc.dict.Filter !== '/FlateDecode') return no('ICC profile filter');
    if (icc.dict.Alternate !== undefined && icc.dict.Alternate !== (icc.dict.N === '1' ? '/DeviceGray' : '/DeviceRGB')) return no('ICC alternate');
    [components, colorSpace] = [Number(icc.dict.N), 'ICCBased'];
  }
  // the JPEG's own frame header says what the dictionary says (readers that go by one or the other then agree)
  if (!frameSays(img.obj.data, w, h, components)) return no('the frame header of the JPEG differs from the dictionary');
  // the rectangle
  const c = img.ctm;
  if (c[1] !== 0 || c[2] !== 0) return no('rotated or skewed');
  if (!(c[0] > 0 && c[3] > 0)) return no('flipped');
  const rect = [c[4], c[5], c[4] + c[0], c[5] + c[3]];
  if (rect.some((v, i) => Math.abs(v - view[i]) > 1)) return no('edges more than 1 pt off what a reader shows');
  if (img.turned) return no('a clip in force set under a rotated or skewed matrix');
  if (img.clip && (img.clip[0] > rect[0] || img.clip[1] > rect[1] || img.clip[2] < rect[2] || img.clip[3] < rect[3])) return no('clip smaller than the image');
  if (img.loose) return no('the matrix of the image is not one every reader computes alike');

  // the stencil mask
  let mask = null;
  if (painted.length === 2) {
    const mk = painted[1];
    if (img.name === mk.name) return no('same name twice');
    if (!mk.obj || mk.obj.plain !== undefined || mk.obj.data === undefined) return no('second Do is not a stream');
    const e = mk.obj.dict;
    if (e.Subtype !== '/Image' || e.ImageMask !== 'true') return no('second picture is not a stencil mask');
    for (const k of Object.keys(e)) if (!MASK_KEYS.has(k)) return no('mask key ' + k);
    if (e.BitsPerComponent !== '1') return no('mask BitsPerComponent');
    if (!/^\d+$/.test(e.Width ?? '') || !/^\d+$/.test(e.Height ?? '') || Number(e.Width) < 1 || Number(e.Height) < 1) return no('mask size');
    if (Number(e.Width) > CAPS.maxDim || Number(e.Height) > CAPS.maxDim || Number(e.Width) * Number(e.Height) > CAPS.pixels) return no('mask size caps');
    let mf = null;
    if (e.Filter !== undefined) {
      const f = nameOf(e.Filter);
      if (f) mf = f;
      else {
        const one = /^\[\s*\/([A-Za-z0-9]+)\s*\]$/.exec(e.Filter);
        if (!one) return no('mask filter');
        mf = one[1];
      }
      if (!MASK_FILTERS.has(mf)) return no('mask filter name');
    }
    if (mf === 'DCTDecode' && !frameSays(mk.obj.data, Number(e.Width), Number(e.Height), 1)) return no('the frame header of a JPEG mask differs from its dictionary');
    // The data of a /CCITTFaxDecode mask is rows of /Columns bits (1,728 when not said) and, to one reader, /Rows
    // of them: both must be the mask's own size. Two switches are left at their defaults.
    const parms = {};
    if (e.DecodeParms !== undefined) {
      // written as `<< /Key value ... >>` with plain values
      const body = /^<<\s*(.*?)\s*>>$/s.exec(e.DecodeParms);
      if (!body) return no('mask DecodeParms');
      const words = body[1].split(/\s+/).filter(Boolean);
      const seen = new Set();
      for (let i = 0; i < words.length; ) {
        const key = nameOf(words[i]);
        if (!key || seen.has(key)) return no('mask DecodeParms');
        seen.add(key);
        if (mf === 'JBIG2Decode' && key === 'JBIG2Globals' && (/^@[A-Za-z0-9_]+$/.test(words[i + 1] ?? '') || (/^\d+$/.test(words[i + 1] ?? '') && /^\d+$/.test(words[i + 2] ?? '') && words[i + 3] === 'R'))) {
          i += words[i + 1].startsWith('@') ? 2 : 4;
          continue;
        }
        const value = words[i + 1] ?? '';
        if (mf === 'CCITTFaxDecode' && key in FAX_NUMBERS) {
          if (!/^[+-]?\d+$/.test(value) || Number(value) < FAX_NUMBERS[key] || Number(value) > CAPS.maxDim) return no('mask DecodeParms ' + key);
        } else if (mf === 'CCITTFaxDecode' && FAX_SWITCHES.has(key)) {
          if (value !== 'true' && value !== 'false') return no('mask DecodeParms ' + key);
        } else return no('mask DecodeParms key ' + key);
        parms[key] = value;
        i += 2;
      }
    }
    if (mf === 'CCITTFaxDecode') {
      if (Number(parms.Columns ?? 1728) !== Number(e.Width)) return no('mask /Columns is not its /Width');
      if (parms.Rows !== undefined && Number(parms.Rows) !== Number(e.Height)) return no('mask /Rows is not its /Height');
      if (parms.EndOfLine === 'true' || parms.EndOfBlock === 'false') return no('mask /EndOfLine or /EndOfBlock not at its default');
    }
    if (mf === 'JBIG2Decode' && !pageInformationSays(mk.obj.data, Number(e.Width), Number(e.Height))) return no('the page information of a JBIG2 mask differs from its dictionary');
    const t = mk.ctm;
    if (mk.loose) return no('the matrix of the mask is not one every reader computes alike');
    if (t[1] !== 0 || t[2] !== 0) return no('mask rotated or skewed');
    const mxs = [t[4], t[4] + t[0]];
    const mys = [t[5], t[5] + t[3]];
    if (t[0] === 0 || t[3] === 0) return no('empty mask');
    const mr = [Math.min(...mxs), Math.min(...mys), Math.max(...mxs), Math.max(...mys)];
    if (mr[0] < view[0] || mr[1] < view[1] || mr[2] > view[2] || mr[3] > view[3]) return no('mask outside what a reader shows');
    mask = { width: Number(e.Width), height: Number(e.Height), filter: mf };
  }
  const expected = {
    ok: true,
    pageIndex: idx,
    rotate,
    image: { width: w, height: h, components, colorSpace, filter: 'DCTDecode', data: Buffer.concat([Buffer.from(img.obj.data), img.obj.length === 1 ? Buffer.from('\n') : Buffer.alloc(0)]) },
    mask,
  };
  return unsure ? { inForm: null, why: unsure, expected } : { inForm: true, expected };
}
