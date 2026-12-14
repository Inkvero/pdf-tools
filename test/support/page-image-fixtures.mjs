// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Generated fixtures for `readPageImage`: one per accepted shape, and one per refusal reason and per rule.
// Nothing here comes from a real file. Names are neutral (`/Im0`, `/Mk0`, the comment `% page`).
//
// `fixtures()` returns a list of `{ id, group, desc, expect, options, model, bytes() }`. `bytes()` builds the
// file when called, so the large ones cost nothing until used. `expect` is one of
//   'ok'                          ok: true, and the result equals `oracle(model, options).expected`
//   { reasons: [reason], detail? } ok: false with exactly this reason and detail (the documented order of checks)
//   { throws: [codes] }           a PdfToolsError with one of these codes
//   'either'                      the rules leave both answers open: ok:true must equal the oracle's result
//   'any'                         any outcome inside the limits; ok:true only if the oracle says in form

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import {
  buildPdf, draw, iccObj, imageObj, makeG4, makeJbig2, makeJpeg, maskObj, presetModel, setContent, setImage, wrapQ,
} from './page-image-build.mjs';

const R = (...reasons) => ({ reasons });
const THROWS = (...codes) => ({ throws: codes });
const W = 595.2;
const H = 841.68;

// ---------------------------------------------------------------------------------------------------------
// Preset starting points (each returns a fresh model)

/** The page box 600 x 840 (binary-exact, for the 1 pt boundary cases). */
export function exactBox() {
  const m = presetModel();
  m.page.MediaBox = '[0 0 600 840]';
  m.parts[1].text = wrapQ(draw(600, 840));
  return m;
}

/** One part: nested `q`, a clip `re W n`, `ri`, and a page box equal to the image size; ICC N 1; `/Rotate 0`. */
export function clipRi() {
  const m = presetModel();
  m.page = { Type: '/Page', Parent: '@pages', Resources: '@resources', Contents: '@contents', MediaBox: '[0 0 64 88]', Rotate: '0' };
  setImage(m, 64, 88, 'icc1');
  delete m.objs.thumb;
  m.objs.image.dict = { ...m.objs.image.dict, Interpolate: 'true', Intent: '/Perceptual' };
  setContent(m, 'q Q q 0 0 64 88 re W n /Perceptual ri q 64 0 0 88 0 0 cm /Im0 Do Q Q');
  return m;
}

/** One part, `ri`, a fractional Letter-size box that is not the image size; ICC N 3. */
export function fractional() {
  const m = presetModel();
  const bw = 612.1706;
  const bh = 790.9763;
  m.page = { Type: '/Page', Parent: '@pages', Resources: '@resources', Contents: '@contents', MediaBox: `[0 0 ${bw} ${bh}]` };
  setImage(m, 48, 62, 'icc3');
  delete m.objs.thumb;
  m.objs.image.dict = { ...m.objs.image.dict, Interpolate: 'true', Intent: '/Perceptual' };
  setContent(m, `q Q q /Perceptual ri q ${bw} 0 0 ${bh} 0 0 cm /Im0 Do Q Q`);
  return m;
}

/** Adds the stencil mask `Mk0` (G4 or none), painted after the image inside the page, with a `g`. */
export function withMask(m, filter = 'ccitt', w = 64, h = 90) {
  m.objs.mask = maskObj(w, h, filter);
  m.resources.XObject.Mk0 = '@mask';
  m.parts[m.parts.length - 1].text += `q 0.016 g ${draw(200, 300, 50, 60, 'Mk0')}Q\n`;
  return m;
}

const lastPart = (m) => m.parts[m.parts.length - 1];
/** Replace the drawing part's text. */
const drawText = (m, text) => {
  lastPart(m).text = text;
  return m;
};
const imgDict = (m, extra) => {
  Object.assign(m.objs.image.dict, extra);
  return m;
};
const dropKey = (obj, k) => {
  delete obj[k];
  return obj;
};
const pad = (m, total) => {
  // pad the first part (a comment) so that all parts together decode to `total` bytes
  const rest = m.parts.slice(1).reduce((n, p) => n + Buffer.byteLength(p.text, 'latin1'), 0);
  const need = total - rest - 2; // '%' and the final newline
  m.parts[0] = { text: '%' + 'x'.repeat(need) + '\n', filter: 'Flate', length: 'direct' };
  return m;
};

/** Where the frame header (SOF0) of a JPEG from the test writer begins. */
export const sofAt = (d) => d.indexOf(Buffer.from([0xff, 0xc0]));

/**
 * The JPEG `d` of the test writer as a progressive JPEG of the same flat grey: the frame marker SOF2, and one scan
 * of the DC coefficients alone (spectral selection 0 to 0; one bit a block and component), which leaves every
 * other coefficient 0.
 */
export function progressive(d) {
  const sof = sofAt(d);
  const sos = d.indexOf(Buffer.from([0xff, 0xda]));
  const components = d[sof + 9];
  const head = Buffer.from(d.subarray(0, sos + 2 + d.readUInt16BE(sos + 2)));
  head[sof + 1] = 0xc2;
  head[head.length - 2] = 0; // the last coefficient of the scan: only the DC one
  const blocks = Math.ceil(d.readUInt16BE(sof + 7) / 8) * Math.ceil(d.readUInt16BE(sof + 5) / 8) * components;
  const scan = Buffer.alloc(Math.ceil(blocks / 8));
  if (blocks % 8) scan[scan.length - 1] = (1 << (8 - (blocks % 8))) - 1;
  return Buffer.concat([head, scan, Buffer.from([0xff, 0xd9])]);
}

// ---------------------------------------------------------------------------------------------------------

