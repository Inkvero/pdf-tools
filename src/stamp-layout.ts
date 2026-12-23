// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Where the stamp goes on a page and the content stream that draws it.
//
// The layout is made on the page as it is displayed: the visible area (the crop box within the media box) turned by
// /Rotate, x to the right and y up from its bottom left corner, in the page's units (points divided by /UserUnit).
// Each line is then placed in default user space with a text matrix that turns it back, so that it reads upright.

import type { BundledFont, ShapedText } from './font/font.ts';
import { numberText } from './serialise.ts';
import type { StampPosition } from './types.ts';
import { PdfDict, PdfName, type PdfValue } from './values.ts';

export interface PageGeometry {
  media: [number, number, number, number];
  crop: [number, number, number, number] | undefined;
  rotate: number;
  userUnit: number;
}

export type ColourOp =
  | { space: 'gray'; v: [number] }
  | { space: 'rgb'; v: [number, number, number] }
  | { space: 'cmyk'; v: [number, number, number, number] }
  | { space: 'calgray'; v: [number] }
  | { space: 'calrgb'; v: [number, number, number] };

/** What the stamp's colour follows: the space of the file's PDF/A output intent, or a calibrated space (see `colourFor`). */
export type StampIntent = 'rgb' | 'gray' | 'cmyk' | 'calibrated' | undefined;

export interface StampStyle {
  position: StampPosition;
  /** Points of the displayed page. */
  size: number;
  /** Points of the displayed page from its edges; undefined: 12 from the top or bottom edge, 24 from the sides. */
  margin: number | undefined;
  colour: ColourOp;
  /** For a calibrated colour: the name of its colour space in the page's /ColorSpace. */
  colourSpace?: string;
}

export interface StampLayout {
  /** The font size in the page's units (points divided by /UserUnit). */
  size: number;
  lines: number;
  truncated: boolean;
  /** The box the text takes, in default user space: [x0, y0, x1, y1], from descent to ascent. */
  box: [number, number, number, number];
  /** The content stream: starts and ends with an end of line, its own `q` ... `Q`. */
  content: Uint8Array;
  gids: ReadonlySet<number>;
}

const EDGE = 12;
const SIDE = 24;
/** The smallest size the text shrinks to, in points. */
const LEAST = 4;
/** How much the size shrinks per try, in points. */
const STEP = 0.25;
const MAX_LINES = 3;
const LEADING = 1.2;
const SPACE = 0x20;
const ELLIPSIS = 0x2026;

const round = (n: number): number => {
  const r = Math.round(n * 1000) / 1000;
  return r === 0 ? 0 : r;
};
const num = (n: number): string => numberText(round(n));

/**
 * The colour `rgb` in the colour space of the file's PDF/A output intent; DeviceRGB when there is none. A file that
 * claims PDF/A without a PDF/A output intent may use no device colour space: there (`'calibrated'`) a grey is drawn in
 * CalGray and any other colour in CalRGB, both made to stand for sRGB.
 */
export function colourFor(rgb: readonly [number, number, number], intent: StampIntent): ColourOp {
  const [r, g, b] = rgb;
  if (intent === 'calibrated') return r === g && g === b ? { space: 'calgray', v: [r] } : { space: 'calrgb', v: [r, g, b] };
  if (intent === 'gray') return { space: 'gray', v: [round(0.299 * r + 0.587 * g + 0.114 * b)] };
  if (intent === 'cmyk') {
    const k = 1 - Math.max(r, g, b);
    if (k >= 1) return { space: 'cmyk', v: [0, 0, 0, 1] };
    const f = (x: number): number => round((1 - x - k) / (1 - k));
    return { space: 'cmyk', v: [f(r), f(g), f(b), round(k)] };
  }
  return { space: 'rgb', v: [r, g, b] };
}

const DEVICE_OPERATOR = { gray: 'g', rgb: 'rg', cmyk: 'k' } as const;

const colourText = (c: ColourOp, colourSpace: string | undefined): string => {
  const values = c.v.map(num).join(' ');
  // The stamp gives a calibrated colour the name of its colour space (stamp.ts); see `calibratedSpace`.
  if (c.space === 'calgray' || c.space === 'calrgb') return `/${colourSpace!} cs ${values} sc`;
  return `${values} ${DEVICE_OPERATOR[c.space]}`;
};

/** The D65 white point of sRGB. */
const WHITE_POINT = [0.9505, 1, 1.089];
/** The gamma that sRGB's curve is close to. */
const GAMMA = 2.2;
/** sRGB's primaries as linear RGB to XYZ, column by column (X, Y, Z of red, then green, then blue). */
const SRGB_MATRIX = [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 0.9505];

