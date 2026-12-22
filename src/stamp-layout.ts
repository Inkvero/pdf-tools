// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Where the stamp goes on a page and the content stream that draws it.

import type { BundledFont, ShapedText } from './font/font.ts';
import { numberText } from './serialise.ts';
import type { StampPosition } from './types.ts';

export interface PageGeometry {
  media: [number, number, number, number];
  crop: [number, number, number, number] | undefined;
  rotate: number;
  userUnit: number;
}

export type ColourOp = { space: 'gray'; v: [number] } | { space: 'rgb'; v: [number, number, number] } | { space: 'cmyk'; v: [number, number, number, number] };

export interface StampStyle {
  position: StampPosition;
  size: number;
  margin: number | undefined;
  colour: ColourOp;
}

export interface StampLayout {
  size: number;
  lines: number;
  truncated: boolean;
  /** The box the text takes, in the page's default user space. */
  box: [number, number, number, number];
  /** The content stream: starts and ends with an end of line, its own `q` ... `Q`. */
  content: Uint8Array;
  gids: ReadonlySet<number>;
}

/** Distance of the text from the side and from the bottom of the visible area, in points. */
const SIDE = 24;
const BOTTOM = 12;

const round = (n: number): number => Math.round(n * 1000) / 1000;
const num = (n: number): string => numberText(round(n));

/** The colour `rgb` in the colour space of the file's output intent (RGB when it has none). */
export function colourFor(rgb: readonly [number, number, number], intent: 'rgb' | 'gray' | 'cmyk' | undefined): ColourOp {
  const [r, g, b] = rgb;
  if (intent === 'gray') return { space: 'gray', v: [round(0.299 * r + 0.587 * g + 0.114 * b)] };
  if (intent === 'cmyk') {
    const k = 1 - Math.max(r, g, b);
    if (k >= 1) return { space: 'cmyk', v: [0, 0, 0, 1] };
    const f = (x: number): number => round((1 - x - k) / (1 - k));
    return { space: 'cmyk', v: [f(r), f(g), f(b), round(k)] };
  }
  return { space: 'rgb', v: [r, g, b] };
}

const colourText = (c: ColourOp): string => `${c.v.map(num).join(' ')} ${c.space === 'gray' ? 'g' : c.space === 'rgb' ? 'rg' : 'k'}`;

/**
 * The stamp on one page: one line at the bottom left of the visible area (the crop box within the media box), in the
 * unrotated page space. Placement by `position`, rotation, user unit and fitting come with the layout's next step.
 */
export function layoutStamp(geometry: PageGeometry, text: ShapedText, font: BundledFont, style: StampStyle, fontName: string): StampLayout {
  const [mx0, my0] = geometry.media;
  const [cx0, cy0, cx1, cy1] = geometry.crop ?? geometry.media;
  const x0 = Math.max(mx0, Math.min(cx0, cx1));
  const y0 = Math.max(my0, Math.min(cy0, cy1));
  const size = style.size;
  const x = x0 + (style.margin ?? SIDE);
  const y = y0 + (style.margin ?? BOTTOM);
  let width = 0;
  for (const gid of text.gids) width += font.advance(gid);
  width = (width * size) / font.unitsPerEm;
  const hex = text.gids.map((g) => g.toString(16).toUpperCase().padStart(4, '0')).join('');
  const content =
    `\nq\n${colourText(style.colour)}\nBT\n/${fontName} ${num(size)} Tf\n${num(x)} ${num(y)} Td\n<${hex}> Tj\nET\nQ\n`;
  const box: [number, number, number, number] = [
    round(x),
    round(y + (font.descent * size) / font.unitsPerEm),
    round(x + width),
    round(y + (font.ascent * size) / font.unitsPerEm),
  ];
  return { size, lines: 1, truncated: false, box, content: new Uint8Array(Buffer.from(content, 'latin1')), gids: new Set(text.gids) };
}
