// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Seeded structural mutations of the accepted page form, for the `readPageImage` tests. Each mutant is a changed
// copy of the MODEL of an accepted fixture (so the independent oracle can judge it), built to bytes on demand.
//
//   for (const m of mutants({ seed: 1, count: 10000 })) { m.bytes; m.options; m.desc; m.verdict }
//
// Deterministic: mutant `i` of seed `s` is the same on every run, and `mutantAt(s, i)` rebuilds one alone.
// The classes: operators, operands, nesting, clip, CTM, an extra `Do`, references, page keys, image keys, boxes,
// a /Contents array of 0 to 1,000 parts, filters, lengths, damage, and a large string by reference.

import { deflateSync } from 'node:zlib';
import { buildPdf, makeJbig2, maskObj, setImage } from './page-image-build.mjs';
import { fixtures, progressive, sofAt } from './page-image-fixtures.mjs';
import { oracle } from './page-image-model.mjs';

/** mulberry32 */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    chance: (p) => next() < p,
  };
}
const mix = (seed, i) => (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(i + 1, 0xc2b2ae35)) >>> 0;

const OPERATORS = ['q', 'Q', 'cm', 'Do', 're', 'W', 'n', 'ri', 'g', 'BT', 'ET', 'Tj', 'TJ', 'Tf', 'gs', 'w', 'f', 'F', 'S', 'B', 'b', 'm', 'l', 'c', 'h', 'sh', 'BI', 'ID', 'EI', 'BDC', 'EMC', 'MP', 'd', 'i', 'j', 'J', 'M', 'rg', 'RG', 'k', 'K', 'G', 'cs', 'sc', 'W*', 'f*', "'", '"', 'true', 'false', 'null', 'foo', 'Do2'];
const JUNK = ['(a)', '(a\\)b)', '<41>', '<<', '>>', '[1', ']', '[1 2 3]', '<< /A 1 >>', 'BI', 'ID', 'EI', '%c', '{', '}', '\x0b', '\xff', '\x00', '#', '1e3', '--1', '.', '+', '5.', '.5', '+3', '-.5'];
const NAMES = ['Im0', 'Mk0', 'Fm0', 'Zz9', 'Perceptual', 'Saturation', 'Bogus', 'Im#30', 'Im1', 'Thumb', 'x'];
const NUMS = ['0', '1', '-1', '0.5', '1.5', '2', '1e3', '--1', '.5', '5.', '+3', '1.001', '0.999', '1000000000', '0.' + '0'.repeat(40) + '1', '595.2', '841.68', '600', '840', '64', '88', '-0.0'];
const FILTERS = [null, 'Flate', 'ASCIIHex', 'A85', 'LZW', 'RunLength', ['A85', 'Flate'], ['Flate', 'Flate'], 'FlAbbrev', ['Flate'], 'FlateTail', 'FlateCut', 'FlateLF', 'FlateCR', 'FlateCRLF', 'FlateLFLF', 'FlateSP'];