/** The colour space a calibrated colour is drawn in (a direct value for the page's /ColorSpace); undefined for a device colour. */
export function calibratedSpace(c: ColourOp): PdfValue | undefined {
  if (c.space === 'calgray') return [new PdfName('CalGray'), new PdfDict([['WhitePoint', [...WHITE_POINT]], ['Gamma', GAMMA]])];
  if (c.space === 'calrgb') {
    return [new PdfName('CalRGB'), new PdfDict([['WhitePoint', [...WHITE_POINT]], ['Gamma', [GAMMA, GAMMA, GAMMA]], ['Matrix', [...SRGB_MATRIX]]])];
  }
  return undefined;
}

/** The visible area: the crop box clipped to the media box; the media box when they do not overlap. */
export function visibleBox(geometry: PageGeometry): [number, number, number, number] {
  const m = geometry.media;
  const c = geometry.crop;
  if (!c) return m;
  const box: [number, number, number, number] = [Math.max(m[0], c[0]), Math.max(m[1], c[1]), Math.min(m[2], c[2]), Math.min(m[3], c[3])];
  return box[2] > box[0] && box[3] > box[1] ? box : m;
}

/** A line: glyph indexes `from` to `to` (exclusive) of the text, and an ellipsis after them when cut. */
interface Line {
  from: number;
  to: number;
  ellipsis: boolean;
  width: number;
}

/**
 * Breaks the glyphs into lines no wider than `room` (in font units): at spaces, and with `hard` also inside a word
 * that is wider than a line. Spaces at a break are dropped. Undefined when a word does not fit and `hard` is not set.
 */
function breakLines(gids: readonly number[], cps: readonly number[], advance: (g: number) => number, room: number, hard: boolean): Line[] | undefined {
  const lines: Line[] = [];
  let i = 0;
  const n = gids.length;
  while (i < n) {
    while (i < n && cps[i] === SPACE) i += 1;
    if (i >= n) break;
    const from = i;
    let width = 0;
    let lastBreak = -1; // index of a space after which the line can end
    let widthAtBreak = 0;
    while (i < n) {
      const w = advance(gids[i]);
      if (cps[i] === SPACE) {
        lastBreak = i;
        widthAtBreak = width;
      }
      if (width + w > room && cps[i] !== SPACE) {
        if (lastBreak > from) {
          // End the line at the last space; the next starts after it.
          lines.push({ from, to: lastBreak, ellipsis: false, width: widthAtBreak });
          i = lastBreak + 1;
          break;
        }
        if (!hard) return undefined;
        if (i === from) i += 1; // a glyph wider than a line goes on a line of its own
        lines.push({ from, to: i, ellipsis: false, width: i === from + 1 && width === 0 ? w : width });
        break;
      }
      width += w;
      i += 1;
      if (i === n) {
        let to = n;
        while (to > from && cps[to - 1] === SPACE) to -= 1;
        let trimmed = width;
        for (let k = to; k < n; k += 1) trimmed -= advance(gids[k]);
        lines.push({ from, to, ellipsis: false, width: trimmed });
      }
    }
  }
  return lines;
}

/** `line` cut from its end until it and an ellipsis fit in `room`. */
function cutWithEllipsis(line: Line, gids: readonly number[], cps: readonly number[], advance: (g: number) => number, room: number, ellipsisWidth: number): Line {
  let to = line.to;
  let width = line.width;
  while (to > line.from && width + ellipsisWidth > room) {
    to -= 1;
    width -= advance(gids[to]);
  }
  // No space before the ellipsis.
  while (to > line.from && cps[to - 1] === SPACE) {
    to -= 1;
    width -= advance(gids[to]);
  }
  return { from: line.from, to, ellipsis: true, width: width + ellipsisWidth };
}

/** Maps a point of the displayed page to default user space, and the displayed x and y directions. */
function displayFrame(v: [number, number, number, number], rotate: number): { w: number; h: number; at: (x: number, y: number) => [number, number]; ex: [number, number]; ey: [number, number] } {
  const [x0, y0, x1, y1] = v;
  const w = x1 - x0;
  const h = y1 - y0;
  switch (rotate) {
    case 90:
      return { w: h, h: w, at: (x, y) => [x1 - y, y0 + x], ex: [0, 1], ey: [-1, 0] };
    case 180:
      return { w, h, at: (x, y) => [x1 - x, y1 - y], ex: [-1, 0], ey: [0, -1] };
    case 270:
      return { w: h, h: w, at: (x, y) => [x0 + y, y1 - x], ex: [0, -1], ey: [1, 0] };
    default:
      return { w, h, at: (x, y) => [x0 + x, y0 + y], ex: [1, 0], ey: [0, 1] };
  }
}

/**
 * The stamp on one page. The text is broken at spaces into at most 3 lines that grow away from the edge it is placed
 * at; if it still does not fit, the size shrinks in steps of 0.25 pt down to 4 pt; at 4 pt a word wider than a line is
 * broken inside, and what does not fit in 3 lines is cut with "…". Margins and size are points of the displayed page.
 */