export function fixtures() {
  const list = [];
  const add = (id, group, desc, model, expect, options) => {
    list.push({
      id, group, desc, expect, options: options ?? {}, model,
      bytes: () => new Uint8Array(buildPdf(model).bytes),
    });
  };
  const ed = (base, f) => {
    const m = base();
    f(m);
    return m;
  };
  const A = presetModel;
  const X = exactBox;

  // ===== accepted shapes =================================================================================
  add('ok-two-part-thumb', 'accepted', 'two-part /Contents: a leading comment and the picture; an undrawn /Thumb', A(), 'ok');
  add('ok-two-part-mask-g4', 'accepted', 'the same with `g` and a CCITT G4 stencil mask placed inside the page', withMask(A(), 'ccitt'), 'ok');
  add('ok-two-part-mask-raw', 'accepted', 'the same with a stencil mask that has no filter', withMask(A(), 'raw'), 'ok');
  add('ok-clip-ri-box-equals-image', 'accepted', 'clip `re W n`, `ri`, nested q, page box equal to the image size, ICC N 1', clipRi(), 'ok');
  add('ok-fractional-box-ri', 'accepted', '`ri` with a fractional Letter-size box, ICC N 3, /Interpolate and /Intent on the image', fractional(), 'ok');
  add('ok-icc-n1', 'accepted', 'ICCBased N 1', ed(A, (m) => setImage(m, 40, 56, 'icc1')), 'ok');
  add('ok-icc-n3', 'accepted', 'ICCBased N 3', ed(A, (m) => setImage(m, 40, 56, 'icc3')), 'ok');
  add('ok-icc-n1-no-alternate', 'accepted', 'ICCBased N 1, the profile without /Alternate', ed(A, (m) => { setImage(m, 40, 56, 'icc1'); delete m.objs.icc.dict.Alternate; }), 'ok');
  add('ok-icc-n3-no-alternate', 'accepted', 'ICCBased N 3, the profile without /Alternate', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); delete m.objs.icc.dict.Alternate; }), 'ok');
  add('ok-icc-profile-not-compressed', 'accepted', 'ICCBased N 3, the profile stream without a filter', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); m.objs.icc.flate = false; }), 'ok');
  add('ok-device-gray', 'accepted', 'DeviceGray', ed(A, (m) => setImage(m, 40, 56, 'gray')), 'ok');
  add('ok-length-indirect', 'accepted', 'indirect /Length on the image and on the content parts', ed(A, (m) => {
    m.objs.image.length = 'indirect';
    for (const p of m.parts) p.length = 'indirect';
  }), 'ok');
  for (const r of [90, 180, 270]) add(`ok-rotate-${r}`, 'accepted', `/Rotate ${r}`, ed(A, (m) => (m.page.Rotate = String(r))), 'ok');
  add('ok-rotate-minus-90', 'accepted', '/Rotate -90 is 270', ed(A, (m) => (m.page.Rotate = '-90')), 'ok');
  add('ok-rotate-360', 'accepted', '/Rotate 360 is 0', ed(A, (m) => (m.page.Rotate = '360')), 'ok');
  add('ok-rotate-inherited', 'accepted', '/Rotate, /MediaBox and /Resources only on the /Pages node', ed(A, (m) => {
    m.pagesDict = { Rotate: '90', MediaBox: m.page.MediaBox, Resources: '@resources' };
    delete m.page.Rotate;
    delete m.page.MediaBox;
    delete m.page.Resources;
  }), 'ok');
  add('ok-resources-inline', 'accepted', '/Resources written inside the page dictionary', ed(A, (m) => (m.resourcesInline = true)), 'ok');
  add('ok-single-part-array', 'accepted', '/Contents an array of one part', ed(A, (m) => { setContent(m, m.parts[1].text); m.contentsArray = true; }), 'ok');
  add('ok-trailing-bytes-after-eoi', 'accepted', 'two bytes after the JPEG end marker inside /Length are returned as stored', ed(A, (m) => (m.objs.image.data = makeJpeg(40, 56, 3, [0x0a, 0x00]))), 'ok');
  add('ok-image-data-cut', 'accepted', 'the JPEG cut off in the middle of its scan: the image data is returned as stored, not checked', ed(A, (m) => { const whole = makeJpeg(40, 56, 3); m.objs.image.data = whole.subarray(0, whole.length - 12); }), 'ok');
  add('ok-metadata-stream-damaged', 'accepted', 'a metadata stream whose compressed data cannot be read: the page is read all the same', ed(A, (m) => {
    m.objs.xmp = { dict: { Type: '/Metadata', Subtype: '/XML', Filter: '/FlateDecode' }, data: Buffer.from('this is no compressed data at all'), length: 'direct' };
    m.catalogExtra = { Metadata: '@xmp' };
  }), 'ok');
  add('ok-annots-empty', 'accepted', '/Annots an empty array', ed(A, (m) => (m.page.Annots = '[ ]')), 'ok');
  add('ok-cropbox-equal', 'accepted', '/CropBox equal to the media box', ed(A, (m) => (m.page.CropBox = m.page.MediaBox)), 'ok');
  add('ok-cropbox-within-1pt', 'accepted', '/CropBox 1 pt inside the media box on every edge', ed(X, (m) => (m.page.CropBox = '[1 1 599 839]')), 'ok');
  add('ok-page-keys-listed', 'accepted', 'page keys from the whitelist that change nothing shown', ed(A, (m) => Object.assign(m.page, { BleedBox: m.page.MediaBox, TrimBox: m.page.MediaBox, ArtBox: m.page.MediaBox, Group: '<< /S /Transparency /CS /DeviceRGB >>', StructParents: '0', Tabs: '/S', PZ: '1', Dur: '5', LastModified: '(D:20260101000000Z)' })), 'ok');
  add('ok-userunit-1', 'accepted', '/UserUnit 1', ed(A, (m) => (m.page.UserUnit = '1')), 'ok');
  add('ok-edge-inset-1pt', 'accepted', 'every edge of the picture exactly 1 pt inside the box', ed(X, (m) => drawText(m, wrapQ(draw(598, 838, 1, 1)))), 'ok');
  add('ok-edge-outset-1pt', 'accepted', 'every edge of the picture exactly 1 pt outside the box', ed(X, (m) => drawText(m, wrapQ(draw(602, 842, -1, -1)))), 'ok');

  // A stencil mask with a /CropBox 0.25 to 1 pt inside the media box, the picture on the /CropBox.
  for (const kind of ['ccitt', 'raw']) {
    for (const inset of [0.25, 0.5, 1]) {
      for (const where of ['one-edge', 'all-edges']) {
        const c = where === 'one-edge' ? [inset, 0, 600, 840] : [inset, inset, 600 - inset, 840 - inset];
        const m = ed(X, (mm) => {
          mm.page.CropBox = `[${c.join(' ')}]`;
          drawText(mm, wrapQ(draw(c[2] - c[0], c[3] - c[1], c[0], c[1])));
          withMask(mm, kind);
        });
        add(`ok-mask-${kind}-cropbox-${inset}-${where}`, 'accepted', `a ${kind} stencil mask; /CropBox ${inset} pt inside the media box on ${where === 'one-edge' ? 'one edge' : 'every edge'}, the picture on the /CropBox`, m, 'ok');
      }
    }
  }

  // One picture edge at 0.99, 1.00 and 1.01 pt from the view, moved in or out, on each side; the view is the
  // media box, or a /CropBox 1 pt inside it.
  for (const [vname, crop, view] of [['media', null, [0, 0, 600, 840]], ['cropbox', '[1 1 599 839]', [1, 1, 599, 839]]]) {
    for (const side of ['left', 'right', 'bottom', 'top']) {
      for (const dir of ['in', 'out']) {
        for (const d of [0.99, 1, 1.01]) {
          const r = [...view];
          const k = { left: 0, bottom: 1, right: 2, top: 3 }[side];
          const sign = (k < 2 ? 1 : -1) * (dir === 'in' ? 1 : -1);
          r[k] += sign * d;
          const m = ed(X, (mm) => {
            if (crop) mm.page.CropBox = crop;
            drawText(mm, wrapQ(draw(r[2] - r[0], r[3] - r[1], r[0], r[1])));
          });
          const dd = d.toFixed(2);
          const desc = `the ${side} edge of the picture ${dd} pt ${dir === 'in' ? 'inside' : 'outside'} the ${vname === 'media' ? 'media box' : '/CropBox'}`;
          if (d <= 1) add(`ok-edge-view-${vname}-${side}-${dir}-${dd}`, 'accepted', desc, m, 'ok');
          else add(`edge-view-${vname}-${side}-${dir}-${dd}`, 'refusal', desc, m, R('NOT_WHOLE_PAGE'));
        }
      }
    }
  }
  add('ok-box-origin-offset', 'accepted', 'a media box that does not start at 0 0', ed(A, (m) => { m.page.MediaBox = '[10 20 310 440]'; drawText(m, wrapQ(draw(300, 420, 10, 20))); }), 'ok');
  add('ok-nested-cm', 'accepted', 'the rectangle built from two `cm` (2 x 0.5 x width)', ed(X, (m) => drawText(m, 'q\n2 0 0 2 0 0 cm\n0.5 0 0 0.5 0 0 cm\n600 0 0 840 0 0 cm\n/Im0 Do\nQ\n')), 'ok');
  add('ok-clip-larger', 'accepted', 'a clip larger than the picture', ed(X, (m) => drawText(m, 'q\n-10 -10 620 860 re W n\n600 0 0 840 0 0 cm\n/Im0 Do\nQ\n')), 'ok');
  add('ok-clip-restored-before-do', 'accepted', 'a small clip inside q ... Q that ends before the picture is painted', ed(X, (m) => drawText(m, 'q\n0 0 10 10 re W n\nQ\nq\n600 0 0 840 0 0 cm\n/Im0 Do\nQ\n')), 'ok');
  add('ok-two-clips', 'accepted', 'two clips in force, each containing the picture', ed(X, (m) => drawText(m, 'q\n0 0 600 840 re W n\n-1 -1 700 900 re W n\n600 0 0 840 0 0 cm\n/Im0 Do\nQ\n')), 'ok');
  add('ok-second-page', 'accepted', 'the picture is on page 2 (pageIndex 1)', ed(A, (m) => (m.leadingPages = 1)), 'ok', { pageIndex: 1 });
  add('ok-q-depth-8', 'accepted', 'q nested 8 deep', ed(X, (m) => drawText(m, 'q q q q q q q q\n600 0 0 840 0 0 cm\n/Im0 Do\nQ Q Q Q Q Q Q Q\n')), 'ok');
  add('ok-64-operators', 'accepted', 'exactly 64 operators', ed(X, (m) => drawText(m, 'q Q '.repeat(30) + 'q\n600 0 0 840 0 0 cm\n/Im0 Do\nQ\n')), 'ok');
  add('ok-16-parts', 'accepted', '16 content streams (15 comments or blanks, then the picture)', ed(X, (m) => {
    const draw16 = m.parts[1];
    m.parts = Array.from({ length: 15 }, (_, i) => ({ text: i % 2 ? '\n' : '% p\n', filter: i % 3 ? null : 'Flate', length: 'direct' }));
    m.parts.push(draw16);
  }), 'ok');
  add('ok-decoded-65536', 'accepted', 'content decoding to exactly 65,536 bytes', ed(A, (m) => pad(m, 65536)), 'ok');
  // comments: one must end, with an end of line, in the part it began in, unless that part is the last
  for (const [id, end, what] of [['lf', '\n', 'LF'], ['cr', '\r', 'CR'], ['crlf', '\r\n', 'CR LF']]) {
    add(`ok-comment-part-ended-by-${id}`, 'accepted', `a first part that is only a comment, ended by ${what}`, ed(A, (m) => (m.parts[0].text = `% page${end}`)), 'ok');
  }
  add('ok-comment-part-flate', 'accepted', 'a first part that is only a comment ended by LF, Flate-coded', ed(A, (m) => (m.parts[0] = { text: '% page\n', filter: 'Flate', length: 'direct' })), 'ok');
  add('ok-comments-inside-one-part', 'accepted', 'comments at the start, between operands and before Do, each ended in its part', ed(X, (m) => drawText(m, '% start\nq 600 0 % between\n0 840 0 0 cm\n% before\r/Im0 Do Q\n')), 'ok');
  add('ok-comment-open-in-last-part', 'accepted', 'the last part ends inside a comment', ed(A, (m) => (lastPart(m).text += '% end')), 'ok');
  add('ok-comment-open-in-only-part', 'accepted', 'one part, which ends inside a comment', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 0 cm /Im0 Do Q % end')), 'ok');
  add('ok-white-space-forms', 'accepted', 'tabs, CR, form feed and NUL between tokens', ed(X, (m) => drawText(m, 'q\t600\r0\f0\x00840\n0\r\n0 cm /Im0\tDo Q')), 'ok');
  add('ok-all-intents', 'accepted', 'ri with each of the four intents', ed(X, (m) => drawText(m, '/Perceptual ri /AbsoluteColorimetric ri /RelativeColorimetric ri /Saturation ri q 600 0 0 840 0 0 cm /Im0 Do Q')), 'ok');
  add('ok-dct-array-filter', 'accepted', 'the image /Filter written as a one-element array', ed(A, (m) => imgDict(m, { Filter: '[/DCTDecode]' })), 'ok');
  add('ok-decodeparms-empty', 'accepted', 'an empty /DecodeParms on the image', ed(A, (m) => imgDict(m, { DecodeParms: '<< >>' })), 'ok');
  add('ok-size-1x1', 'accepted', 'a 1 x 1 pixel image', ed(A, (m) => setImage(m, 1, 1, 'gray')), 'ok');
  add('ok-size-40mp', 'accepted', 'a 20,000 x 2,000 pixel image (exactly 40,000,000 pixels)', ed(A, (m) => setImage(m, 20000, 2000, 'gray')), 'ok');
  add('ok-mask-flate', 'accepted', 'a stencil mask with /FlateDecode', ed(A, (m) => {
    withMask(m, 'raw');
    m.objs.mask.dict.Filter = '/FlateDecode';
    m.objs.mask.data = deflateSync(m.objs.mask.data);
  }), 'ok');
  add('ok-unused-xobject', 'accepted', 'a second XObject in /Resources that is never painted', ed(A, (m) => { m.objs.image2 = imageObj(8, 8, 'gray'); m.resources.XObject.Im1 = '@image2'; }), 'either');

  // ===== refusals: the page's content ====================================================================
  const OC = R('OTHER_CONTENT');
  add('no-image', 'refusal', 'content without any picture', ed(A, (m) => drawText(m, 'q Q\n')), R('NO_IMAGE'));
  add('no-contents', 'refusal', '/Contents is an empty array', ed(A, (m) => { m.page.Contents = '[ ]'; }), R('NO_IMAGE', 'OTHER_CONTENT'));
  add('no-contents-key', 'refusal', 'no /Contents', ed(A, (m) => dropKey(m.page, 'Contents')), R('NO_IMAGE', 'OTHER_CONTENT'));
  add('two-images-same-twice', 'refusal', 'the same picture painted twice', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 0 cm /Im0 Do Q q 600 0 0 840 0 0 cm /Im0 Do Q')), R('MORE_THAN_ONE_IMAGE'));
  add('two-images-two-objects', 'refusal', 'two different pictures painted', ed(X, (m) => {
    m.objs.image2 = imageObj(40, 56, 'rgb');
    m.resources.XObject.Im1 = '@image2';
    drawText(m, 'q 600 0 0 840 0 0 cm /Im0 Do Q q 600 0 0 840 0 0 cm /Im1 Do Q');
  }), R('MORE_THAN_ONE_IMAGE'));
  add('two-images-three-do', 'refusal', 'three Do operators (picture, mask, another)', ed(A, (m) => { withMask(m, 'ccitt'); lastPart(m).text += draw(10, 10, 5, 5, 'Mk0'); }), R('MORE_THAN_ONE_IMAGE', 'OTHER_CONTENT'));
  add('do-form-xobject', 'refusal', 'Do of a form XObject', ed(X, (m) => {
    m.objs.form = { dict: { Type: '/XObject', Subtype: '/Form', BBox: '[0 0 600 840]' }, data: 'q Q', length: 'direct' };
    m.resources.XObject.Fm0 = '@form';
    drawText(m, 'q /Fm0 Do Q q 600 0 0 840 0 0 cm /Im0 Do Q');
  }), R('OTHER_CONTENT', 'MORE_THAN_ONE_IMAGE'));
  add('do-form-only', 'refusal', 'the only Do is a form XObject', ed(X, (m) => {
    m.objs.form = { dict: { Type: '/XObject', Subtype: '/Form', BBox: '[0 0 600 840]' }, data: 'q Q', length: 'direct' };
    m.resources.XObject.Fm0 = '@form';
    drawText(m, 'q /Fm0 Do Q');
  }), R('OTHER_CONTENT', 'NO_IMAGE'));
  add('do-name-not-in-resources', 'refusal', 'Do of a name that is not in /Resources', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 0 cm /Zz9 Do Q')), R('OTHER_CONTENT', 'NO_IMAGE'));
  add('do-reference-missing', 'refusal', '/Resources lists the picture as a reference to nothing', ed(A, (m) => (m.resources.XObject.Im0 = '99 0 R')), R('NOT_SINGLE_READING', 'OTHER_CONTENT', 'NO_IMAGE'));
  add('inline-image', 'refusal', 'an inline image BI ID EI', ed(X, (m) => drawText(m, 'q 100 0 0 100 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80 EI Q q 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('string-operand', 'refusal', 'a string in the content', ed(X, (m) => drawText(m, '(text) Tj q 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('string-only', 'refusal', 'a string where an operand is expected', ed(X, (m) => drawText(m, 'q (x) ri 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('hex-string', 'refusal', 'a hexadecimal string', ed(X, (m) => drawText(m, 'q <48> ri 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('array-operand', 'refusal', 'an array in the content', ed(X, (m) => drawText(m, 'q [1 2] 0 d 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('dictionary-operand', 'refusal', 'a dictionary in the content', ed(X, (m) => drawText(m, 'q << /A 1 >> 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  for (const op of ['BT', 'ET', 'Tj', 'gs', 'w', 'f', 'S', 'm', 'l', 'sh', 'BDC', 'EMC', 'MP', 'true', 'null']) {
    add(`unknown-operator-${op}`, 'refusal', `the operator or word ${op}`, ed(X, (m) => drawText(m, `q ${op} 600 0 0 840 0 0 cm /Im0 Do Q`)), OC);
  }
  add('text-layer-over-image', 'refusal', 'the image drawn, then an invisible text layer over it (BT … ET)', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 0 cm /Im0 Do Q BT /F1 12 Tf 3 Tr 10 10 Td (x) Tj ET')), OC);
  add('re-without-w-n', 'refusal', '`re` that is not followed by `W n`', ed(X, (m) => drawText(m, 'q 0 0 600 840 re 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('w-star', 'refusal', '`W*` instead of `W`', ed(X, (m) => drawText(m, 'q 0 0 600 840 re W* n 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('w-without-re', 'refusal', '`W n` with no rectangle', ed(X, (m) => drawText(m, 'q W n 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('cm-five-operands', 'refusal', '`cm` with 5 operands', ed(X, (m) => drawText(m, 'q 600 0 840 0 0 cm /Im0 Do Q')), OC);
  add('cm-name-operand', 'refusal', '`cm` with a name among the operands', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 /X cm /Im0 Do Q')), OC);
  add('do-number-operand', 'refusal', '`Do` with a number', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 0 cm 5 Do Q')), OC);
  add('ri-bad-intent', 'refusal', '`ri` with a name that is not an intent', ed(X, (m) => drawText(m, '/Bogus ri q 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('ri-no-operand', 'refusal', '`ri` with no operand', ed(X, (m) => drawText(m, 'ri q 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('g-out-of-range', 'refusal', '`g` with 1.5', ed(X, (m) => drawText(m, '1.5 g q 600 0 0 840 0 0 cm /Im0 Do Q')), R('OTHER_CONTENT'));
  for (const [id, tok] of [['double-sign', '--5'], ['two-points', '4.5.6'], ['bare-point', '.'], ['bare-sign', '+'], ['exponent', '1e3'], ['sign-in-middle', '1-2'], ['32plus-chars', '0.' + '0'.repeat(40) + '1']]) {
    add(`number-form-${id}`, 'refusal', `the number form ${tok.slice(0, 12)}`, ed(X, (m) => drawText(m, `q 600 0 0 840 0 ${tok} cm /Im0 Do Q`)), OC);
  }
  add('name-with-escape', 'refusal', 'a name with a #xx escape', ed(X, (m) => { m.resources.XObject = { 'Im#30': '@image' }; drawText(m, 'q 600 0 0 840 0 0 cm /Im#30 Do Q'); }), OC);
  add('resources-key-twice-by-escape', 'refusal', 'the image named twice in /Resources, once with a #xx escape (one key after decoding)', ed(X, (m) => { m.resources.XObject['Im#30'] = '@image'; }), R('NOT_SINGLE_READING'));
  add('empty-name', 'refusal', 'an empty name', ed(X, (m) => drawText(m, 'q 600 0 0 840 0 0 cm / Do Q')), OC);
  add('vertical-tab', 'refusal', 'a vertical tab as white space', ed(X, (m) => drawText(m, 'q\x0b600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('operand-split-across-parts', 'refusal', 'the operands of `cm` in one part and `cm` in the next', ed(X, (m) => {
    m.parts = [{ text: '% page\nq 600 0 0 840 0 0 ', filter: null, length: 'direct' }, { text: 'cm /Im0 Do Q', filter: 'Flate', length: 'direct' }];
  }), OC);
  add('q-depth-9', 'refusal', 'q nested 9 deep', ed(X, (m) => drawText(m, 'q q q q q q q q q 600 0 0 840 0 0 cm /Im0 Do Q Q Q Q Q Q Q Q Q')), R('OTHER_CONTENT', 'TOO_LARGE'));
  add('65-operators', 'refusal', '65 operators', ed(X, (m) => drawText(m, 'q Q '.repeat(30) + '0.5 g q 600 0 0 840 0 0 cm /Im0 Do Q')), R('OTHER_CONTENT', 'TOO_LARGE'));
  add('17-parts', 'refusal', '17 content streams', ed(X, (m) => {
    const d = m.parts[1];
    m.parts = Array.from({ length: 16 }, () => ({ text: '% p\n', filter: null, length: 'direct' }));
    m.parts.push(d);
  }), R('OTHER_CONTENT', 'TOO_LARGE'));
  add('contents-1000-parts', 'refusal', '/Contents an array of 1,000 parts', ed(X, (m) => {
    const d = m.parts[1];
    m.parts = Array.from({ length: 999 }, () => ({ text: '\n', filter: null, length: 'direct' }));
    m.parts.push(d);
  }), R('OTHER_CONTENT', 'TOO_LARGE'));
  add('decoded-65537', 'refusal', 'content decoding to 65,537 bytes', ed(A, (m) => pad(m, 65537)), R('OTHER_CONTENT', 'TOO_LARGE'));
  add('decoded-8mb', 'refusal', 'content inflating to 8 MB (a comment of one repeated byte)', ed(A, (m) => (m.parts[0] = { text: '%' + 'x'.repeat(8 * 1024 * 1024) + '\n', filter: 'Flate', length: 'direct' })), R('OTHER_CONTENT', 'TOO_LARGE'));
  add('decoded-64mb', 'refusal', 'content inflating to 64 MB (time and memory must stay small)', ed(A, (m) => (m.parts[0] = { text: '%' + 'x'.repeat(64 * 1024 * 1024) + '\n', filter: 'Flate', length: 'direct' })), { reasons: ['OTHER_CONTENT', 'TOO_LARGE'], orThrows: ['LIMIT_EXCEEDED'] });
  add('encoded-over-cap', 'refusal', 'a stored content stream of 262,145 bytes', ed(A, (m) => (m.parts[0] = { text: '%' + 'x'.repeat(262144) + '\n', filter: null, length: 'direct' })), R('OTHER_CONTENT', 'TOO_LARGE'));
  for (const [id, f] of [['asciihex', 'ASCIIHex'], ['ascii85', 'A85'], ['lzw', 'LZW'], ['runlength', 'RunLength'], ['chain-a85-flate', ['A85', 'Flate']], ['chain-flate-flate', ['Flate', 'Flate']]]) {
    add(`content-filter-${id}`, 'refusal', `content stream with ${JSON.stringify(f)} (only none or one /FlateDecode is read)`, ed(X, (m) => { m.parts[1].filter = f; }), OC);
  }
  add('content-filter-abbreviation', 'refusal', 'content stream with the abbreviation /Fl', ed(X, (m) => { m.parts[1].filter = 'FlAbbrev'; }), OC);
  add('content-decodeparms', 'refusal', 'a /DecodeParms on a content stream', ed(X, (m) => { m.parts[1].dict = { DecodeParms: '<< /Predictor 1 >>' }; }), OC);
  add('content-filter-array-one-flate', 'either', 'content filter written as the array [/FlateDecode]', ed(X, (m) => { m.parts[1].filter = ['Flate']; }), 'either');

  // ===== refusals: the page ==============================================================================
  const edgeOff = (id, desc, x, y, w, h) => add(`edge-${id}`, 'refusal', desc, ed(X, (m) => drawText(m, wrapQ(draw(w, h, x, y)))), R('NOT_WHOLE_PAGE'));
  edgeOff('left-1.5', 'left edge 1.5 pt off', 1.5, 0, 598.5, 840);
  edgeOff('right-1.5', 'right edge 1.5 pt off', 0, 0, 598.5, 840);
  edgeOff('bottom-1.5', 'bottom edge 1.5 pt off', 0, 1.5, 600, 838.5);
  edgeOff('top-1.5', 'top edge 1.5 pt off', 0, 0, 600, 838.5);
  edgeOff('left-1.001', 'left edge 1.001 pt off', 1.001, 0, 598.999, 840);
  edgeOff('left-minus-1.5', 'left edge 1.5 pt outside', -1.5, 0, 601.5, 840);
  edgeOff('top-plus-1.5', 'top edge 1.5 pt outside', 0, 0, 600, 841.5);
  edgeOff('image-twice-the-page', 'a picture twice the size of the page', 0, 0, 1200, 1680);
  edgeOff('image-10x-corner', 'a picture 10 times the page with one corner shown', -5400, -7560, 6000, 8400);
  edgeOff('zero-size', 'a picture of size 0', 0, 0, 0, 0);
  add('cm-flipped-y', 'refusal', 'a flipped matrix (negative d)', ed(X, (m) => drawText(m, 'q 600 0 0 -840 0 840 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('cm-flipped-x', 'refusal', 'a mirrored matrix (negative a)', ed(X, (m) => drawText(m, 'q -600 0 0 840 600 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('cm-rotated-90', 'refusal', 'a matrix that turns the picture by 90 degrees', ed(X, (m) => drawText(m, 'q 0 840 -600 0 600 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('cm-skewed', 'refusal', 'a skewed matrix', ed(X, (m) => drawText(m, 'q 600 0 10 840 0 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('no-cm', 'refusal', 'the picture painted with no matrix (1 x 1 pt)', ed(X, (m) => drawText(m, 'q /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('cropbox-smaller', 'refusal', '/CropBox smaller than the media box', ed(X, (m) => (m.page.CropBox = '[50 50 550 790]')), R('NOT_WHOLE_PAGE'));
  add('cropbox-1.5-off', 'refusal', '/CropBox 1.5 pt inside on one edge', ed(X, (m) => (m.page.CropBox = '[1.5 0 600 840]')), R('NOT_WHOLE_PAGE'));
  add('cropbox-inherited-smaller', 'refusal', '/CropBox smaller, written on the /Pages node', ed(X, (m) => (m.pagesDict.CropBox = '[50 50 550 790]')), R('NOT_WHOLE_PAGE'));
  add('clip-smaller', 'refusal', 'a clip 100 pt narrower than the picture', ed(X, (m) => drawText(m, 'q 0 0 500 840 re W n 600 0 0 840 0 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('clip-0.001-smaller', 'refusal', 'a clip 0.001 pt narrower than the picture (the clip test is exact)', ed(X, (m) => drawText(m, 'q 0 0 599.999 840 re W n 600 0 0 840 0 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('clip-second-smaller', 'refusal', 'the second of two clips excludes part of the picture', ed(X, (m) => drawText(m, 'q 0 0 600 840 re W n 0 0 100 100 re W n 600 0 0 840 0 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  add('clip-under-rotated-cm', 'refusal', 'a clip set under a rotated matrix', ed(X, (m) => drawText(m, 'q 0 1 -1 0 0 0 cm 0 0 600 840 re W n 0 -1 1 0 0 0 cm 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('clip-under-skewed-cm', 'refusal', 'a clip set under a skewed matrix', ed(X, (m) => drawText(m, 'q 1 0 0.5 1 0 0 cm 0 0 600 840 re W n 1 0 -0.5 1 0 0 cm 600 0 0 840 0 0 cm /Im0 Do Q')), OC);
  add('rotate-45', 'refusal', '/Rotate 45', ed(A, (m) => (m.page.Rotate = '45')), OC);
  add('rotate-real', 'refusal', '/Rotate 90.5', ed(A, (m) => (m.page.Rotate = '90.5')), OC);
  add('rotate-name', 'refusal', '/Rotate that is a name', ed(A, (m) => (m.page.Rotate = '/Ninety')), OC);
  add('annots-nonempty', 'refusal', '/Annots with an entry', ed(A, (m) => { m.page.Annots = '[ 99 0 R ]'; }), OC);
  add('annots-widget', 'refusal', '/Annots with a stamp annotation that has an appearance stream', ed(A, (m) => {
    m.objs.annot = { plain: '<< /Type /Annot /Subtype /Stamp /Rect [0 0 100 100] /F 4 >>' };
    m.page.Annots = '[@annot]';
  }), OC);
  add('page-key-unknown', 'refusal', 'an unknown page key (/AA)', ed(A, (m) => (m.page.AA = '<< >>')), OC);
  add('page-key-xyz', 'refusal', 'an unknown page key that is not in the standard at all', ed(A, (m) => (m.page.Xx = '1')), OC);
  add('userunit-2', 'refusal', '/UserUnit 2', ed(A, (m) => (m.page.UserUnit = '2')), OC);
  add('mediabox-missing', 'refusal', 'no /MediaBox anywhere', ed(A, (m) => dropKey(m.page, 'MediaBox')), R('NOT_WHOLE_PAGE', 'OTHER_CONTENT'));
  add('mediabox-not-numbers', 'refusal', '/MediaBox that is not four numbers', ed(A, (m) => (m.page.MediaBox = '[0 0 /A 10]')), R('NOT_WHOLE_PAGE', 'OTHER_CONTENT'));
  add('page-index-past-last', 'refusal', 'pageIndex 1 of a one-page file', A(), R('NO_PAGE'), { pageIndex: 1 });
  add('page-index-past-last-2', 'refusal', 'pageIndex 999999', A(), R('NO_PAGE'), { pageIndex: 999999 });
  add('page-other-page-blank', 'refusal', 'pageIndex 0 where page 1 is blank and the picture is on page 2', ed(A, (m) => (m.leadingPages = 1)), R('NO_IMAGE', 'OTHER_CONTENT'), { pageIndex: 0 });
  for (const [id, v] of [['negative', -1], ['fraction', 1.5], ['nan', NaN], ['infinity', Infinity], ['string', '0'], ['null', null], ['huge', 2 ** 53]]) {
    add(`page-index-${id}`, 'error', `pageIndex ${String(v)}`, A(), THROWS('INVALID_ARGUMENT'), { pageIndex: v });
  }
  add('option-password', 'error', 'the option `password` is not accepted', A(), THROWS('INVALID_ARGUMENT'), { password: 'x' });

  // ===== refusals: the image =============================================================================
  const UI = R('UNSUPPORTED_IMAGE');
  add('image-oc', 'refusal', '/OC on the image', ed(A, (m) => imgDict(m, { OC: '<< /Type /OCG /Name (x) >>' })), UI);
  add('image-decode', 'refusal', '/Decode on the image', ed(A, (m) => imgDict(m, { Decode: '[1 0 1 0 1 0]' })), UI);
  add('image-smask', 'refusal', '/SMask on the image', ed(A, (m) => { m.objs.sm = imageObj(40, 56, 'gray'); imgDict(m, { SMask: '@sm' }); }), UI);
  add('image-mask-key', 'refusal', '/Mask on the image', ed(A, (m) => imgDict(m, { Mask: '[0 10]' })), UI);
  add('image-imagemask', 'refusal', '/ImageMask on the picture itself', ed(A, (m) => imgDict(m, { ImageMask: 'true' })), UI);
  add('image-decodeparms-nonempty', 'refusal', 'a non-empty /DecodeParms on the image', ed(A, (m) => imgDict(m, { DecodeParms: '<< /ColorTransform 0 >>' })), UI);
  add('image-key-unknown', 'refusal', 'an unknown key on the image (/Alternates)', ed(A, (m) => imgDict(m, { Alternates: '[ ]' })), UI);
  add('image-smaskindata', 'refusal', '/SMaskInData on the image', ed(A, (m) => imgDict(m, { SMaskInData: '1' })), UI);
  add('image-bpc-4', 'refusal', '/BitsPerComponent 4', ed(A, (m) => imgDict(m, { BitsPerComponent: '4' })), UI);
  add('image-bpc-16', 'refusal', '/BitsPerComponent 16', ed(A, (m) => imgDict(m, { BitsPerComponent: '16' })), UI);
  add('image-bpc-missing', 'refusal', 'no /BitsPerComponent', ed(A, (m) => dropKey(m.objs.image.dict, 'BitsPerComponent')), UI);
  add('image-icc-n4', 'refusal', 'ICCBased with /N 4', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); m.objs.icc = iccObj(4); }), UI);
  add('image-icc-n2', 'refusal', 'ICCBased with /N 2', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); m.objs.icc.dict.N = '2'; }), UI);
  add('image-icc-n-indirect', 'refusal', 'ICCBased with /N as a reference', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); m.objs.five = { plain: '3' }; m.objs.icc.dict.N = '@five'; }), UI);
  add('image-icc-missing', 'refusal', 'ICCBased referring to nothing', ed(A, (m) => imgDict(m, { ColorSpace: '[/ICCBased 99 0 R]' })), R('UNSUPPORTED_IMAGE', 'NOT_SINGLE_READING'));
  // The profile's dictionary in a closed form: /N, /Length, /Filter (none or /FlateDecode), and /Alternate only as
  // the device space of as many components. A reader without the profile paints with the alternate.
  const icc = (cs, f) => ed(A, (m) => { setImage(m, 40, 56, cs); f(m.objs.icc, m); });
  add('image-icc-n4-alternate-cmyk', 'refusal', 'ICCBased with /N 4 and /Alternate /DeviceCMYK', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); m.objs.icc = iccObj(4); m.objs.icc.dict.Alternate = '/DeviceCMYK'; }), UI);
  add('image-icc-alternate-indexed', 'refusal', 'ICCBased N 1 whose /Alternate is an Indexed space of one white entry', icc('icc1', (o) => { o.dict.Alternate = '[/Indexed /DeviceGray 0 <ff>]'; }), UI);
  add('image-icc-alternate-lab', 'refusal', 'ICCBased N 3 whose /Alternate is a Lab space', icc('icc3', (o) => { o.dict.Alternate = '[/Lab << /WhitePoint [0.9505 1 1.089] >>]'; }), UI);
  add('image-icc-alternate-calgray', 'refusal', 'ICCBased N 1 whose /Alternate is a CalGray space', icc('icc1', (o) => { o.dict.Alternate = '[/CalGray << /WhitePoint [0.9505 1 1.089] /Gamma 4 >>]'; }), UI);
  add('image-icc-alternate-rgb-for-n1', 'refusal', 'ICCBased N 1 with /Alternate /DeviceRGB', icc('icc1', (o) => { o.dict.Alternate = '/DeviceRGB'; }), UI);
  add('image-icc-alternate-gray-for-n3', 'refusal', 'ICCBased N 3 with /Alternate /DeviceGray', icc('icc3', (o) => { o.dict.Alternate = '/DeviceGray'; }), UI);
  add('image-icc-alternate-cmyk-for-n3', 'refusal', 'ICCBased N 3 with /Alternate /DeviceCMYK', icc('icc3', (o) => { o.dict.Alternate = '/DeviceCMYK'; }), UI);
  add('image-icc-alternate-by-reference', 'refusal', 'ICCBased N 3 with /Alternate as a reference to /DeviceRGB', icc('icc3', (o, m) => { m.objs.alt = { plain: '/DeviceRGB' }; o.dict.Alternate = '@alt'; }), UI);
  add('image-icc-alternate-in-array', 'refusal', 'ICCBased N 3 with /Alternate [/DeviceRGB]', icc('icc3', (o) => { o.dict.Alternate = '[/DeviceRGB]'; }), UI);
  add('image-icc-alternate-null', 'refusal', 'ICCBased N 3 with /Alternate null', icc('icc3', (o) => { o.dict.Alternate = 'null'; }), UI);
  add('image-icc-alternate-icc', 'refusal', 'ICCBased N 3 whose /Alternate is the ICCBased space itself', icc('icc3', (o) => { o.dict.Alternate = '[/ICCBased @icc]'; }), UI);
  add('image-icc-range', 'refusal', 'ICCBased N 3 with /Range', icc('icc3', (o) => { o.dict.Range = '[0 1 0 1 0 1]'; }), UI);
  add('image-icc-metadata', 'refusal', 'ICCBased N 3 with /Metadata on the profile', icc('icc3', (o) => { o.dict.Metadata = '@thumb'; }), UI);
  add('image-icc-decodeparms', 'refusal', 'ICCBased N 3 with an empty /DecodeParms on the profile', icc('icc3', (o) => { o.dict.DecodeParms = '<< >>'; }), UI);
  add('image-icc-key-unknown', 'refusal', 'ICCBased N 3 with an unknown key on the profile', icc('icc3', (o) => { o.dict.Name = '/P'; }), UI);
  add('image-icc-filter-in-array', 'refusal', 'ICCBased N 3, the profile with /Filter [/FlateDecode]', icc('icc3', (o) => { o.data = deflateSync(o.data); o.flate = false; o.dict.Filter = '[/FlateDecode]'; }), UI);
  add('image-icc-filter-abbreviation', 'refusal', 'ICCBased N 3, the profile with /Filter /Fl', icc('icc3', (o) => { o.data = deflateSync(o.data); o.flate = false; o.dict.Filter = '/Fl'; }), UI);
  add('image-icc-filter-other', 'refusal', 'ICCBased N 3, the profile with /Filter /ASCIIHexDecode', icc('icc3', (o) => { o.data = Buffer.from(Buffer.from(o.data).toString('hex') + '>', 'latin1'); o.flate = false; o.dict.Filter = '/ASCIIHexDecode'; }), UI);
  add('image-icc-filter-by-reference', 'refusal', 'ICCBased N 3, the profile with /Filter as a reference to /FlateDecode', icc('icc3', (o, m) => { m.objs.fl = { plain: '/FlateDecode' }; o.data = deflateSync(o.data); o.flate = false; o.dict.Filter = '@fl'; }), UI);
  // The page's resources hold no /ColorSpace: an entry there can give a device space another meaning
  // (/DefaultGray, /DefaultRGB, /DefaultCMYK), which one reader applies and another does not.
  const spaces = (base, value, f) => ed(base, (m) => { m.resources.ColorSpace = value; if (f) f(m); });
  add('image-resources-default-rgb', 'refusal', '/DefaultRGB /DeviceGray in the resources, the image in /DeviceRGB', spaces(A, { DefaultRGB: '/DeviceGray' }), UI);
  add('image-resources-default-rgb-cmyk', 'refusal', '/DefaultRGB /DeviceCMYK in the resources', spaces(A, { DefaultRGB: '/DeviceCMYK' }), UI);
  add('image-resources-default-rgb-indexed', 'refusal', '/DefaultRGB an Indexed space in the resources', spaces(A, { DefaultRGB: '[/Indexed /DeviceRGB 0 <ff0000>]' }), UI);
  add('image-resources-default-rgb-same', 'refusal', '/DefaultRGB /DeviceRGB in the resources', spaces(A, { DefaultRGB: '/DeviceRGB' }), UI);
  add('image-resources-default-gray', 'refusal', '/DefaultGray in the resources, the image in /DeviceGray', spaces(A, { DefaultGray: '[/Indexed /DeviceRGB 0 <ff0000>]' }, (m) => setImage(m, 40, 56, 'gray')), UI);
  add('image-resources-default-gray-mask-fill', 'refusal', '/DefaultGray in the resources of a page with `g` and a stencil mask', spaces(() => withMask(A(), 'raw'), { DefaultGray: '[/Indexed /DeviceRGB 0 <ff0000>]' }), UI);
  add('image-resources-default-cmyk', 'refusal', '/DefaultCMYK in the resources', spaces(A, { DefaultCMYK: '/DeviceGray' }), UI);
  add('image-resources-default-rgb-icc-image', 'refusal', '/DefaultRGB in the resources, the image in an ICC space', spaces(A, { DefaultRGB: '/DeviceGray' }, (m) => setImage(m, 40, 56, 'icc3')), UI);
  add('image-resources-default-rgb-inherited', 'refusal', '/DefaultRGB in resources the page inherits', spaces(A, { DefaultRGB: '/DeviceGray' }, (m) => { m.pagesDict.Resources = m.page.Resources; delete m.page.Resources; }), UI);
  add('image-resources-default-rgb-inline', 'refusal', '/DefaultRGB in resources written inside the page dictionary', spaces(A, { DefaultRGB: '/DeviceGray' }, (m) => (m.resourcesInline = true)), UI);
  add('image-resources-colorspace-by-reference', 'refusal', 'the resources /ColorSpace a reference to a dictionary with /DefaultRGB', spaces(A, '@spaces', (m) => { m.objs.spaces = { plain: '<< /DefaultRGB /DeviceGray >>' }; }), UI);
  add('image-resources-colorspace-by-escape', 'refusal', 'the resources /ColorSpace written with a #xx escape', ed(A, (m) => { m.resources['Color#53pace'] = { DefaultRGB: '/DeviceGray' }; }), UI);
  add('image-resources-colorspace-other-name', 'refusal', 'a resources /ColorSpace with a named space the content never uses', spaces(A, { Cs1: '/DeviceRGB' }), UI);
  add('image-resources-colorspace-empty', 'refusal', 'an empty resources /ColorSpace', spaces(A, '<< >>'), UI);
  add('image-resources-colorspace-null', 'refusal', 'a resources /ColorSpace that is null', spaces(A, 'null'), UI);
  add('image-resources-colorspace-not-a-dictionary', 'refusal', 'a resources /ColorSpace that is a number', spaces(A, '7'), UI);
  add('order-filter-and-resources-colorspace', 'refusal', 'an image filter outside the form and /DefaultRGB in the resources: the filter is the answer', spaces(A, { DefaultRGB: '/DeviceGray' }, (m) => imgDict(m, { Filter: '/JPXDecode' })), R('UNSUPPORTED_FILTER'));
  add('order-image-resources-colorspace-and-size', 'refusal', '/DefaultRGB in the resources and an image over the size cap: the resources are the answer', spaces(A, { DefaultRGB: '/DeviceGray' }, (m) => imgDict(m, { Width: '20001' })), UI);
  add('order-image-resources-colorspace-and-icc-missing', 'refusal', '/DefaultRGB in the resources and an ICC profile that is not there: the resources are the answer', spaces(A, { DefaultRGB: '/DeviceGray' }, (m) => imgDict(m, { ColorSpace: '[/ICCBased 99 0 R]' })), UI);
  add('image-cmyk', 'refusal', 'DeviceCMYK (N 4)', ed(A, (m) => imgDict(m, { ColorSpace: '/DeviceCMYK' })), UI);
  add('image-indexed', 'refusal', 'an Indexed colour space', ed(A, (m) => imgDict(m, { ColorSpace: '[/Indexed /DeviceRGB 1 <000000ffffff>]' })), UI);
  add('image-colorspace-missing', 'refusal', 'no /ColorSpace', ed(A, (m) => dropKey(m.objs.image.dict, 'ColorSpace')), UI);
  add('image-width-0', 'refusal', '/Width 0', ed(A, (m) => imgDict(m, { Width: '0' })), R('UNSUPPORTED_IMAGE', 'TOO_LARGE'));
  add('image-height-0', 'refusal', '/Height 0', ed(A, (m) => imgDict(m, { Height: '0' })), R('UNSUPPORTED_IMAGE', 'TOO_LARGE'));
  add('image-width-20001', 'refusal', '/Width 20001', ed(A, (m) => imgDict(m, { Width: '20001', Height: '10' })), R('TOO_LARGE'));
  add('image-height-20001', 'refusal', '/Height 20001', ed(A, (m) => imgDict(m, { Width: '10', Height: '20001' })), R('TOO_LARGE'));
  add('image-pixels-over-40mp', 'refusal', '20,000 x 2,001 pixels (over 40,000,000)', ed(A, (m) => imgDict(m, { Width: '20000', Height: '2001' })), R('TOO_LARGE'));
  add('image-width-negative', 'refusal', '/Width -5', ed(A, (m) => imgDict(m, { Width: '-5' })), R('UNSUPPORTED_IMAGE', 'TOO_LARGE'));
  add('image-width-real', 'refusal', '/Width 40.5', ed(A, (m) => imgDict(m, { Width: '40.5' })), R('UNSUPPORTED_IMAGE'));
  add('image-width-indirect', 'refusal', '/Width as a reference', ed(A, (m) => { m.objs.wd = { plain: '40' }; imgDict(m, { Width: '@wd' }); }), R('UNSUPPORTED_IMAGE'));
  add('image-subtype-form', 'refusal', 'the picture is a /Subtype /Form', ed(A, (m) => imgDict(m, { Subtype: '/Form' })), R('OTHER_CONTENT', 'UNSUPPORTED_IMAGE'));
  for (const [id, f] of [['jpx', '/JPXDecode'], ['jbig2', '/JBIG2Decode'], ['flate', '/FlateDecode'], ['ccitt', '/CCITTFaxDecode'], ['lzw', '/LZWDecode'], ['dct-abbreviation', '/DCT'], ['chain-flate-dct', '[/FlateDecode /DCTDecode]'], ['chain-dct-dct', '[/DCTDecode /DCTDecode]'], ['chain-a85-dct', '[/ASCII85Decode /DCTDecode]']]) {
    add(`image-filter-${id}`, 'refusal', `image /Filter ${f}`, ed(A, (m) => imgDict(m, { Filter: f })), R('UNSUPPORTED_FILTER'));
  }
  add('image-filter-flate-cut', 'refusal', 'image /Filter /FlateDecode with compressed data cut off: refused for the filter, the data not looked at', ed(A, (m) => { imgDict(m, { Filter: '/FlateDecode' }); m.objs.image.data = deflateSync(Buffer.alloc(4000, 7)).subarray(0, 12); }), R('UNSUPPORTED_FILTER'));
  add('image-filter-none', 'refusal', 'an unfiltered image', ed(A, (m) => dropKey(m.objs.image.dict, 'Filter')), R('UNSUPPORTED_FILTER'));
  // masks
  const maskBase = () => withMask(A(), 'ccitt');
  add('mask-before-image', 'refusal', 'the mask painted before the picture', ed(A, (m) => { withMask(m, 'ccitt'); drawText(m, `q 0.016 g ${draw(200, 300, 50, 60, 'Mk0')}Q\nq\n${draw(W, H)}Q\n`); }), R('OTHER_CONTENT', 'MORE_THAN_ONE_IMAGE', 'UNSUPPORTED_IMAGE'));
  add('mask-bpc-8', 'refusal', 'a stencil mask with 8 bits', ed(maskBase, (m) => (m.objs.mask.dict.BitsPerComponent = '8')), R('UNSUPPORTED_IMAGE', 'OTHER_CONTENT'));
  add('mask-decode', 'refusal', 'a stencil mask with /Decode', ed(maskBase, (m) => (m.objs.mask.dict.Decode = '[1 0]')), R('OTHER_CONTENT', 'UNSUPPORTED_IMAGE'));
  add('mask-outside-page', 'refusal', 'a mask partly outside the page', ed(A, (m) => { withMask(m); lastPart(m).text = lastPart(m).text.replace('200 0 0 300 50 60 cm', '200 0 0 300 500 60 cm'); }), R('NOT_WHOLE_PAGE', 'OTHER_CONTENT'));
  add('mask-rotated', 'refusal', 'a mask under a rotated matrix', ed(A, (m) => { withMask(m); lastPart(m).text = lastPart(m).text.replace('200 0 0 300 50 60 cm', '0 300 -200 0 250 60 cm'); }), R('OTHER_CONTENT', 'NOT_WHOLE_PAGE'));
  add('mask-not-stencil', 'refusal', 'the second picture is not a stencil (an image painted over the picture)', ed(A, (m) => { m.objs.mask = imageObj(8, 8, 'gray'); m.resources.XObject.Mk0 = '@mask'; lastPart(m).text += draw(100, 100, 5, 5, 'Mk0'); }), R('MORE_THAN_ONE_IMAGE'));
  add('mask-key-colorspace', 'refusal', 'a stencil mask carrying /ColorSpace', ed(maskBase, (m) => (m.objs.mask.dict.ColorSpace = '/DeviceGray')), R('OTHER_CONTENT', 'UNSUPPORTED_IMAGE'));
  add('mask-filter-chain', 'refusal', 'a stencil mask with a filter chain', ed(maskBase, (m) => (m.objs.mask.dict.Filter = '[/ASCII85Decode /CCITTFaxDecode]')), R('OTHER_CONTENT', 'UNSUPPORTED_FILTER'));
  add('mask-filter-unknown', 'refusal', 'a stencil mask with a filter name outside the list', ed(maskBase, (m) => (m.objs.mask.dict.Filter = '/FooDecode')), R('OTHER_CONTENT', 'UNSUPPORTED_FILTER'));
  add('mask-same-name-twice', 'refusal', 'the mask painted twice', ed(maskBase, (m) => { lastPart(m).text += draw(200, 300, 50, 60, 'Mk0'); }), R('MORE_THAN_ONE_IMAGE', 'OTHER_CONTENT'));

  // ===== refusals: the file ==============================================================================
  add('encrypted', 'refusal', 'a file with /Encrypt in the trailer', ed(A, (m) => (m.encrypt = true)), R('ENCRYPTED'));
  for (const [id, method, user] of [['rc4-40', 'rc4-40', 'secret'], ['rc4-128', 'rc4-128', 'secret'], ['aes-128', 'aes-128', 'secret'], ['aes-128-empty-user-password', 'aes-128', '']]) {
    add(`encrypted-${id}`, 'refusal', `a properly encrypted file (${method}, ${user ? 'user password set' : 'owner password only'}): streams are encrypted`, ed(A, (m) => (m.encrypt = { method, user, owner: 'owner-secret' })), R('ENCRYPTED'));
  }
  add('repaired-startxref', 'refusal', 'startxref points a few bytes into the table (the file is repaired)', ed(A, (m) => (m.damage = 'startxref')), R('NOT_SINGLE_READING'));
  add('repaired-xref-junk', 'refusal', 'a damaged cross-reference table', ed(A, (m) => (m.damage = 'xref-junk')), R('NOT_SINGLE_READING'));
  add('repaired-no-xref', 'refusal', 'no cross-reference table, no trailer', ed(A, (m) => (m.damage = 'no-xref')), { reasons: ['NOT_SINGLE_READING'], orThrows: ['DAMAGED'] });
  add('repaired-bad-offsets', 'refusal', 'every cross-reference offset 7 bytes off', ed(A, (m) => (m.damage = 'bad-offsets')), R('NOT_SINGLE_READING'));
  for (const name of ['image', 'page', 'c1', 'resources']) {
    add(`shadowed-${name}`, 'refusal', `the object ${name} defined twice`, ed(A, (m) => (m.shadow = [name])), R('NOT_SINGLE_READING'));
  }
  add('length-short-by-2', 'refusal', 'the image /Length two bytes shorter than its data', ed(A, (m) => (m.objs.image.length = -2)), R('NOT_SINGLE_READING'));
  add('length-long-by-2', 'refusal', 'the image /Length two bytes longer than its data', ed(A, (m) => (m.objs.image.length = 2)), { reasons: ['NOT_SINGLE_READING'], orThrows: ['DAMAGED'] });
  add('length-content-short-by-2', 'refusal', 'a content part /Length two bytes shorter than its data', ed(A, (m) => (m.parts[1].length = -2)), R('NOT_SINGLE_READING'));
  add('length-ref-to-string', 'refusal', 'the image /Length refers to an object that is a string', ed(A, (m) => { m.objs.str = { plain: '(abc)' }; m.objs.image.length = { ref: 'str' }; }), { reasons: ['NOT_SINGLE_READING'], orThrows: ['DAMAGED'] });

  // ===== the way up: /Parent must name the node the page was reached from ===============================
  const otherNode = (extra) => ({ plain: `<< /Type /Pages /Kids [ ] /Count 0 ${extra} >>` });
  add('parent-other-node-resources', 'refusal', 'the page inherits /Resources; its /Parent names another node whose /Resources give the name another image', ed(A, (m) => {
    m.pagesDict.Resources = m.page.Resources;
    delete m.page.Resources;
    m.objs.image2 = imageObj(80, 112, 'rgb');
    m.objs.other = otherNode('/Resources << /XObject << /Im0 @image2 >> >>');
    m.page.Parent = '@other';
  }), R('NOT_SINGLE_READING'));
  add('parent-other-node-cropbox-rotate', 'refusal', 'the /Parent of the page names another node that has /CropBox and /Rotate 90', ed(X, (m) => {
    m.objs.other = otherNode('/CropBox [100 100 300 300] /Rotate 90');
    m.page.Parent = '@other';
  }), R('NOT_SINGLE_READING'));
  add('parent-missing', 'refusal', 'a page without /Parent', ed(A, (m) => dropKey(m.page, 'Parent')), R('NOT_SINGLE_READING'));
  add('parent-wrong-object', 'refusal', 'a /Parent that names an object that is not the node above (the resources)', ed(A, (m) => (m.page.Parent = '@resources')), R('NOT_SINGLE_READING'));
  add('parent-itself', 'refusal', 'a /Parent that names the page itself', ed(A, (m) => (m.page.Parent = '@page')), R('NOT_SINGLE_READING'));
  add('parent-not-a-reference', 'refusal', 'a /Parent written as a dictionary, not a reference', ed(A, (m) => (m.page.Parent = '<< /Type /Pages /Rotate 90 >>')), R('NOT_SINGLE_READING'));
  add('parent-leads-nowhere', 'refusal', 'a /Parent that names an object the file does not have', ed(A, (m) => (m.page.Parent = '99 0 R')), R('NOT_SINGLE_READING'));
  add('parent-on-root', 'refusal', 'the root of the page tree has a /Parent (a node with /Rotate 90)', ed(A, (m) => { m.objs.other = otherNode('/Rotate 90'); m.pagesDict.Parent = '@other'; }), R('NOT_SINGLE_READING'));

  // ===== the page tree: a page must have the same index for every reader ================================
  const NSR = R('NOT_SINGLE_READING');
  const mid = (f) => ed(A, (m) => { m.midNode = true; m.page.Parent = '@mid'; f?.(m); });
  add('ok-tree-two-levels', 'accepted', 'a page tree node between the root and the page', mid(), 'ok');
  add('tree-count-too-small', 'refusal', 'the root /Count 0 with one page: a reader that counts skips the page', ed(A, (m) => (m.pagesDict.Count = '0')), NSR);
  add('tree-count-too-large', 'refusal', 'the root /Count 5 with one page', ed(A, (m) => (m.pagesDict.Count = '5')), NSR);
  add('tree-count-real', 'refusal', 'the root /Count written 1.0', ed(A, (m) => (m.pagesDict.Count = '1.0')), NSR);
  add('tree-count-by-reference', 'refusal', 'the root /Count as a reference to a number', ed(A, (m) => { m.objs.one = { plain: '1' }; m.pagesDict.Count = '@one'; }), NSR);
  add('tree-count-of-node-before', 'refusal', 'a node before the page says /Count 0 for its one page: page 1 is another page for a reader that counts', ed(A, (m) => {
    m.objs.blank = { plain: '<< /Type /Page /Parent @node /MediaBox [0 0 100 100] /Contents [ ] >>' };
    m.objs.node = { plain: '<< /Type /Pages /Parent 2 0 R /Kids [ @blank ] /Count 0 >>' };
    m.pagesDict.Kids = '[ @node @page ]';
    m.pagesDict.Count = '2';
  }), NSR, { pageIndex: 1 });
  add('tree-count-of-node-above', 'refusal', 'the node above the page says /Count 3', mid((m) => (m.midDict = { Count: '3' })), NSR);
  add('tree-count-missing-above', 'refusal', 'the node above the page has no /Count', mid((m) => (m.midDict = { Count: undefined })), NSR);
  add('tree-page-twice', 'refusal', 'the page listed twice in /Kids (/Count 2)', ed(A, (m) => { m.kidsExtra = '@page'; m.pagesDict.Count = '2'; }), NSR);
  add('tree-page-twice-second', 'refusal', 'the page listed twice in /Kids, read as page 2', ed(A, (m) => { m.kidsExtra = '@page'; m.pagesDict.Count = '2'; }), NSR, { pageIndex: 1 });
  add('tree-page-type-missing', 'refusal', 'a page without /Type', ed(A, (m) => dropKey(m.page, 'Type')), NSR);
  add('tree-page-type-pages', 'refusal', 'a page typed /Pages (it has no /Kids)', ed(A, (m) => (m.page.Type = '/Pages')), NSR);
  add('tree-page-type-other', 'refusal', 'a page typed /Foo', ed(A, (m) => (m.page.Type = '/Foo')), NSR);
  add('tree-page-with-kids', 'refusal', 'a page that has /Kids', ed(A, (m) => (m.page.Kids = '[ ]')), NSR);
  add('tree-root-type-missing', 'refusal', 'the root of the page tree without /Type', ed(A, (m) => (m.pagesDict.Type = undefined)), NSR);
  add('tree-root-type-page', 'refusal', 'the root of the page tree typed /Page: one page for some readers, a node for others', ed(A, (m) => (m.pagesDict.Type = '/Page')), NSR);
  add('tree-node-type-other', 'refusal', 'the node above the page typed /Foo', mid((m) => (m.midDict = { Type: '/Foo' })), NSR);
  add('tree-node-parent-wrong', 'refusal', 'the node above the page names the page as its /Parent', mid((m) => (m.midDict = { Parent: '@page' })), NSR);
  add('tree-kid-inline', 'refusal', 'a second page written inside /Kids, not as a reference', ed(A, (m) => { m.kidsExtra = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents [ ] >>'; m.pagesDict.Count = '2'; }), NSR);
  add('tree-kid-number', 'refusal', 'a number among /Kids', ed(A, (m) => (m.kidsExtra = '7')), NSR);
  add('tree-kid-null', 'refusal', 'a null among /Kids', ed(A, (m) => (m.kidsExtra = 'null')), NSR);
  add('tree-kid-not-a-node', 'refusal', 'the image listed among /Kids', ed(A, (m) => (m.kidsExtra = '@image')), NSR);
  add('tree-kid-leads-nowhere', 'refusal', 'a kid that names an object the file does not have', ed(A, (m) => (m.kidsExtra = '99 0 R')), NSR);

  // ===== a key on the page against the one it would inherit: readers differ on a value that is not usable ====
  add('resources-null-on-page', 'refusal', '/Resources null on the page, usable /Resources on the node above', ed(A, (m) => { m.pagesDict.Resources = m.page.Resources; m.page.Resources = 'null'; }), NSR);
  add('resources-not-a-dictionary-on-page', 'refusal', '/Resources a number on the page, usable /Resources on the node above', ed(A, (m) => { m.pagesDict.Resources = m.page.Resources; m.page.Resources = '7'; }), NSR);
  add('resources-not-a-dictionary-before-text', 'refusal', '/Resources a name on the page, and content that begins with a text operator: the resources are read first', ed(X, (m) => { m.page.Resources = '/None'; drawText(m, 'BT ET'); }), NSR);
  add('xobject-not-a-dictionary', 'refusal', '/XObject in the resources is an array', ed(A, (m) => (m.resources.XObject = '[ ]')), NSR);
  add('mediabox-bad-on-page-good-above', 'refusal', 'a /MediaBox of three numbers on the page, a usable one on the node above', ed(A, (m) => { m.pagesDict.MediaBox = m.page.MediaBox; m.page.MediaBox = '[0 0 595.2]'; }), R('OTHER_CONTENT'));
  add('mediabox-empty', 'refusal', 'a /MediaBox without width, the image within 1 pt of it', ed(A, (m) => { m.page.MediaBox = '[0 0 0 841.68]'; lastPart(m).text = wrapQ(draw(0.5, 841.68)); }), R('OTHER_CONTENT'));
  add('rotate-bad-on-page-good-above', 'refusal', '/Rotate a name on the page, /Rotate 90 on the node above', ed(A, (m) => { m.pagesDict.Rotate = '90'; m.page.Rotate = '/Ninety'; }), R('OTHER_CONTENT'));
  add('cropbox-bad-on-page-good-above', 'refusal', '/CropBox null on the page, a /CropBox equal to the media box above', ed(A, (m) => { m.pagesDict.CropBox = m.page.MediaBox; m.page.CropBox = 'null'; }), R('NOT_WHOLE_PAGE'));
  add('image-height-abbreviated', 'refusal', '/H 112 beside /Height 56 on the image (a reader of the short keys takes 112)', ed(A, (m) => imgDict(m, { H: '112' })), UI);
  add('image-imagemask-abbreviated', 'refusal', '/IM true on the image (a reader of the short keys takes it for a mask)', ed(A, (m) => imgDict(m, { IM: 'true' })), UI);

  // ===== compressed content that is not exactly one whole zlib stream ====================================
  add('content-flate-trailing-bytes', 'error', 'two bytes after the end of the content\'s zlib stream', ed(A, (m) => (m.parts[1].filter = 'FlateTail')), THROWS('DAMAGED'));
  for (const [id, key, what] of [['lf', 'FlateLF', 'LF'], ['cr', 'FlateCR', 'CR'], ['crlf', 'FlateCRLF', 'CR LF']]) {
    add(`ok-content-flate-then-${id}`, 'accepted', `one end of line (${what}) after the content's zlib stream, inside /Length`, ed(A, (m) => (m.parts[1].filter = key)), 'ok');
  }
  add('ok-content-flate-length-takes-line-end', 'accepted', 'a /Length one longer than the compressed content: it takes in the line end before endstream', ed(A, (m) => (m.parts[1].length = 1)), 'ok');
  add('content-flate-then-two-line-ends', 'error', 'two ends of line after the content\'s zlib stream', ed(A, (m) => (m.parts[1].filter = 'FlateLFLF')), THROWS('DAMAGED'));
  add('content-flate-then-space', 'error', 'a space after the content\'s zlib stream', ed(A, (m) => (m.parts[1].filter = 'FlateSP')), THROWS('DAMAGED'));
  add('content-flate-then-lf-and-length-takes-line-end', 'error', 'an end of line after the zlib stream and a /Length that takes in one more', ed(A, (m) => { m.parts[1].filter = 'FlateLF'; m.parts[1].length = 1; }), THROWS('DAMAGED'));
  add('content-flate-cut', 'error', 'the content\'s zlib stream cut off before its end', ed(A, (m) => (m.parts[1].filter = 'FlateCut')), THROWS('DAMAGED'));

  // ===== a comment left open at the end of a part that is not the last ==================================
  add('comment-open-at-part-end', 'refusal', 'a first part that is only a comment, with no end of line', ed(A, (m) => (m.parts[0].text = '% page')), R('OTHER_CONTENT'));
  add('comment-open-at-part-end-flate', 'refusal', 'the same, Flate-coded', ed(A, (m) => (m.parts[0] = { text: '% page', filter: 'Flate', length: 'direct' })), R('OTHER_CONTENT'));
  add('comment-open-next-part-begins-with-line-end', 'refusal', 'a part ends inside a comment and the next begins with an end of line', ed(A, (m) => { m.parts[0].text = '% page'; m.parts[1].text = '\n' + m.parts[1].text; }), R('OTHER_CONTENT'));
  add('comment-open-after-operators', 'refusal', 'a part ends inside a comment after its operators; the picture is in the next part', ed(X, (m) => { m.parts = [{ text: 'q % open', filter: null, length: 'direct' }, { text: '600 0 0 840 0 0 cm /Im0 Do Q\n', filter: 'Flate', length: 'direct' }]; }), R('OTHER_CONTENT'));
  add('comment-open-in-middle-part', 'refusal', 'the second of three parts ends inside a comment', ed(A, (m) => m.parts.splice(1, 0, { text: '% open', filter: null, length: 'direct' })), R('OTHER_CONTENT'));

  // ===== more than one revision =========================================================================
  for (const [id, kind, desc] of [['image', 'image', 'an incremental update that redefines the image'], ['contents', 'contents', 'an incremental update that redefines the content stream'], ['adds-object', 'add', 'an incremental update that only adds an unrelated object']]) {
    add(`update-${id}`, 'refusal', desc, ed(A, (m) => (m.update = kind)), R('NOT_SINGLE_READING'));
  }
  {
    // a linearized file made by qpdf from the accepted page (if qpdf is installed): refused by name, 'linearized'
    const m = A();
    m.linearized = true;
    const f = { id: 'linearized-one-image', group: 'refusal', desc: 'the accepted page, written linearized by qpdf (two cross-reference sections)', expect: R('NOT_SINGLE_READING'), options: {}, model: m, needs: 'qpdf' };
    f.bytes = () => {
      const cache = join(fileURLToPath(new URL('../..', import.meta.url)), 'node_modules', '.cache', 'pdf-tools-test');
      mkdirSync(cache, { recursive: true });
      const dir = mkdtempSync(join(cache, 'linearize-'));
      try {
        writeFileSync(join(dir, 'in.pdf'), buildPdf(m).bytes);
        spawnSync('qpdf', ['--linearize', '--object-streams=disable', join(dir, 'in.pdf'), join(dir, 'out.pdf')]);
        return new Uint8Array(readFileSync(join(dir, 'out.pdf')));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    list.push(f);
  }
  add('linearized-first-object', 'refusal', 'the accepted page in a file whose first object says it is linearized (one cross-reference section)', ed(A, (m) => (m.linearizedMark = true)), R('NOT_SINGLE_READING'));

  // ===== by-reference large strings ======================================================================
  const big = (n) => '(' + 'A'.repeat(n) + ')';
  add('large-string-page-key', 'large-string', 'an allowed page key (/LastModified) that refers to a 4 MB string object', ed(A, (m) => { m.objs.str = { plain: big(4 * 1024 * 1024) }; m.page.LastModified = '@str'; }), 'any');
  add('large-string-image-name', 'large-string', 'the image /Name refers to a 4 MB string object', ed(A, (m) => { m.objs.str = { plain: big(4 * 1024 * 1024) }; imgDict(m, { Name: '@str' }); }), 'any');
  add('large-string-hex', 'large-string', 'a 4 MB hexadecimal string object referred to by /Metadata', ed(A, (m) => { m.objs.str = { plain: '<' + '41'.repeat(4 * 1024 * 1024) + '>' }; m.page.Metadata = '@str'; }), 'any');
  add('large-string-length', 'large-string', 'the image /Length refers to a 4 MB string object', ed(A, (m) => { m.objs.str = { plain: big(4 * 1024 * 1024) }; m.objs.image.length = { ref: 'str' }; }), { reasons: ['NOT_SINGLE_READING'], orThrows: ['DAMAGED', 'LIMIT_EXCEEDED'] });
  add('large-string-in-content', 'large-string', 'a 4 MB string literal inside the content', ed(X, (m) => drawText(m, `q ${big(4 * 1024 * 1024)} ri 600 0 0 840 0 0 cm /Im0 Do Q`)), { reasons: ['OTHER_CONTENT', 'TOO_LARGE'], orThrows: ['LIMIT_EXCEEDED'] });
  add('large-string-resources', 'large-string', 'a 4 MB string object referred to by an unused /Resources key', ed(A, (m) => { m.objs.str = { plain: big(4 * 1024 * 1024) }; m.resources.Extra = '@str'; }), 'any');

  // ===== object streams and cross-reference streams ====================================================
  // The page, its parents, /Resources and indirect /Length objects kept inside an object stream (a stream
  // itself cannot be); the cross-reference is a stream. The independent byte reader reads classic files only, so
  // these are checked against the model and the stored bytes, not against it.
  const objstm = (id, desc, model, expect, options) => add(`objstm-${id}`, 'objstm', desc, model, expect, options);
  const PK = (...names) => (m) => {
    m.version = '1.5';
    m.pack = names;
    m.xrefStream = true;
  };
  const XS = (m) => {
    m.version = '1.5';
    m.xrefStream = true;
  };
  const ALL = ['catalog', 'pages', 'page', 'resources'];
  objstm('xref-stream-only', 'a cross-reference stream, every object written as an ordinary object', ed(A, XS), 'ok');
  objstm('page-and-resources', 'the page and /Resources inside an object stream', ed(A, PK('page', 'resources')), 'ok');
  objstm('catalog-pages-page-resources', 'catalog, page tree, page and /Resources inside an object stream', ed(A, PK(...ALL)), 'ok');
  objstm('page-resources-inline', 'the page with /Resources written inside it, inside an object stream', ed(A, (m) => { m.resourcesInline = true; PK('catalog', 'pages', 'page')(m); }), 'ok');
  objstm('lengths', 'the indirect /Length of the image and of the content parts inside an object stream', ed(A, (m) => {
    m.objs.image.length = 'indirect';
    for (const p of m.parts) p.length = 'indirect';
    PK(...ALL, 'len_image', 'len_c0', 'len_c1')(m);
  }), 'ok');
  objstm('mask', 'a CCITT stencil mask whose /Length is inside an object stream', ed(A, (m) => {
    withMask(m, 'ccitt');
    m.objs.mask.length = 'indirect';
    PK(...ALL, 'len_mask')(m);
  }), 'ok');
  objstm('second-page', 'the picture on page 2; the first page and the tree inside an object stream', ed(A, (m) => { m.leadingPages = 1; PK(...ALL, 'lead0')(m); }), 'ok', { pageIndex: 1 });
  objstm('inherited-keys', '/MediaBox, /Rotate and /Resources only on the /Pages node, inside an object stream', ed(A, (m) => {
    m.pagesDict = { MediaBox: m.page.MediaBox, Rotate: '90', Resources: '@resources' };
    delete m.page.MediaBox;
    delete m.page.Resources;
    PK(...ALL)(m);
  }), 'ok');
  objstm('icc', 'an ICCBased image, the page and /Resources inside an object stream', ed(A, (m) => { setImage(m, 40, 56, 'icc3'); PK(...ALL)(m); }), 'ok');
  objstm('text-operator', 'a text operator in the content; the page inside an object stream', ed(A, (m) => { drawText(m, 'BT ET q 595.2 0 0 841.68 0 0 cm /Im0 Do Q'); PK(...ALL)(m); }), R('OTHER_CONTENT'));
  objstm('annotations', 'a non-empty /Annots on a page inside an object stream', ed(A, (m) => { m.page.Annots = '[ 99 0 R ]'; PK(...ALL)(m); }), R('OTHER_CONTENT'));
  objstm('page-key', 'an unknown page key on a page inside an object stream', ed(A, (m) => { m.page.AA = '<< >>'; PK(...ALL)(m); }), R('OTHER_CONTENT'));
  objstm('cropbox', 'a smaller /CropBox on a page inside an object stream', ed(X, (m) => { m.page.CropBox = '[50 50 550 790]'; PK(...ALL)(m); }), R('NOT_WHOLE_PAGE'));
  objstm('no-page', 'a page index the file does not have; the tree inside an object stream', ed(A, PK(...ALL)), R('NO_PAGE'), { pageIndex: 5 });
  objstm('undefined-name', 'a name /Resources does not define; /Resources inside an object stream', ed(A, (m) => { drawText(m, 'q /Zz9 Do Q'); PK(...ALL)(m); }), R('NOT_SINGLE_READING'));
  objstm('no-image', 'content that paints nothing; the page inside an object stream', ed(A, (m) => { drawText(m, 'q Q'); PK(...ALL)(m); }), R('NO_IMAGE'));
  objstm('second-image', 'two pictures; /Resources inside an object stream', ed(A, (m) => {
    m.objs.image2 = imageObj(40, 56, 'rgb');
    m.resources.XObject.Im1 = '@image2';
    drawText(m, 'q 595.2 0 0 841.68 0 0 cm /Im0 Do Q q 595.2 0 0 841.68 0 0 cm /Im1 Do Q');
    PK(...ALL)(m);
  }), R('MORE_THAN_ONE_IMAGE'));
  objstm('image-filter-jpx', 'an image with /JPXDecode; the page inside an object stream', ed(A, (m) => { imgDict(m, { Filter: '/JPXDecode' }); PK(...ALL)(m); }), R('UNSUPPORTED_FILTER'));
  objstm('image-bits', 'an image with /BitsPerComponent 4; the page inside an object stream', ed(A, (m) => { imgDict(m, { BitsPerComponent: '4' }); PK(...ALL)(m); }), R('UNSUPPORTED_IMAGE'));
  objstm('placement', 'a picture 100 pt off; the page inside an object stream', ed(X, (m) => { drawText(m, 'q 500 0 0 840 0 0 cm /Im0 Do Q'); PK(...ALL)(m); }), R('NOT_WHOLE_PAGE'));
  objstm('encrypted', 'a cross-reference stream whose dictionary has /Encrypt', ed(A, (m) => { m.encrypt = true; PK(...ALL)(m); }), R('ENCRYPTED'));
  objstm('xref-stream-encrypted', 'a cross-reference stream with /Encrypt and no object stream', ed(A, (m) => { m.encrypt = true; XS(m); }), R('ENCRYPTED'));

  // ===== the order of checks (the documented order of checks): files that fail in two ways =========
  const two = (id, desc, model, expect, options) => add(`order-${id}`, 'order', desc, model, expect, options);
  const keep = (m) => m;
  add('image-filter-runlength', 'refusal', 'image /Filter /RunLengthDecode', ed(A, (m) => imgDict(m, { Filter: '/RunLengthDecode' })), R('UNSUPPORTED_FILTER'));
  add('image-filter-other', 'refusal', 'image /Filter with a name outside the list', ed(A, (m) => imgDict(m, { Filter: '/FooDecode' })), R('UNSUPPORTED_FILTER'));
  add('image-filter-chain-dct-last', 'refusal', 'a chain of three filters ending in /DCTDecode', ed(A, (m) => imgDict(m, { Filter: '[/ASCIIHexDecode /FlateDecode /DCTDecode]' })), R('UNSUPPORTED_FILTER'));
  two('encrypted-and-shadowed', 'encrypted and an object defined twice', ed(A, (m) => { m.encrypt = true; m.shadow = ['image']; }), R('ENCRYPTED'));
  two('encrypted-and-no-page', 'encrypted and a page index the file does not have', ed(A, (m) => (m.encrypt = true)), R('ENCRYPTED'), { pageIndex: 5 });
  two('shadowed-and-no-page', 'an object defined twice and no such page', ed(A, (m) => (m.shadow = ['image'])), R('NOT_SINGLE_READING'), { pageIndex: 5 });
  two('no-page-and-bad-page-key', 'no such page and an unknown page key', ed(A, (m) => (m.page.AA = '<< >>')), R('NO_PAGE'), { pageIndex: 5 });
  two('page-key-and-cropbox', 'an unknown page key and a smaller /CropBox', ed(X, (m) => { m.page.AA = '<< >>'; m.page.CropBox = '[50 50 550 790]'; }), R('OTHER_CONTENT'));
  two('annots-and-cropbox', 'a non-empty /Annots and a smaller /CropBox', ed(X, (m) => { m.page.Annots = '[ 99 0 R ]'; m.page.CropBox = '[50 50 550 790]'; }), R('OTHER_CONTENT'));
  two('cropbox-and-content-filter', 'a smaller /CropBox and a content stream with /ASCIIHexDecode', ed(X, (m) => { m.page.CropBox = '[50 50 550 790]'; m.parts[1].filter = 'ASCIIHex'; }), R('NOT_WHOLE_PAGE'));
  two('content-filter-and-text', 'a content stream with /LZWDecode that holds a text operator', ed(X, (m) => { m.parts[1].filter = 'LZW'; drawText(m, 'BT ET q 600 0 0 840 0 0 cm /Im0 Do Q'); m.parts[1].filter = 'LZW'; }), R('OTHER_CONTENT'));
  two('content-limits-and-filter', 'one content stream with /ASCII85Decode among 17', ed(X, (m) => { const d = m.parts[1]; d.filter = 'A85'; m.parts = Array.from({ length: 16 }, () => ({ text: '% p\n', filter: null, length: 'direct' })); m.parts.push(d); }), R('OTHER_CONTENT'));
  two('text-before-bad-placement', 'a text operator, then a picture placed 100 pt off', ed(X, (m) => drawText(m, 'BT ET q 500 0 0 840 0 0 cm /Im0 Do Q')), R('OTHER_CONTENT'));
  two('bad-placement-before-text', 'a picture placed 100 pt off, then a text operator', ed(X, (m) => drawText(m, 'q 500 0 0 840 0 0 cm /Im0 Do Q BT ET')), R('NOT_WHOLE_PAGE'));
  two('undefined-name-before-text', 'a name /Resources does not define, then a text operator', ed(X, (m) => drawText(m, 'q /Zz9 Do Q BT ET')), R('NOT_SINGLE_READING'));
  two('text-before-undefined-name', 'a text operator, then a name /Resources does not define', ed(X, (m) => drawText(m, 'BT ET q /Zz9 Do Q')), R('OTHER_CONTENT'));
  two('first-bad-filter-then-over-cap', 'stream 1 has /LZWDecode, stream 2 decodes to over 65,536 bytes', ed(X, (m) => { m.parts[1].filter = 'Flate'; m.parts = [{ text: '% p\n', filter: 'LZW', length: 'direct' }, { text: '%' + 'x'.repeat(70000) + '\n', filter: 'Flate', length: 'direct' }, m.parts[1]]; }), R('OTHER_CONTENT'));
  two('first-over-cap-then-bad-filter', 'stream 1 decodes to over 65,536 bytes, stream 2 has /LZWDecode', ed(X, (m) => { const d = m.parts[1]; m.parts = [{ text: '%' + 'x'.repeat(70000) + '\n', filter: 'Flate', length: 'direct' }, { text: '% p\n', filter: 'LZW', length: 'direct' }, d]; }), R('OTHER_CONTENT'));
  two('filter-and-image-keys', '/JPXDecode on an image that also has /OC', ed(A, (m) => imgDict(m, { Filter: '/JPXDecode', OC: '<< >>' })), R('UNSUPPORTED_FILTER'));
  two('image-keys-and-size', '/BitsPerComponent 4 and a width of 30000', ed(A, (m) => imgDict(m, { BitsPerComponent: '4', Width: '30000' })), R('UNSUPPORTED_IMAGE'));
  two('size-and-placement', 'a width of 20001 and a picture 100 pt off', ed(X, (m) => { imgDict(m, { Width: '20001', Height: '10' }); drawText(m, 'q 500 0 0 840 0 0 cm /Im0 Do Q'); }), R('TOO_LARGE'));
  two('placement-and-clip', 'a picture 100 pt off under a small clip', ed(X, (m) => drawText(m, 'q 0 0 100 100 re W n 500 0 0 840 0 0 cm /Im0 Do Q')), R('NOT_WHOLE_PAGE'));
  two('second-image-with-bad-filter', 'a second picture whose filter is /JPXDecode', ed(X, (m) => { m.objs.image2 = imageObj(40, 56, 'rgb'); m.objs.image2.dict.Filter = '/JPXDecode'; m.resources.XObject.Im1 = '@image2'; drawText(m, 'q 600 0 0 840 0 0 cm /Im0 Do Q q 600 0 0 840 0 0 cm /Im1 Do Q'); }), R('MORE_THAN_ONE_IMAGE'));
  two('mask-bad-and-second-mask', 'a mask with /Decode, then a second mask', ed(A, (m) => { withMask(m, 'ccitt'); m.objs.mask.dict.Decode = '[1 0]'; lastPart(m).text += draw(10, 10, 5, 5, 'Mk0'); }), R('OTHER_CONTENT'));
  keep(0);

  // ===== the bounds on numbers: one file on each side of every bound =====================================
  // /Rotate: quarter turns within one whole turn either way.
  add('ok-rotate-minus-360', 'accepted', '/Rotate -360 is 0', ed(A, (m) => (m.page.Rotate = '-360')), 'ok');
  add('ok-rotate-minus-270', 'accepted', '/Rotate -270 is 90', ed(A, (m) => (m.page.Rotate = '-270')), 'ok');
  for (const r of ['450', '-450', '720', '2147483970', '-2147483790']) add(`rotate-beyond-a-turn-${r}`, 'refusal', `/Rotate ${r}`, ed(A, (m) => (m.page.Rotate = r)), OC);
  add('rotate-beyond-a-turn-over-inherited', 'refusal', '/Rotate 2147484060 on the page, /Rotate 90 on the node above', ed(A, (m) => { m.pagesDict.Rotate = '90'; m.page.Rotate = '2147484060'; }), OC);

  // The media box: every number within 14,400 either way, both sides from 3 to 14,400.
  const sizedPage = (media, crop, picture) => ed(X, (m) => { m.page.MediaBox = media; if (crop) m.page.CropBox = crop; drawText(m, `q ${picture} cm /Im0 Do Q`); });
  add('ok-mediabox-side-3', 'accepted', 'a page 3 pt wide and high', sizedPage('[0 0 3 3]', null, '3 0 0 3 0 0'), 'ok');
  add('ok-mediabox-side-14400', 'accepted', 'a page 14,400 pt wide and high', sizedPage('[0 0 14400 14400]', null, '14400 0 0 14400 0 0'), 'ok');
  add('ok-mediabox-from-minus-14400', 'accepted', 'a media box from -14,400 to 0', sizedPage('[-14400 -14400 0 0]', null, '14400 0 0 14400 -14400 -14400'), 'ok');
  add('mediabox-side-under-3', 'refusal', 'a page 2.99 pt wide', sizedPage('[0 0 2.99 3]', null, '2.99 0 0 3 0 0'), OC);
  add('mediabox-side-under-3-sliver', 'refusal', 'a page 2 pt wide and high, the picture a sliver in its middle', sizedPage('[0 0 2 2]', null, '0.000000001 0 0 0.000000001 1 1'), OC);
  add('mediabox-side-over-14400', 'refusal', 'a page 14,400.01 pt wide', sizedPage('[0 0 14400.01 14400]', null, '14400.01 0 0 14400 0 0'), OC);
  add('mediabox-number-over-14400', 'refusal', 'a media box of 600 x 840 pt that begins at 14,000', sizedPage('[14000 0 14600 840]', null, '600 0 0 840 14000 0'), OC);
  add('mediabox-number-beyond-32-bits', 'refusal', 'a media box of 600 x 840 pt that begins at 4,294,967,296', sizedPage('[4294967296 0 4294967896 840]', null, '600 0 0 840 4294967296 0'), OC);

  // The crop box: within the media box on every edge, and itself at least 3 pt wide and high.
  add('ok-cropbox-corners-swapped', 'accepted', '/CropBox equal to the media box, written from the upper right corner', ed(X, (m) => (m.page.CropBox = '[600 840 0 0]')), 'ok');
  add('ok-cropbox-side-3', 'accepted', 'a page of 5 pt with a /CropBox of 3 pt', sizedPage('[0 0 5 5]', '[1 1 4 4]', '3 0 0 3 1 1'), 'ok');
  add('cropbox-larger-than-media', 'refusal', '/CropBox 0.5 pt beyond the media box on the left', ed(X, (m) => (m.page.CropBox = '[-0.5 0 600 840]')), R('NOT_WHOLE_PAGE'));
  add('cropbox-beyond-media-by-0.001', 'refusal', '/CropBox 0.001 pt beyond the media box on the right', ed(X, (m) => (m.page.CropBox = '[0 0 600.001 840]')), R('NOT_WHOLE_PAGE'));
  for (const [id, crop, picture] of [['x', '[-1 0 599.02 840]', '599.03 0 0 840 0 0'], ['y', '[0 -1 600 839.02]', '600 0 0 839.03 0 0'], ['xy', '[-1 -1 599.02 839.02]', '599.03 0 0 839.03 0 0']]) {
    add(`cropbox-longer-than-media-${id}`, 'refusal', `/CropBox ${crop}: beyond the media box on one side, inside on the other, the picture on what the two share`, sizedPage('[0 0 600 840]', crop, picture), R('NOT_WHOLE_PAGE'));
  }
  add('cropbox-without-width', 'refusal', 'a /CropBox without width', ed(X, (m) => (m.page.CropBox = '[0.5 0 0.5 840]')), R('NOT_WHOLE_PAGE'));
  add('cropbox-side-under-3', 'refusal', 'a page of 4 pt with a /CropBox of 2 pt', sizedPage('[0 0 4 4]', '[1 1 3 3]', '2 0 0 2 1 1'), R('NOT_WHOLE_PAGE'));

  // The matrices of the content: scales and moves within 100,000, no turn or skew on the way, also one undone.
  const painted = (text) => ed(X, (m) => drawText(m, text));
  add('ok-cm-scale-100000', 'accepted', 'a scale of 100,000, then the picture at 0.006 x 0.0084', painted('q 100000 0 0 100000 0 0 cm 0.006 0 0 0.0084 0 0 cm /Im0 Do Q'), 'ok');
  add('ok-cm-scale-0.00001', 'accepted', 'a scale of 0.00001, one of 100,000, then the picture', painted('q 0.00001 0 0 0.00001 0 0 cm 100000 0 0 100000 0 0 cm 600 0 0 840 0 0 cm /Im0 Do Q'), 'ok');
  add('ok-cm-move-100000', 'accepted', 'a move of 100,000 and back', painted('q 1 0 0 1 100000 -100000 cm 1 0 0 1 -100000 100000 cm 600 0 0 840 0 0 cm /Im0 Do Q'), 'ok');
  add('ok-cm-mirrored-twice', 'accepted', 'a mirror and a mirror back', painted('q -1 0 0 1 600 0 cm -1 0 0 1 600 0 cm 600 0 0 840 0 0 cm /Im0 Do Q'), 'ok');
  add('ok-cm-rotated-then-restored', 'accepted', 'a turned matrix inside q and Q, then the picture', painted('q 0 1 -1 0 0 0 cm Q q 600 0 0 840 0 0 cm /Im0 Do Q'), 'ok');
  add('ok-clip-numbers-100000', 'accepted', 'a clip rectangle with numbers of 100,000', painted('q -50000 -50000 100000 100000 re W n 600 0 0 840 0 0 cm /Im0 Do Q'), 'ok');
  add('matrix-scale-100001', 'refusal', 'a scale of 100,001, then the picture scaled back', painted('q 100001 0 0 100000 0 0 cm 0.006 0 0 0.0084 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('matrix-scale-0.000009', 'refusal', 'a scale of 0.000009 on the way', painted('q 0.000009 0 0 0.00001 0 0 cm 100000 0 0 100000 0 0 cm 600 0 0 840 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('matrix-scale-product-over-bound', 'refusal', 'two scales of 1,000 on the way (1,000,000 together)', painted('q 1000 0 0 1000 0 0 cm 1000 0 0 1000 0 0 cm 0.0006 0 0 0.00084 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('matrix-move-100001', 'refusal', 'a move of 100,001 and back', painted('q 1 0 0 1 100001 0 cm 1 0 0 1 -100001 0 cm 600 0 0 840 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('matrix-cancelling-far-out', 'refusal', 'a scale of 10^31, two moves that cancel, written differently, and the scale back', painted('q 10000000000000000000000000000000 0 0 10000000000000000000000000000000 0 0 cm 1 0 0 1 0.3 0 cm 1 0 0 1 -0.2999999999999999999 0 cm 0.00000000000000000000000000006 0 0 0.000000000000000000000000000084 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('matrix-turned-and-back', 'refusal', 'a quarter turn and the turn back, then the picture', painted('q 0 1 -1 0 0 0 cm 0 -1 1 0 0 0 cm 600 0 0 840 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('matrix-skewed-and-back', 'refusal', 'a skew and the skew back, then the picture', painted('q 1 0 0.5 1 0 0 cm 1 0 -0.5 1 0 0 cm 600 0 0 840 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('clip-number-100001', 'refusal', 'a clip rectangle with a number of 100,001', painted('q -50000 -50000 100001 100000 re W n 600 0 0 840 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));
  add('clip-under-matrix-over-bound', 'refusal', 'a clip set under a scale of 100,001, the picture after the scale back', painted('q 100001 0 0 100001 0 0 cm 0 0 1 1 re W n 0.00001 0 0 0.00001 0 0 cm 599.994 0 0 839.9916 0 0 cm /Im0 Do Q'), R('NOT_WHOLE_PAGE'));

  // The stencil mask: under the caps of the image; the parameters of its filter in a closed form.
  add('ok-mask-at-the-caps', 'accepted', 'a G4 stencil mask of 20,000 x 2,000 (the side cap and 40,000,000 pixels)', withMask(A(), 'ccitt', 20000, 2000), 'ok');
  add('ok-mask-g4-rows-and-switches', 'accepted', 'a G4 stencil mask with /K, /Columns, /Rows and switches', ed(maskBase, (m) => (m.objs.mask.dict.DecodeParms = '<< /K -1 /Columns 64 /Rows 90 /BlackIs1 false /EndOfBlock true >>')), 'ok');
  add('ok-mask-flate-empty-parms', 'accepted', 'a /FlateDecode stencil mask with an empty /DecodeParms', ed(A, (m) => { withMask(m, 'raw'); m.objs.mask.dict.Filter = '/FlateDecode'; m.objs.mask.dict.DecodeParms = '<< >>'; m.objs.mask.data = deflateSync(m.objs.mask.data); }), 'ok');
  const maskSized = (w, h) => ed(A, (m) => { withMask(m, 'raw'); Object.assign(m.objs.mask.dict, { Width: w, Height: h }); });
  add('mask-side-20001', 'refusal', 'a stencil mask 20,001 wide', maskSized('20001', '16'), R('OTHER_CONTENT'));
  add('mask-height-20001', 'refusal', 'a stencil mask 20,001 high', maskSized('16', '20001'), R('OTHER_CONTENT'));
  add('mask-pixels-over-40mp', 'refusal', 'a stencil mask of 8,000 x 5,001', maskSized('8000', '5001'), R('OTHER_CONTENT'));
  add('mask-pixels-beyond-31-bits', 'refusal', 'a stencil mask of 46,341 x 46,341 (2^31 pixels and more)', maskSized('46341', '46341'), R('OTHER_CONTENT'));
  add('mask-width-beyond-32-bits', 'refusal', 'a stencil mask 3,000,000,000 wide', maskSized('3000000000', '64'), R('OTHER_CONTENT'));
  const maskParms = (parms, f) => ed(maskBase, (m) => { m.objs.mask.dict.DecodeParms = parms; f?.(m); });
  for (const [id, desc, parms] of [
    ['k-real', '/K -1.0', '<< /K -1.0 /Columns 64 >>'], ['k-minus-2', '/K -2', '<< /K -2 /Columns 64 >>'], ['k-20001', '/K 20001', '<< /K 20001 /Columns 64 >>'],
    ['columns-real', '/Columns 64.0', '<< /K -1 /Columns 64.0 >>'], ['columns-0', '/Columns 0', '<< /K -1 /Columns 0 >>'], ['columns-20001', '/Columns 20001', '<< /K -1 /Columns 20001 >>'],
    ['columns-beyond-32-bits', '/Columns 4294967360', '<< /K -1 /Columns 4294967360 >>'], ['rows-negative', '/Rows -1', '<< /K -1 /Columns 64 /Rows -1 >>'], ['rows-20001', '/Rows 20001', '<< /K -1 /Columns 64 /Rows 20001 >>'],
    ['switch-number', '/BlackIs1 1', '<< /K -1 /Columns 64 /BlackIs1 1 >>'], ['other-key', '/DamagedRowsBeforeError 1', '<< /K -1 /Columns 64 /DamagedRowsBeforeError 1 >>'], ['array', 'an array', '[ << /K -1 /Columns 64 >> ]'],
  ]) add(`mask-parms-${id}`, 'refusal', `a G4 stencil mask with /DecodeParms ${desc}`, maskParms(parms), R('OTHER_CONTENT'));
  add('mask-parms-on-flate', 'refusal', 'a /FlateDecode stencil mask with /DecodeParms /Predictor 12', ed(A, (m) => { withMask(m, 'raw'); Object.assign(m.objs.mask.dict, { Filter: '/FlateDecode', DecodeParms: '<< /Predictor 12 /Columns 8 >>' }); m.objs.mask.data = deflateSync(m.objs.mask.data); }), R('OTHER_CONTENT'));
  add('mask-parms-without-filter', 'refusal', 'a stencil mask without a filter, with /DecodeParms /K -1', ed(A, (m) => { withMask(m, 'raw'); m.objs.mask.dict.DecodeParms = '<< /K -1 >>'; }), R('OTHER_CONTENT'));

  // What the mask's data is read with against the mask's own size: a reader decodes rows of /Columns bits and
  // another of /Width, so the two must be one number; the same for /Rows and /Height, and for the page a JBIG2
  // stream names in its first segment.
  const faxMask = (w, h, parms) => ed(A, (m) => { withMask(m, 'ccitt', w, h); if (parms === null) delete m.objs.mask.dict.DecodeParms; else m.objs.mask.dict.DecodeParms = parms; });
  add('ok-mask-g4-columns-by-default', 'accepted', 'a G4 stencil mask 1,728 wide without /Columns (1,728 is the default)', faxMask(1728, 90, '<< /K -1 >>'), 'ok');
  add('ok-mask-g4-black-is-1', 'accepted', 'a G4 stencil mask with /BlackIs1 true and the other switches at their defaults', faxMask(64, 90, '<< /K -1 /Columns 64 /BlackIs1 true /EndOfLine false /EncodedByteAlign false /EndOfBlock true >>'), 'ok');
  for (const [id, desc, w, h, parms] of [
    ['columns-64-width-20000', '/Columns 64 on a mask 20,000 wide', 20000, 2000, '<< /K -1 /Columns 64 >>'],
    ['columns-below-width', '/Columns 63 on a mask 64 wide', 64, 90, '<< /K -1 /Columns 63 >>'],
    ['columns-above-width', '/Columns 65 on a mask 64 wide', 64, 90, '<< /K -1 /Columns 65 >>'],
    ['columns-absent-width-64', 'no /Columns (1,728) on a mask 64 wide', 64, 90, '<< /K -1 >>'],
    ['columns-absent-width-1727', 'no /Columns (1,728) on a mask 1,727 wide', 1727, 90, '<< /K -1 >>'],
    ['empty-parms-width-64', 'an empty /DecodeParms on a mask 64 wide', 64, 90, '<< >>'],
    ['no-parms-width-64', 'no /DecodeParms on a mask 64 wide', 64, 90, null],
    ['rows-below-height', '/Rows 89 on a mask 90 high', 64, 90, '<< /K -1 /Columns 64 /Rows 89 >>'],
    ['rows-above-height', '/Rows 91 on a mask 90 high', 64, 90, '<< /K -1 /Columns 64 /Rows 91 >>'],
    ['rows-0', '/Rows 0 on a mask 90 high', 64, 90, '<< /K -1 /Columns 64 /Rows 0 >>'],
    ['end-of-line-true', '/EndOfLine true', 64, 90, '<< /K -1 /Columns 64 /EndOfLine true >>'],
    ['end-of-block-false', '/EndOfBlock false', 64, 90, '<< /K -1 /Columns 64 /Rows 90 /EndOfBlock false >>'],
  ]) add(`mask-g4-${id}`, 'refusal', `a G4 stencil mask with ${desc}`, faxMask(w, h, parms), R('OTHER_CONTENT'));
  const jbig2Mask = (w, h, data) => ed(A, (m) => { withMask(m, 'jbig2', w, h); if (data) m.objs.mask.data = data; });
  add('ok-mask-jbig2', 'accepted', 'a JBIG2 stencil mask whose page information says the mask\'s size', jbig2Mask(64, 90), 'ok');
  add('ok-mask-jbig2-region-smaller', 'accepted', 'a JBIG2 stencil mask whose page is the mask\'s size, its one region smaller', jbig2Mask(64, 90, makeJbig2(32, 45, 64, 90)), 'ok');
  const firstSegment = (change) => { const d = makeJbig2(64, 90); change(d); return d; };
  for (const [id, desc, data] of [
    ['page-wider', 'whose page information says 128 x 90', makeJbig2(128, 90)],
    ['page-narrower', 'whose page information says 32 x 90', makeJbig2(32, 90)],
    ['page-taller', 'whose page information says 64 x 91', makeJbig2(64, 90, 64, 91)],
    ['page-shorter', 'whose page information says 64 x 89', makeJbig2(64, 89)],
    ['page-height-unknown', 'whose page information leaves the height open', firstSegment((d) => d.fill(0xff, 15, 19))],
    ['region-first', 'that begins with a region, the page information after it', Buffer.concat([makeJbig2(64, 90).subarray(30), makeJbig2(64, 90).subarray(0, 30)])],
    ['file-header', 'that begins with the header of a JBIG2 file', Buffer.concat([Buffer.from([0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a, 1, 0, 0, 0, 1]), makeJbig2(64, 90)])],
    ['page-association-long', 'whose first segment has a four-byte page association', firstSegment((d) => (d[4] = 0x70))],
    ['first-segment-refers', 'whose first segment refers to another', firstSegment((d) => (d[5] = 0x20))],
    ['first-segment-length', 'whose page information is 20 bytes long', firstSegment((d) => (d[10] = 20))],
    ['first-segment-page-2', 'whose first segment belongs to page 2', firstSegment((d) => (d[6] = 2))],
    ['data-short', 'of 29 bytes', makeJbig2(64, 90).subarray(0, 29)],
    ['data-empty', 'without data', Buffer.alloc(0)],
    ['data-of-g4', 'whose data is a G4 stream', makeG4(64, 90)],
  ]) add(`mask-jbig2-${id}`, 'refusal', `a JBIG2 stencil mask ${desc}`, jbig2Mask(64, 90, data), R('OTHER_CONTENT'));
  add('mask-under-matrix-turned-and-back', 'refusal', 'a stencil mask under a matrix turned and turned back', ed(A, (m) => { withMask(m); lastPart(m).text = lastPart(m).text.replace('200 0 0 300 50 60 cm', '0 1 -1 0 0 0 cm 0 -1 1 0 0 0 cm 200 0 0 300 50 60 cm'); }), R('OTHER_CONTENT'));

  // The JPEG's own header: exactly one frame header before the scan header, baseline or progressive, that says the
  // size and the number of components the dictionary gives; the scan header within 64 segments and 65,536 bytes.
  const jpegWith = (f) => ed(A, (m) => { m.objs.image.data = f(Buffer.from(m.objs.image.data)); });
  const before = (d, extra) => Buffer.concat([d.subarray(0, 2), extra, d.subarray(2)]);
  const segment = (marker, length) => { const s = Buffer.alloc(2 + length, 0x20); s[0] = 0xff; s[1] = marker; s.writeUInt16BE(length, 2); return s; };
  const many = (n) => Buffer.concat(Array.from({ length: n }, () => segment(0xe0, 4)));
  add('ok-jpeg-progressive', 'accepted', 'a progressive JPEG (SOF2, one scan of the DC coefficients)', jpegWith(progressive), 'ok');
  add('ok-jpeg-application-data-first', 'accepted', 'application data of 60,000 bytes and a comment before the frame header', jpegWith((d) => before(d, Buffer.concat([segment(0xe1, 60000), segment(0xfe, 6)]))), 'ok');
  add('ok-jpeg-64-segments', 'accepted', '64 segments before the scan header (60 of application data, the tables and the frame header)', jpegWith((d) => before(d, many(60))), 'ok');
  add('image-jpeg-size-larger-in-dictionary', 'refusal', '/Width 80 and /Height 112 on a JPEG of 40 x 56', ed(A, (m) => imgDict(m, { Width: '80', Height: '112' })), UI);
  add('image-jpeg-size-smaller-in-dictionary', 'refusal', '/Width 20 and /Height 28 on a JPEG of 40 x 56', ed(A, (m) => imgDict(m, { Width: '20', Height: '28' })), UI);
  add('image-jpeg-width-differs-by-one', 'refusal', '/Width 41 on a JPEG 40 wide', ed(A, (m) => imgDict(m, { Width: '41' })), UI);
  add('image-jpeg-height-differs-by-one', 'refusal', '/Height 55 on a JPEG 56 high', ed(A, (m) => imgDict(m, { Height: '55' })), UI);
  add('image-jpeg-components-differ-gray', 'refusal', '/DeviceGray on a JPEG of three components', ed(A, (m) => imgDict(m, { ColorSpace: '/DeviceGray' })), UI);
  add('image-jpeg-components-differ-rgb', 'refusal', '/DeviceRGB on a JPEG of one component', ed(A, (m) => { setImage(m, 40, 56, 'gray'); imgDict(m, { ColorSpace: '/DeviceRGB' }); }), UI);
  add('image-jpeg-two-frame-headers', 'refusal', 'the frame header written twice', jpegWith((d) => { const at = sofAt(d); return Buffer.concat([d.subarray(0, at), d.subarray(at, at + 2 + d.readUInt16BE(at + 2)), d.subarray(at)]); }), UI);
  add('image-jpeg-second-frame-header-differs', 'refusal', 'a second frame header that says 80 x 112 after the one that says 40 x 56', jpegWith((d) => { const at = sofAt(d); const again = Buffer.from(d.subarray(at, at + 2 + d.readUInt16BE(at + 2))); again.writeUInt16BE(112, 5); again.writeUInt16BE(80, 7); return Buffer.concat([d.subarray(0, at + again.length), again, d.subarray(at + again.length)]); }), UI);
  add('image-jpeg-no-frame-header', 'refusal', 'a scan header with no frame header before it', jpegWith((d) => { const at = sofAt(d); return Buffer.concat([d.subarray(0, at), d.subarray(at + 2 + d.readUInt16BE(at + 2))]); }), UI);
  add('image-jpeg-no-scan-header', 'refusal', 'the data ends after the tables, before a scan header', jpegWith((d) => d.subarray(0, d.indexOf(Buffer.from([0xff, 0xda])))), UI);
  add('image-jpeg-frame-height-0', 'refusal', 'a frame header with height 0 (the height given later in the data)', jpegWith((d) => { d.writeUInt16BE(0, sofAt(d) + 5); return d; }), UI);
  add('image-jpeg-frame-12-bits', 'refusal', 'a frame header of 12-bit samples', jpegWith((d) => { d[sofAt(d) + 4] = 12; return d; }), UI);
  add('image-jpeg-frame-extended', 'refusal', 'a frame header of an extended sequential JPEG (SOF1)', jpegWith((d) => { d[sofAt(d) + 1] = 0xc1; return d; }), UI);
  add('image-jpeg-frame-lossless', 'refusal', 'a frame header of a lossless JPEG (SOF3)', jpegWith((d) => { d[sofAt(d) + 1] = 0xc3; return d; }), UI);
  add('image-jpeg-no-start', 'refusal', 'image data that does not begin as a JPEG', jpegWith((d) => Buffer.concat([Buffer.from([0x0a]), d])), UI);
  add('image-jpeg-fill-byte', 'refusal', 'a fill byte before the first segment', jpegWith((d) => before(d, Buffer.from([0xff]))), UI);
  add('image-jpeg-65-segments', 'refusal', '65 segments before the scan header', jpegWith((d) => before(d, many(61))), UI);
  add('image-jpeg-scan-header-beyond-the-cap', 'refusal', 'application data of 65,535 bytes first: the scan header begins beyond 65,536 bytes', jpegWith((d) => before(d, segment(0xe2, 65535))), UI);
  add('image-jpeg-frame-cut', 'refusal', 'the data ends inside the frame header', jpegWith((d) => d.subarray(0, sofAt(d) + 6)), UI);
  add('mask-jpeg-not-a-jpeg', 'refusal', 'a /DCTDecode stencil mask whose data is no JPEG', ed(maskBase, (m) => { m.objs.mask.dict.Filter = '/DCTDecode'; delete m.objs.mask.dict.DecodeParms; }), R('OTHER_CONTENT'));
  add('mask-jpeg-size-differs', 'refusal', 'a /DCTDecode stencil mask of 64 x 90 on a JPEG of 32 x 45', ed(A, (m) => { withMask(m, 'raw'); m.objs.mask.dict.Filter = '/DCTDecode'; m.objs.mask.data = makeJpeg(32, 45, 1); }), R('OTHER_CONTENT'));
  add('ok-mask-jpeg', 'accepted', 'a /DCTDecode stencil mask whose JPEG has its size and one component', ed(A, (m) => { withMask(m, 'raw'); m.objs.mask.dict.Filter = '/DCTDecode'; m.objs.mask.data = makeJpeg(64, 90, 1); }), 'ok');

  // ===== reason and detail for every refusal (the documented order of checks) =======================
  const SPEC = [
    [/^objstm-text-operator$/, ['OTHER_CONTENT', 'text']],
    [/^objstm-annotations$/, ['OTHER_CONTENT', 'annotations']],
    [/^objstm-page-key$/, ['OTHER_CONTENT', 'page-keys']],
    [/^objstm-cropbox$/, ['NOT_WHOLE_PAGE', 'crop-box']],
    [/^objstm-placement$/, ['NOT_WHOLE_PAGE', 'placement']],
    [/^objstm-no-page$/, ['NO_PAGE']],
    [/^objstm-undefined-name$/, ['NOT_SINGLE_READING']],
    [/^objstm-no-image$/, ['NO_IMAGE']],
    [/^objstm-second-image$/, ['MORE_THAN_ONE_IMAGE']],
    [/^objstm-image-filter-jpx$/, ['UNSUPPORTED_FILTER', null]],
    [/^objstm-image-bits$/, ['UNSUPPORTED_IMAGE']],
    [/^objstm-(xref-stream-)?encrypted$/, ['ENCRYPTED']],
    [/^update-/, ['NOT_SINGLE_READING', 'revisions']],
    [/^linearized/, ['NOT_SINGLE_READING', 'linearized']],
    [/^order-no-page/, ['NO_PAGE']],
    [/^order-annots-and-cropbox$/, ['OTHER_CONTENT', 'annotations']],
    [/^no-image$|^no-contents|^page-other-page-blank$/, ['NO_IMAGE']],
    [/^two-images-|^mask-not-stencil$|^mask-same-name-twice$|^order-second-image/, ['MORE_THAN_ONE_IMAGE']],
    [/^do-form-/, ['OTHER_CONTENT', 'operators']],
    [/^parent-|^tree-|^resources-(null|not-a-dictionary)-on-page$|^resources-not-a-dictionary-before-text$|^xobject-not-a-dictionary$|^do-name-not-in-resources$|^do-reference-missing$|^resources-key-twice-by-escape$|^image-icc-missing$|^shadowed-|^length-|^large-string-length$|^repaired-|^order-(shadowed|undefined)/, ['NOT_SINGLE_READING']],
    [/^inline-image$/, ['OTHER_CONTENT', 'images']],
    [/^unknown-operator-(BT|ET|Tj)$|^order-text-before|^text-layer-over-image$/, ['OTHER_CONTENT', 'text']],
    [/^unknown-operator-(f|S|m|l|sh)$|^re-without-w-n$|^w-star$/, ['OTHER_CONTENT', 'paint']],
    [/^q-depth-9$|^65-operators$|^17-parts$|^contents-1000-parts$|^decoded-|^encoded-over-cap$|^large-string-in-content$/, ['OTHER_CONTENT', 'content-limits']],
    [/^content-filter-|^content-decodeparms$/, ['OTHER_CONTENT', 'content-filter']],
    [/^order-(cropbox-and-content-filter)$/, ['NOT_WHOLE_PAGE', 'crop-box']],
    [/^order-content-filter-and-text$|^order-first-bad-filter/, ['OTHER_CONTENT', 'content-filter']],
    [/^order-content-limits-and-filter$|^order-first-over-cap/, ['OTHER_CONTENT', 'content-limits']],
    [/^cm-(flipped|rotated|skewed)|^no-cm$|^edge-|^matrix-|^order-(bad-placement|placement)/, ['NOT_WHOLE_PAGE', 'placement']],
    [/^string-|^hex-string$|^array-operand$|^dictionary-operand$|^unknown-operator-|^comment-open-|^w-without-re$|^cm-|^do-number-operand$|^ri-|^g-out-of-range$|^number-form-|^name-with-escape$|^empty-name$|^vertical-tab$|^operand-split/, ['OTHER_CONTENT', 'operators']],
    [/^cropbox-/, ['NOT_WHOLE_PAGE', 'crop-box']],
    [/^mediabox-|^rotate-bad-on-page/, ['OTHER_CONTENT', 'page-keys']],
    [/^clip-/, ['NOT_WHOLE_PAGE', 'clip']],
    [/^order-placement-and-clip$/, ['NOT_WHOLE_PAGE', 'placement']],
    [/^rotate-(45|real|name)$|^rotate-beyond-a-turn-|^page-key-|^userunit-2$|^order-(page-key|annots-and-rotate|no-page-and-bad)/, ['OTHER_CONTENT', 'page-keys']],
    [/^annots-/, ['OTHER_CONTENT', 'annotations']],
    [/^page-index-past-last/, ['NO_PAGE']],
    [/^encrypted|^order-encrypted/, ['ENCRYPTED']],
    [/^image-filter-(jpx|jbig2|flate|flate-cut|ccitt|lzw)$/, ['UNSUPPORTED_FILTER', null]],
    [/^image-filter-chain|^image-filter-dct-abbreviation$|^image-filter-none$|^image-filter-other$/, ['UNSUPPORTED_FILTER', null]],
    [/^image-filter-runlength$|^order-filter-and/, ['UNSUPPORTED_FILTER', null]],
    [/^image-(width|height)-(0|negative|20001)$|^image-height-20001$|^image-pixels-over-40mp$|^order-size-and-placement$/, ['TOO_LARGE']],
    [/^image-subtype-form$/, ['OTHER_CONTENT', 'operators']],
    [/^image-imagemask$|^mask-|^order-mask-/, ['OTHER_CONTENT', 'images']],
    [/^image-|^order-image-keys-and-size$|^order-image-resources-/, ['UNSUPPORTED_IMAGE']],
  ];
  const FILTER_DETAIL = [
    [/^image-filter-jpx$|^objstm-image-filter-jpx$|^order-filter-and-(image-keys|resources-colorspace)$/, 'JPXDecode'], [/^image-filter-jbig2$/, 'JBIG2Decode'], [/^image-filter-flate(-cut)?$/, 'FlateDecode'],
    [/^image-filter-ccitt$/, 'CCITTFaxDecode'], [/^image-filter-lzw$/, 'LZWDecode'], [/^image-filter-runlength$/, 'RunLengthDecode'],
    [/^image-filter-(dct-abbreviation|none|other)$/, 'other'], [/^image-filter-chain/, 'filter-chain'],
  ];
  // Files outside the shape the oracle reads (damaged or repaired files, a bad /Length object, a # escape in a
  // resource name): the oracle answers ORACLE_UNSURE; the library must still refuse them, so they are not mutation bases.
  const UNSURE = new Set(['name-with-escape', 'image-resources-colorspace-by-escape', 'resources-key-twice-by-escape', 'repaired-startxref', 'repaired-xref-junk', 'repaired-no-xref', 'repaired-bad-offsets', 'length-ref-to-string', 'large-string-length']);
  for (const f of list) {
    if (UNSURE.has(f.id)) f.oracleUnsure = true;
    if (f.group === 'objstm') f.noByteOracle = true;
    if (f.expect === 'either' || f.expect === 'any') f.expect = 'ok';
    if (!(typeof f.expect === 'object' && f.expect.reasons)) continue;
    const row = SPEC.find(([re]) => re.test(f.id));
    if (!row) throw new Error(`no reason in the table for fixture ${f.id}`);
    const [reason, detail] = row[1];
    const orThrows = f.expect.orThrows;
    f.expect = { reasons: [reason] };
    if (orThrows && UNSURE.has(f.id)) f.expect.orThrows = orThrows;
    let d = detail;
    if (reason === 'UNSUPPORTED_FILTER') d = FILTER_DETAIL.find(([re]) => re.test(f.id))?.[1];
    if (d) f.expect.detail = d;
  }
  return list;
}