const splitTok = (text) => text.split(/(\s+)/); // tokens at even indices, separators at odd
const tokIdx = (parts) => parts.map((_, i) => i).filter((i) => i % 2 === 0 && parts[i] !== '');
const pickPart = (m, r) => (m.parts.length ? r.int(m.parts.length) : -1);
const editText = (m, r, f) => {
  const pi = pickPart(m, r);
  if (pi < 0) return null;
  const parts = splitTok(m.parts[pi].text);
  const idx = tokIdx(parts);
  const res = f(parts, idx, pi);
  m.parts[pi].text = parts.join('');
  return res;
};
const insertAt = (parts, idx, r, text) => {
  const at = idx.length ? idx[r.int(idx.length)] : 0;
  parts[at] = text + ' ' + parts[at];
  return at;
};
const MATRICES = ['1 0 0 1 0 0', '2 0 0 2 0 0', '0.5 0 0 0.5 0 0', '1 0 0 -1 0 0', '-1 0 0 1 0 0', '0 1 -1 0 0 0', '0 1 1 0 0 0', '1 0 0.5 1 0 0', '1 0.5 0 1 0 0', '1 0 0 1 1 1', '1 0 0 1 1.5 0', '1 0 0 1 -1 -1', '1 0 0 1 0 1.001', '0 0 0 0 0 0', '1 0 0 1 100 100', '600 0 0 840 0 0', '0 -1 1 0 0 0', '1 0 -0.5 1 0 0', '100000 0 0 100000 0 0', '0.00001 0 0 0.00001 0 0', '100001 0 0 100001 0 0', '0.000009 0 0 0.000009 0 0', '1 0 0 1 100000 0', '1 0 0 1 -100001 0'];
const PAGE_KEYS = {
  Annots: ['[ ]', '[]', '[@thumb]'],
  CropBox: ['[0 0 600 840]', '[10 10 590 830]', '[0 0 595.2 841.68]', '[1 1 599 839]', '[1.5 0 600 840]', '[0 0 0 0]', '[-0.5 0 600 840]', '[-1 0 599.02 840]', '[0 -1 600 839.02]', '[0.5 0 0.5 840]', '[600 840 0 0]'],
  UserUnit: ['1', '2', '1.0', '0.5'],
  Rotate: ['0', '90', '180', '270', '45', '360', '-90', '90.0', '/R', '450', '-360', '-450', '720', '2147483970', '-2147483790', '4294967386'],
  AA: ['<< >>'], OC: ['<< >>'], Group: ['<< /S /Transparency >>'], Trans: ['<< /S /Wipe >>'], Metadata: ['@thumb'], PieceInfo: ['<< >>'], LastModified: ['(D:2026)'], B: ['[ ]'], Dur: ['3'], ID: ['(x)'], PZ: ['1'], Tabs: ['/S'], StructParents: ['0'], BleedBox: ['[0 0 1 1]'], TrimBox: ['[0 0 1 1]'], ArtBox: ['[0 0 1 1]'], Foo: ['1'], Contents2: ['1'], Thumb: ['@image', '@thumb'], MediaBox: ['[0 0 600 840]', '[0 0 595.2 841.68]', '[0 0 1 1]', '[600 840 0 0]', '[0 0 600 840 1]', '[0 0]', '[0 0 0 840]', '[0 0 3 3]', '[0 0 2 2]', '[0 0 14400 14400]', '[0 0 14401 840]', '[14000 0 14600 840]', '[4294967296 0 4294967896 840]'],
};
const IMAGE_KEYS = {
  OC: ['<< /Type /OCG >>'], Decode: ['[1 0 1 0 1 0]', '[0 1]'], SMask: ['@thumb'], Mask: ['[0 10]', '@thumb'], ImageMask: ['true', 'false'], Interpolate: ['true', 'false'], Intent: ['/Perceptual', '/Foo'], Name: ['/Im0', '(x)'], Alternates: ['[ ]'], SMaskInData: ['1'], OPI: ['<< >>'], ID: ['(x)'],
  DecodeParms: ['<< >>', '<< /ColorTransform 0 >>'],
  H: ['112', '56'], IM: ['true', 'false'], BPC: ['8', '1'],
  BitsPerComponent: ['8', '4', '1', '16', '8.0', '7'],
  ColorSpace: ['/DeviceRGB', '/DeviceGray', '/DeviceCMYK', '[/ICCBased @icc]', '[/CalRGB << >>]', '/Pattern', '[/Indexed /DeviceRGB 1 <000000ffffff>]'],
  Filter: ['/DCTDecode', '[/DCTDecode]', '/DCT', '/FlateDecode', '[/FlateDecode /DCTDecode]', '/JPXDecode', '/JBIG2Decode', '[/DCTDecode /DCTDecode]', 'null', '/CCITTFaxDecode'],
  Width: ['40', '0', '20000', '20001', '1', '-1', '40.5'],
  Height: ['56', '0', '20000', '2001', '20001', '1', '-1'],
  Subtype: ['/Image', '/Form', '/PS'], Type: ['/XObject'],
};