export function layoutStamp(geometry: PageGeometry, text: ShapedText, font: BundledFont, style: StampStyle, fontName: string): StampLayout {
  const unit = Number.isFinite(geometry.userUnit) && geometry.userUnit > 0 ? geometry.userUnit : 1;
  const rotate = Number.isInteger(geometry.rotate) && geometry.rotate % 90 === 0 ? ((geometry.rotate % 360) + 360) % 360 : 0;
  const frame = displayFrame(visibleBox(geometry), rotate);
  const upm = font.unitsPerEm;
  const ascent = font.ascent / upm;
  const descent = font.descent / upm; // negative
  let side = (style.margin ?? SIDE) / unit;
  let edge = (style.margin ?? EDGE) / unit;
  // A page too small for its margins is used whole.
  if (frame.w - 2 * side <= 0) side = 0;
  const { gids, codePoints: cps } = text;
  const advance = (g: number): number => font.advance(g);
  const room = frame.w - 2 * side;

  const blockHeight = (s: number, count: number): number => s * ((ascent - descent) + LEADING * (count - 1));
  if (frame.h - 2 * edge < blockHeight(LEAST / unit, 1)) edge = 0;
  const height = frame.h - 2 * edge;

  // The largest size from the one asked down to 4 pt at which the text fits whole, broken at spaces.
  let size = style.size / unit;
  let lines: Line[] | undefined;
  for (let pt = style.size; pt >= LEAST - 1e-9; pt -= STEP) {
    const s = pt / unit;
    const tried = breakLines(gids, cps, advance, (room / s) * upm, false);
    if (tried && tried.length <= MAX_LINES && blockHeight(s, tried.length) <= height) {
      size = s;
      lines = tried;
      break;
    }
  }
  let truncated = false;
  if (!lines) {
    size = LEAST / unit;
    const units = (room / size) * upm;
    const all = breakLines(gids, cps, advance, units, true) ?? [];
    let fit = MAX_LINES;
    while (fit > 1 && blockHeight(size, fit) > height) fit -= 1;
    if (all.length <= fit) lines = all;
    else {
      truncated = true;
      lines = all.slice(0, fit);
      // The last line holds the rest of the text, cut to fit with an ellipsis.
      const last = lines[fit - 1];
      let width = 0;
      for (let k = last.from; k < gids.length; k += 1) width += advance(gids[k]);
      const ellipsisGid = font.glyphOf(ELLIPSIS);
      const ellipsisWidth = ellipsisGid === undefined ? 0 : advance(ellipsisGid);
      lines[fit - 1] = cutWithEllipsis({ from: last.from, to: gids.length, ellipsis: false, width }, gids, cps, advance, units, ellipsisWidth);
    }
  }

  const ellipsisGid = font.glyphOf(ELLIPSIS);
  const used = new Set<number>();
  const leading = LEADING * size;
  const count = Math.max(1, lines.length);
  const top = style.position.startsWith('top');
  // Baseline of the first line, in the displayed page: at the top, the first line's ascent at the margin; at the
  // bottom, the last line's baseline at the margin (its descent below it, but never below the page).
  const firstBaseline = top ? frame.h - edge - ascent * size : Math.max(edge, -descent * size) + leading * (count - 1);
  let body = '';
  let bx0 = Infinity;
  let bx1 = -Infinity;
  lines.forEach((line, i) => {
    const width = (line.width * size) / upm;
    const x = style.position.endsWith('left') ? side : style.position.endsWith('right') ? frame.w - side - width : (frame.w - width) / 2;
    const y = firstBaseline - leading * i;
    bx0 = Math.min(bx0, x);
    bx1 = Math.max(bx1, x + width);
    const [ox, oy] = frame.at(x, y);
    let hex = '';
    for (let k = line.from; k < line.to; k += 1) {
      used.add(gids[k]);
      hex += gids[k].toString(16).toUpperCase().padStart(4, '0');
    }
    if (line.ellipsis && ellipsisGid !== undefined) {
      used.add(ellipsisGid);
      hex += ellipsisGid.toString(16).toUpperCase().padStart(4, '0');
    }
    body += `${frame.ex.map(num).join(' ')} ${frame.ey.map(num).join(' ')} ${num(ox)} ${num(oy)} Tm\n<${hex}> Tj\n`;
  });
  if (lines.length === 0) {
    bx0 = side;
    bx1 = side;
  }
  const lowest = firstBaseline - leading * (count - 1);
  const corners = [frame.at(bx0, lowest + descent * size), frame.at(bx1, firstBaseline + ascent * size)];
  const box: [number, number, number, number] = [
    round(Math.min(corners[0][0], corners[1][0])),
    round(Math.min(corners[0][1], corners[1][1])),
    round(Math.max(corners[0][0], corners[1][0])),
    round(Math.max(corners[0][1], corners[1][1])),
  ];
  const content = `\nq\n${colourText(style.colour, style.colourSpace)}\nBT\n/${fontName} ${num(size)} Tf\n${body}ET\nQ\n`;
  return { size: round(size), lines: lines.length, truncated, box, content: new Uint8Array(Buffer.from(content, 'latin1')), gids: used };
}