const MUTATORS = {
  delTok: (m, r) => editText(m, r, (p, idx) => (idx.length ? (p[idx[r.int(idx.length)]] = '', 'delete a token') : 'no token')),
  dupTok: (m, r) => editText(m, r, (p, idx) => { if (!idx.length) return 'no token'; const i = idx[r.int(idx.length)]; p[i] = p[i] + ' ' + p[i]; return 'duplicate a token'; }),
  swapTok: (m, r) => editText(m, r, (p, idx) => { if (idx.length < 2) return 'no tokens'; const a = idx[r.int(idx.length)]; const b = idx[r.int(idx.length)]; [p[a], p[b]] = [p[b], p[a]]; return 'swap two tokens'; }),
  insOp: (m, r) => editText(m, r, (p, idx) => { const op = r.pick(OPERATORS); const nargs = r.int(7); const args = Array.from({ length: nargs }, () => (r.chance(0.8) ? r.pick(NUMS) : '/' + r.pick(NAMES))).join(' '); insertAt(p, idx, r, `${args} ${op}`); return `insert ${op} with ${nargs} operands`; }),
  numTweak: (m, r) => editText(m, r, (p, idx) => { const ni = idx.filter((i) => /^[-+.\d]/.test(p[i])); if (!ni.length) return 'no number'; const i = ni[r.int(ni.length)]; const old = p[i]; p[i] = r.pick(NUMS); return `number ${old} -> ${p[i]}`; }),
  nameSwap: (m, r) => editText(m, r, (p, idx) => { const ni = idx.filter((i) => p[i].startsWith('/')); if (!ni.length) return 'no name'; const i = ni[r.int(ni.length)]; const old = p[i]; p[i] = '/' + r.pick(NAMES); return `name ${old} -> ${p[i]}`; }),
  comment: (m, r) => {
    const pi = pickPart(m, r);
    if (pi < 0) return 'no part';
    const end = r.pick(['\n', '\r', '\r\n', '', '', '\n']);
    const c = r.pick(['% c', '%', '% q BT (x) Tj', '%% /Im0 Do']) + end;
    const t = m.parts[pi].text;
    const where = r.pick(['start', 'end', 'operands', 'do', 'next']);
    const shown = `${JSON.stringify(c)} in part ${pi}`;
    if (where === 'start') { m.parts[pi].text = c + t; return `comment ${shown} at the start`; }
    if (where === 'end') { m.parts[pi].text = t + c; return `comment ${shown} at the end`; }
    if (where === 'next') { m.parts[pi].text = t + c; if (pi + 1 < m.parts.length && r.chance(0.5)) m.parts[pi + 1].text = r.pick(['\n', '\r', ' ']) + m.parts[pi + 1].text; return `comment ${shown} at the end, the next part after white space`; }
    const spots = [...t.matchAll(where === 'do' ? /(?=\/[A-Za-z0-9]+\s+Do)/g : /[ \n]+/g)].map((x) => x.index + x[0].length);
    if (!spots.length) { m.parts[pi].text = t + c; return `comment ${shown} at the end (no place inside)`; }
    const at = spots[r.int(spots.length)];
    m.parts[pi].text = t.slice(0, at) + c + t.slice(at);
    return `comment ${shown} ${where === 'do' ? 'before Do' : 'between tokens'}`;
  },
  junk: (m, r) => editText(m, r, (p, idx) => { const j = r.pick(JUNK); insertAt(p, idx, r, j); return `insert junk ${JSON.stringify(j)}`; }),
  nest: (m, r) => { const k = r.int(13); const i = m.parts.length - 1; if (i < 0) return 'no part'; m.parts[i].text = 'q '.repeat(k) + m.parts[i].text + ' Q'.repeat(k + (r.chance(0.1) ? 1 : 0)); return `nest ${k} q`; },
  extraQ: (m, r) => editText(m, r, (p, idx) => { const k = 1 + r.int(3); const w = r.pick(['q', 'Q']); insertAt(p, idx, r, Array(k).fill(w).join(' ')); return `insert ${k} ${w}`; }),
  extraDo: (m, r) => { const name = r.pick(['Im0', 'Mk0', 'Im0', 'Fm0', 'Zz9']); if (name === 'Mk0' && !m.objs.mask) { m.objs.mask = maskObj(64, 90, r.pick(['ccitt', 'raw'])); m.resources.XObject.Mk0 = '@mask'; } const withCm = r.chance(0.6) ? `${r.pick(MATRICES)} cm ` : ''; const wrap = r.chance(0.7); const op = wrap ? `q ${withCm}/${name} Do Q` : `${withCm}/${name} Do`; return editText(m, r, (p, idx) => { insertAt(p, idx, r, op); return `extra Do /${name}`; }); },
  clip: (m, r) => { const c = r.pick(['0 0 600 840', '0 0 595.2 841.68', '-10 -10 700 900', '0 0 599.999 840', '10 10 100 100', '0 0 64 88', `${r.pick(NUMS)} ${r.pick(NUMS)} ${r.pick(NUMS)} ${r.pick(NUMS)}`]); const tail = r.pick(['W n', 'W n', 'W n', 'W* n', 'W', 'n', 'W f']); return editText(m, r, (p, idx) => { insertAt(p, idx, r, `${c} re ${tail}`); return `clip ${c} ${tail}`; }); },
  cm: (m, r) => { const mt = r.pick(MATRICES); return editText(m, r, (p, idx) => { insertAt(p, idx, r, `${mt} cm`); return `cm ${mt}`; }); },
  splitPart: (m, r) => { const pi = pickPart(m, r); if (pi < 0) return 'no part'; const t = m.parts[pi].text; const at = r.int(t.length + 1); const a = { ...m.parts[pi], text: t.slice(0, at) }; const b = { ...m.parts[pi], text: t.slice(at), filter: r.pick(FILTERS.slice(0, 2)) }; m.parts.splice(pi, 1, a, b); return `split part ${pi} at ${at}`; },
  manyParts: (m, r) => { const n = r.pick([0, 1, 2, 15, 16, 17, 64, 200, 1000]); const filler = () => ({ text: r.pick(['\n', '% p\n', ' ', '', '\t']), filter: r.pick([null, null, 'Flate']), length: 'direct' }); const real = m.parts; if (n === 0) { m.parts = []; return 'contents with 0 parts'; } const out = []; const keepAt = r.int(Math.max(n, 1)); for (let i = 0; i < n; i++) out.push(i === keepAt && real.length === 1 ? real[0] : filler()); if (real.length !== 1) { out.length = 0; const total = n; const at = r.int(total); for (let i = 0; i < total; i++) { if (i === at) out.push(...real); else out.push(filler()); } } m.parts = out; return `contents array of ${out.length} parts`; },
  partFilter: (m, r) => { const pi = pickPart(m, r); if (pi < 0) return 'no part'; const f = r.pick(FILTERS); m.parts[pi].filter = f; if (r.chance(0.2)) m.parts[pi].dict = { DecodeParms: r.pick(['<< /Predictor 1 >>', '<< /Predictor 12 /Columns 4 >>', 'null']) }; return `part ${pi} filter ${JSON.stringify(f)}`; },
  pageKey: (m, r) => { const k = r.pick(Object.keys(PAGE_KEYS)); if (r.chance(0.2) && k in m.page) { delete m.page[k]; return `drop page key ${k}`; } const v = r.pick(PAGE_KEYS[k]); m.page[k] = v; return `page /${k} ${v}`; },
  imgKey: (m, r) => { const d = m.objs.image && m.objs.image.dict; if (!d) return 'no image'; const k = r.pick(Object.keys(IMAGE_KEYS)); if (r.chance(0.2) && k in d) { delete d[k]; return `drop image key ${k}`; } const v = r.pick(IMAGE_KEYS[k]); d[k] = v; return `image /${k} ${v}`; },
  box: (m, r) => { const key = r.pick(['MediaBox', 'CropBox']); const holder = key in m.page ? m.page : key in m.pagesDict ? m.pagesDict : m.page; const cur = (holder[key] ?? m.page.MediaBox ?? '[0 0 600 840]').replace(/[[\]]/g, '').trim().split(/\s+/).map(Number); if (cur.length !== 4 || cur.some(Number.isNaN)) return 'box not numbers'; const i = r.int(4); const delta = r.pick([0.5, -0.5, 1, -1, 1.001, -1.001, 2, -2, 100, -100]); cur[i] += delta; holder[key] = `[${cur.map((v) => +v.toFixed(4)).join(' ')}]`; return `${key} edge ${i} ${delta > 0 ? '+' : ''}${delta}`; },
  cropFraction: (m, r) => {
    // a crop box a fraction of a point off the media box on one to four edges; sometimes the image moved with it
    const mb = (m.page.MediaBox ?? m.pagesDict.MediaBox ?? '').replace(/[[\]]/g, '').trim().split(/\s+/).map(Number);
    if (mb.length !== 4 || mb.some(Number.isNaN)) return 'no media box of numbers';
    const steps = [0.25, 0.5, 0.75, 0.99, 1, 1.01, 1.5, -0.25, -0.5, -0.99, -1, -1.01];
    const d = [0, 0, 0, 0];
    const edges = 1 + r.int(4);
    for (let k = 0; k < edges; k++) d[r.int(4)] = r.pick(steps);
    // positive: inwards
    const crop = [mb[0] + d[0], mb[1] + d[1], mb[2] - d[2], mb[3] - d[3]].map((v) => +v.toFixed(4));
    m.page.CropBox = `[${crop.join(' ')}]`;
    let moved = '';
    const dm = m.parts.length ? m.parts[m.parts.length - 1] : null;
    const cm = dm && /(-?[\d.]+) 0 0 (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) cm/.exec(dm.text);
    if (cm && r.chance(0.5)) {
      const how = r.pick(['onto the crop box', 'past the crop box']);
      const e = how === 'onto the crop box' ? 0 : r.pick([0.5, 0.99, 1, 1.01]);
      const t = [crop[0] + e, crop[1] + e, crop[2] - e, crop[3] - e];
      dm.text = dm.text.replace(cm[0], `${+(t[2] - t[0]).toFixed(4)} 0 0 ${+(t[3] - t[1]).toFixed(4)} ${+t[0].toFixed(4)} ${+t[1].toFixed(4)} cm`);
      moved = `, the image ${how}${e ? ` by ${e}` : ''}`;
    }
    return `CropBox ${m.page.CropBox}${moved}`;
  },
  ctmJitter: (m, r) => { const dm = m.parts.length ? m.parts[m.parts.length - 1] : null; if (!dm) return 'no part'; const parts = splitTok(dm.text); const ci = parts.findIndex((t, i) => i % 2 === 0 && t === 'cm'); if (ci < 0) return 'no cm'; let j = ci; const idx = []; while (j > 0 && idx.length < 6) { j -= 1; if (j % 2 === 0 && parts[j] !== '') idx.push(j); } const target = idx[r.int(idx.length)]; if (target === undefined || !/^[-+.\d]/.test(parts[target])) return 'cm operand not numeric'; const delta = r.pick([0.5, -0.5, 1, -1, 1.001, -1.001, 2, -2, 0.0001]); const old = parts[target]; parts[target] = String(+(Number(old) + delta).toFixed(4)); dm.text = parts.join(''); return `cm operand ${old} ${delta > 0 ? '+' : ''}${delta}`; },
  refs: (m, r) => { const which = r.int(5); if (which === 0) { m.page.Contents = r.pick(['99999 0 R', '[@c0 99999 0 R]', '@c0', '[@c1 @c0]', '[@c0 @c0]']); return `/Contents ${m.page.Contents}`; } if (which === 1) { const v = r.pick(['@thumb', '99999 0 R', '@c0']); m.resources.XObject.Im0 = v; return `/Im0 -> ${v}`; } if (which === 2) { m.page.Resources = r.pick(['99999 0 R', '<< >>', '<< /XObject << /Im0 @image >> >>']); return `page /Resources ${m.page.Resources}`; } if (which === 3) { m.resources.XObject = '<< >>'; return '/XObject empty'; } m.objs.image.dict.ColorSpace = r.pick(['[/ICCBased @thumb]', '[/ICCBased 99999 0 R]']); return `image colour space ${m.objs.image.dict.ColorSpace}`; },
  rotate: (m, r) => { m.page.Rotate = r.pick(PAGE_KEYS.Rotate); return `Rotate ${m.page.Rotate}`; },
  length: (m, r) => { const names = [...Object.keys(m.objs).filter((k) => k === 'image' || k === 'mask'), ...m.parts.map((_, i) => 'c' + i)]; const n = r.pick(names); let mode = r.pick(['indirect', 1, -1, 2, -2, 0, 'direct', 'indirect']); if (typeof mode === 'number' && mode < 0 && (/^c\d+$/.test(n) ? m.parts[Number(n.slice(1))].text.length < 12 || m.parts[Number(n.slice(1))].filter != null : false)) mode = 2; if (n.startsWith('c') && /^c\d+$/.test(n)) m.parts[Number(n.slice(1))].length = mode; else if (m.objs[n].plain === undefined) m.objs[n].length = mode; else return 'plain object'; return `${n} /Length mode ${mode}`; },
  damage: (m, r) => { const names = ['image', 'page', 'resources', ...m.parts.map((_, i) => 'c' + i)]; m.shadow = [r.pick(names)]; return `define ${m.shadow[0]} twice`; },
  inherit: (m, r) => { const keys = ['MediaBox', 'Resources', 'Rotate', 'CropBox'].filter((k) => k in m.page); if (!keys.length) return 'nothing to move'; const k = r.pick(keys); m.pagesDict[k] = m.page[k]; if (r.chance(0.85)) delete m.page[k]; return `move ${k} to /Pages`; },
  largeString: (m, r) => { const n = 1024 * 1024 * (1 + r.int(6)); const lit = r.chance(0.5) ? '(' + 'A'.repeat(n) + ')' : '<' + '41'.repeat(n) + '>'; m.objs.str = { plain: lit }; const where = r.pick([0, 1, 2, 4]); if (where === 0) m.page.LastModified = '@str'; else if (where === 1) m.objs.image.dict.Name = '@str'; else if (where === 2) m.resources.Extra = '@str'; else if (where === 3) m.objs.image.length = { ref: 'str' }; else m.page.Metadata = '@str'; return `large string by reference (${(n / 1048576) | 0} MB, place ${where})`; },
  swapImage: (m, r) => { const [w, h] = r.pick([[40, 56], [1, 1], [64, 88], [8, 8], [20000, 2000]]); const cs = r.pick(['gray', 'rgb', 'icc1', 'icc3']); const small = w * h < 100000; if (small) setImage(m, w, h, cs); else { m.objs.image.dict.Width = String(w); m.objs.image.dict.Height = String(h); } if (!small) return `image dictionary ${w} x ${h} (JPEG left small)`; return `image ${w} x ${h} ${cs}`; },
  addMask: (m, r) => { const kind = r.pick(['ccitt', 'raw']); m.objs.mask = maskObj(64, 90, kind); const [x, y, w, h] = r.pick([[50, 60, 200, 300], [0, 0, 600, 840], [-5, 0, 50, 50], [500, 700, 200, 200], [10, 10, 1, 1]]); const g = r.pick(['', '0.016 g ', '2 g ']); m.resources.XObject.Mk0 = '@mask'; const t = `q ${g}${w} 0 0 ${h} ${x} ${y} cm /Mk0 Do Q`; if (r.chance(0.2)) { m.parts[m.parts.length - 1].text = t + ' ' + m.parts[m.parts.length - 1].text; return 'mask painted first'; } m.parts[m.parts.length - 1].text += ' ' + t; if (r.chance(0.3)) m.objs.mask.dict = { ...m.objs.mask.dict, ...r.pick([{ Decode: '[1 0]' }, { BitsPerComponent: '8' }, { Filter: '/FooDecode' }, { Filter: '[/CCITTFaxDecode]' }, { ColorSpace: '/DeviceGray' }, { Interpolate: 'true' }, { SMask: '@thumb' }]) }; return `mask ${kind} at ${x} ${y} ${w} ${h}`; },
  maskFilter: (m, r) => { if (!m.objs.mask) return 'no mask'; m.objs.mask.dict.Filter = r.pick(['/CCITTFaxDecode', '/FlateDecode', '/JBIG2Decode', '/RunLengthDecode', '/LZWDecode', '/DCTDecode', '/FooDecode', '[/FlateDecode /CCITTFaxDecode]']); return `mask filter ${m.objs.mask.dict.Filter}`; },
  // the size of the mask and the parameters of its filter, at and past the bounds (the data is left as it is)
  maskSize: (m, r) => { if (!m.objs.mask) return 'no mask'; const [w, h] = r.pick([['20000', '2000'], ['20001', '16'], ['8000', '5001'], ['46341', '46341'], ['3000000000', '64'], ['64', '90'], ['100000', '100000']]); Object.assign(m.objs.mask.dict, { Width: w, Height: h }); return `mask ${w} x ${h}`; },
  maskParms: (m, r) => { if (!m.objs.mask) return 'no mask'; const v = r.pick(['<< /K -1 /Columns 64 >>', '<< /K -1 /Columns 64 /Rows 90 >>', '<< /K 0 /Columns 64 /BlackIs1 true >>', '<< >>', '<< /K -1.0 /Columns 64 >>', '<< /K -1 /Columns 64.0 >>', '<< /K -1 /Columns 4294967360 >>', '<< /K -2 /Columns 64 >>', '<< /Columns 20001 >>', '<< /K -1 /Rows -1 >>', '<< /BlackIs1 1 >>', '<< /Predictor 12 >>', '[ << /K -1 /Columns 64 >> ]', null]); if (v === null) delete m.objs.mask.dict.DecodeParms; else m.objs.mask.dict.DecodeParms = v; return `mask parameters ${v}`; },
  // what the mask's data is read with against the mask's own size: /Columns and /Rows that are and are not /Width and /Height, the switches, a JBIG2 page of the same and of another size
  maskDataSize: (m, r) => {
    const [w, h] = r.pick([[64, 90], [128, 90], [1728, 90], [64, 45]]);
    const fresh = !m.objs.mask;
    if (fresh) { m.resources.XObject.Mk0 = '@mask'; m.parts[m.parts.length - 1].text += ' q 0.016 g 200 0 0 300 50 60 cm /Mk0 Do Q'; }
    if (r.chance(0.3)) {
      const [pw, ph] = r.pick([[w, h], [w, h], [w, h], [w * 2, h], [w >> 1, h], [w, h + 1], [w, h - 1]]);
      m.objs.mask = maskObj(w, h, 'jbig2');
      m.objs.mask.data = makeJbig2(Math.min(w, pw), Math.min(h, ph), pw, ph);
      return `JBIG2 mask ${w} x ${h}, its page ${pw} x ${ph}${fresh ? ' (added)' : ''}`;
    }
    m.objs.mask = maskObj(w, h, 'ccitt');
    const v = r.pick([`<< /K -1 /Columns ${w} >>`, `<< /K -1 /Columns ${w} /Rows ${h} >>`, `<< /K -1 /Columns ${w} /BlackIs1 true >>`, `<< /K -1 /Columns ${w} /EncodedByteAlign true >>`, `<< /K -1 /Columns ${w} /EndOfLine false /EndOfBlock true >>`,
      `<< /K -1 /Columns ${w + 1} >>`, `<< /K -1 /Columns ${w - 1} >>`, `<< /K -1 /Columns ${w * 2} >>`, `<< /K -1 /Columns ${w >> 1} >>`, '<< /K -1 /Columns 64 >>', '<< /K -1 >>', '<< >>', null,
      `<< /K -1 /Columns ${w} /Rows ${h - 1} >>`, `<< /K -1 /Columns ${w} /Rows ${h + 1} >>`, `<< /K -1 /Columns ${w} /Rows 0 >>`, `<< /K -1 /Columns ${w} /EndOfLine true >>`, `<< /K -1 /Columns ${w} /EndOfBlock false >>`, `<< /K -1 /Columns ${w} /Rows ${h} /EndOfBlock false >>`]);
    if (v === null) delete m.objs.mask.dict.DecodeParms; else m.objs.mask.dict.DecodeParms = v;
    return `CCITT mask ${w} x ${h} with parameters ${v}${fresh ? ' (added)' : ''}`;
  },
  // the JPEG's own header against the dictionary: a size one off, a second frame header, a scan header past the cap, components that do not fit
  jpegFrame: (m, r) => {
    const o = m.objs.image;
    if (!o || !o.data) return 'no image';
    const d = Buffer.from(o.data);
    const at = sofAt(d);
    if (at < 0) return 'no frame header';
    const what = r.int(9);
    const frame = () => Buffer.from(d.subarray(at, at + 2 + d.readUInt16BE(at + 2)));
    if (what === 0) { d.writeUInt16BE(d.readUInt16BE(at + 7) + r.pick([1, -1]), at + 7); o.data = d; return 'frame width one off'; }
    if (what === 1) { d.writeUInt16BE(d.readUInt16BE(at + 5) + r.pick([1, -1]), at + 5); o.data = d; return 'frame height one off'; }
    if (what === 2) { o.dict.Width = String(Number(o.dict.Width) + r.pick([1, -1])); return `image /Width ${o.dict.Width} (JPEG as it was)`; }
    if (what === 3) { const again = frame(); if (r.chance(0.5)) again.writeUInt16BE(again.readUInt16BE(7) * 2, 7); o.data = Buffer.concat([d.subarray(0, at + again.length), again, d.subarray(at + again.length)]); return 'a second frame header'; }
    if (what === 4) { const n = r.pick([60000, 65535]); const pad = Buffer.alloc(2 + n, 0x20); pad[0] = 0xff; pad[1] = 0xe1; pad.writeUInt16BE(n, 2); o.data = Buffer.concat([d.subarray(0, 2), pad, d.subarray(2)]); return `application data of ${n} bytes first`; }
    if (what === 5) { o.dict.ColorSpace = r.pick(['/DeviceGray', '/DeviceRGB']); return `image /ColorSpace ${o.dict.ColorSpace} (JPEG as it was)`; }
    if (what === 6) { d[at + 1] = r.pick([0xc1, 0xc2, 0xc3, 0xc9]); o.data = d; return `frame marker ${d[at + 1].toString(16)}`; }
    if (what === 7) { o.data = progressive(d); return 'a progressive JPEG'; }
    o.data = Buffer.concat([d.subarray(0, at), d.subarray(at + frame().length)]); return 'no frame header';
  },
  // a /ColorSpace entry in the page's resources: default colour spaces, a named space, an empty dictionary
  resourceSpaces: (m, r) => {
    if (typeof m.resources !== 'object') return 'resources not a dictionary of the model';
    if ('ColorSpace' in m.resources && r.chance(0.3)) { delete m.resources.ColorSpace; return 'drop the resources /ColorSpace'; }
    const space = r.pick(['/DeviceGray', '/DeviceRGB', '/DeviceCMYK', '[/Indexed /DeviceRGB 0 <ff0000>]', '[/CalRGB << /WhitePoint [0.9505 1 1.089] >>]', '[/ICCBased @icc]']);
    const v = r.pick([{ DefaultRGB: space }, { DefaultGray: space }, { DefaultCMYK: space }, { DefaultRGB: space, DefaultGray: space }, { Cs1: space }, '<< >>', 'null', '7']);
    m.resources.ColorSpace = v;
    return `resources /ColorSpace ${typeof v === 'string' ? v : `<< ${Object.entries(v).map(([k, x]) => `/${k} ${x}`).join(' ')} >>`}`;
  },
  // the dictionary of the ICC profile: its alternate, its filter, other keys
  iccProfile: (m, r) => {
    if (!m.objs.icc || m.objs.icc.data === undefined) { const d = m.objs.image && m.objs.image.dict; if (!d || !/^\d+$/.test(d.Width ?? '') || !/^\d+$/.test(d.Height ?? '') || Number(d.Width) * Number(d.Height) > 100000) return 'no image to give a profile'; setImage(m, Number(d.Width), Number(d.Height), r.pick(['icc1', 'icc3'])); }
    const o = m.objs.icc;
    const what = r.int(4);
    if (what === 0) {
      const v = r.pick(['/DeviceGray', '/DeviceRGB', '/DeviceCMYK', '[/Indexed /DeviceGray 0 <ff>]', '[/Indexed /DeviceRGB 0 <ffffff>]', '[/Lab << /WhitePoint [0.9505 1 1.089] >>]', '[/CalGray << /WhitePoint [0.9505 1 1.089] /Gamma 4 >>]', '[/DeviceRGB]', '[/ICCBased @icc]', 'null', '/Pattern', null]);
      if (v === null) delete o.dict.Alternate; else o.dict.Alternate = v;
      return `profile /Alternate ${v ?? 'removed'}`;
    }
    if (what === 1) {
      const f = r.pick(['none', '/FlateDecode', '[/FlateDecode]', '/Fl', '/ASCIIHexDecode', '/LZWDecode', 'null']);
      o.flate = false;
      delete o.dict.Filter;
      if (f === 'none') return 'profile without a filter';
      o.data = f === '/ASCIIHexDecode' ? Buffer.from(Buffer.from(o.data).toString('hex') + '>', 'latin1') : f === '/LZWDecode' || f === 'null' ? Buffer.from(o.data) : deflateSync(Buffer.from(o.data));
      o.dict.Filter = f;
      return `profile /Filter ${f}`;
    }
    if (what === 2) { const [k, v] = r.pick([['Range', '[0 1 0 1 0 1]'], ['Range', '[0 1]'], ['Metadata', '@thumb'], ['DecodeParms', '<< >>'], ['DecodeParms', '<< /Predictor 12 /Columns 4 >>'], ['Name', '/P'], ['Type', '/ICC'], ['Intent', '/Perceptual'], ['DL', '132']]); o.dict[k] = v; return `profile /${k} ${v}`; }
    o.dict.N = r.pick(['1', '3', '4', '2', '0', '3.0']);
    return `profile /N ${o.dict.N}`;
  },
  encrypt: (m) => { m.encrypt = true; return 'encrypt'; },
  toggleLayout: (m, r) => { if (r.chance(0.5)) { m.contentsArray = !m.contentsArray; return `contents array ${m.contentsArray}`; } m.resourcesInline = !m.resourcesInline; return `resources inline ${m.resourcesInline}`; },
  parent: (m, r) => { const v = r.pick(['@pages', '2 0 R', '@resources', '@image', '@page', '99 0 R', '<< /Type /Pages /Rotate 90 >>', 'null', null]); if (r.chance(0.2)) { m.pagesDict.Parent = v ?? '@page'; return `/Parent ${m.pagesDict.Parent} on the root`; } if (v === null) delete m.page.Parent; else m.page.Parent = v; return `page /Parent ${v ?? 'removed'}`; },
  tree: (m, r) => {
    const what = r.int(6);
    if (what === 0) { m.pagesDict.Count = r.pick(['0', '1', '2', '5', '1.0', '-1', '/One', 'null']); return `root /Count ${m.pagesDict.Count}`; }
    if (what === 1) { m.pagesDict.Type = r.pick(['/Pages', '/Page', '/Foo', 'null', undefined]); return `root /Type ${m.pagesDict.Type}`; }
    if (what === 2) { const v = r.pick(['/Page', '/Pages', '/Foo', 'null', null]); if (v === null) delete m.page.Type; else m.page.Type = v; return `page /Type ${v}`; }
    if (what === 3) { m.kidsExtra = r.pick(['@page', '7', 'null', '@image', '99 0 R', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents [ ] >>']); if (r.chance(0.5)) m.pagesDict.Count = String(m.leadingPages + 2 + m.trailingPages); return `kids also ${m.kidsExtra}`; }
    if (what === 4) { m.page.Kids = r.pick(['[ ]', 'null', '[ @page ]']); return `page /Kids ${m.page.Kids}`; }
    m.midNode = true; if (m.page.Parent === '@pages') m.page.Parent = '@mid';
    if (r.chance(0.6)) { const k = r.pick(['Count', 'Type', 'Parent']); m.midDict = { [k]: r.pick({ Count: ['0', '1', '2', '1.0', undefined], Type: ['/Pages', '/Page', '/Foo', undefined], Parent: ['2 0 R', '@page', '@mid', '99 0 R', undefined] }[k]) }; return `a node above the page with /${k} ${m.midDict[k]}`; }
    return 'a node above the page';
  },
  shadowInherited: (m, r) => {
    const k = r.pick(['Resources', 'MediaBox', 'CropBox', 'Rotate']);
    const good = k in m.page ? m.page[k] : k === 'CropBox' ? m.page.MediaBox : k === 'Rotate' ? '90' : undefined;
    if (good === undefined) return 'nothing to shadow';
    m.pagesDict[k] = good;
    m.page[k] = r.pick(['null', '7', '/Name', '[ ]', '[0 0 1]', '<< >>']);
    return `page /${k} ${m.page[k]} over a usable one above`;
  },
  morePages: (m, r) => { m.leadingPages = r.int(3); m.trailingPages = r.int(3); return `${m.leadingPages} pages before, ${m.trailingPages} after`; },
  version: (m, r) => { m.version = r.pick(['1.0', '1.4', '1.7']); return `version ${m.version}`; },
};
// how often each mutator is picked (the big ones are rare)
const WEIGHTS = { largeString: 0.4, damage: 1, encrypt: 0.3, manyParts: 1.5, swapImage: 1, version: 0.3, morePages: 0.6, parent: 1, tree: 2, shadowInherited: 1, comment: 3, cropFraction: 2 };
const NAMES_W = Object.keys(MUTATORS).flatMap((k) => Array(Math.round((WEIGHTS[k] ?? 3) * 10)).fill(k));

/** Accepted fixtures that are not bases: the large one, and two added later (so that a seed keeps naming the same mutants). */
const LEFT_OUT = new Set(['ok-jpeg-application-data-first', 'ok-jpeg-64-segments', 'ok-mask-at-the-caps', 'ok-mediabox-side-14400', 'ok-mediabox-from-minus-14400', 'ok-size-40mp', 'ok-image-data-cut', 'ok-metadata-stream-damaged', 'ok-content-flate-then-lf', 'ok-content-flate-then-cr', 'ok-content-flate-then-crlf', 'ok-content-flate-length-takes-line-end']);

let POOL;
/** The accepted fixtures the mutants start from (without the 40 MP one). */
export function basePool() {
  POOL ??= fixtures().filter((f) => f.expect === 'ok' && f.group !== 'objstm' && !LEFT_OUT.has(f.id));
  return POOL;
}

/** Mutant `index` of `seed`: `{ id, baseId, steps, desc, model, options, bytes, verdict }`. */
export function mutantAt(seed, index) {
  const r = rng(mix(seed, index));
  const pool = basePool();
  const base = pool[r.int(pool.length)];
  const model = structuredClone(base.model);
  const options = { ...base.options };
  const steps = [];
  const n = 1 + r.int(3);
  for (let i = 0; i < n; i++) {
    const name = r.pick(NAMES_W);
    let d;
    try {
      d = MUTATORS[name](model, r);
    } catch (err) {
      d = `(skipped: ${err.message})`;
    }
    steps.push(`${name}: ${d ?? 'done'}`);
  }
  if (model.leadingPages !== undefined && options.pageIndex === undefined && model.leadingPages !== base.model.leadingPages && r.chance(0.7)) options.pageIndex = model.leadingPages;
  if (r.chance(0.03)) options.pageIndex = r.pick([1, 2, 5, -1, 1.5]);
  const out = { id: `m${seed}-${index}`, seed, index, baseId: base.id, steps, desc: `${base.id} + ${steps.join('; ')}`, model, options };
  let cached;
  let v;
  Object.defineProperty(out, 'bytes', { get: () => (cached ??= new Uint8Array(buildPdf(model).bytes)) });
  Object.defineProperty(out, 'verdict', { get: () => (v ??= oracle(model, options)) });
  return out;
}

export function* mutants({ seed = 1, count = 10000, start = 0 } = {}) {
  for (let i = start; i < start + count; i++) yield mutantAt(seed, i);
}
