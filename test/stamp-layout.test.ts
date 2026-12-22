// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import { bundledFont, shapeText, type ShapedText } from '../src/font/font.ts';
import { stamp } from '../src/index.ts';
import { colourFor, layoutStamp, visibleBox, type PageGeometry, type StampLayout, type StampStyle } from '../src/stamp-layout.ts';
import type { StampPosition } from '../src/types.ts';
import { availableReaders, extractText, render } from './support/readers.ts';
import { stampCase } from './support/stamp-cases.ts';

const font = bundledFont();
const shape = (t: string): ShapedText => shapeText(t, font, 'refuse');
const g = (o: Partial<PageGeometry> = {}): PageGeometry => ({ media: [0, 0, 595, 842], crop: undefined, rotate: 0, userUnit: 1, ...o });
const style = (o: Partial<StampStyle> = {}): StampStyle => ({ position: 'bottom-left', size: 7, margin: undefined, colour: { space: 'gray', v: [0.35] }, ...o });
const POSITIONS: StampPosition[] = ['bottom-left', 'bottom-center', 'bottom-right', 'top-left', 'top-center', 'top-right'];

const gidToChar = new Map<number, string>();
for (const [cp, gid] of font.cmap) if (!gidToChar.has(gid)) gidToChar.set(gid, String.fromCodePoint(cp));

/** The text the content stream draws, its lines joined with a line feed. */
function contentText(l: StampLayout): string {
  const content = Buffer.from(l.content).toString('latin1');
  return [...content.matchAll(/<([0-9A-F]*)> Tj/g)].map((m) => (m[1].match(/.{4}/g) ?? []).map((h) => gidToChar.get(parseInt(h, 16)) ?? '\uFFFD').join('')).join('\n');
}

const inside = (b: number[], v: number[]): boolean => b[0] >= v[0] - 1e-6 && b[1] >= v[1] - 1e-6 && b[2] <= v[2] + 1e-6 && b[3] <= v[3] + 1e-6;

/** The position on the page as displayed (after /Rotate) that the box's centre lies in. */
function displayedCorner(b: number[], geo: PageGeometry): StampPosition {
  const [x0, y0, x1, y1] = visibleBox(geo);
  const x = (b[0] + b[2]) / 2;
  const y = (b[1] + b[3]) / 2;
  const [X, Y, W, H] =
    geo.rotate === 90 ? [y - y0, x1 - x, y1 - y0, x1 - x0]
    : geo.rotate === 180 ? [x1 - x, y1 - y, x1 - x0, y1 - y0]
    : geo.rotate === 270 ? [y1 - y, x - x0, y1 - y0, x1 - x0]
    : [x - x0, y - y0, x1 - x0, y1 - y0];
  const across = X < W / 3 ? 'left' : X > (2 * W) / 3 ? 'right' : 'center';
  return `${Y < H / 2 ? 'bottom' : 'top'}-${across}` as StampPosition;
}

test('defaults: 24 from the side, 12 from the bottom, size 7, one line', () => {
  const l = layoutStamp(g(), shape('Beleg'), font, style(), 'IvStamp');
  expect(l.size).toBe(7);
  expect(l.lines).toBe(1);
  expect(l.truncated).toBe(false);
  expect(l.box[0]).toBeCloseTo(24, 1);
  expect(l.box[1]).toBeGreaterThanOrEqual(12 - 7 * 0.25);
  expect(contentText(l)).toBe('Beleg');
});

test('the content is q, the colour, BT, Tf, a Tm per line, Tj, ET, Q, between ends of line', () => {
  const content = Buffer.from(layoutStamp(g(), shape('Beleg'), font, style(), 'IvStamp').content).toString('latin1');
  expect(content).toMatch(/^\nq\n0\.35 g\nBT\n\/IvStamp 7 Tf\n1 0 0 1 24 12 Tm\n<[0-9A-F]+> Tj\nET\nQ\n$/);
  expect(content).not.toMatch(/ gs|\/CA|\/ca/);
});

test('breaks at spaces into at most 3 lines, then shrinks to 4 pt, then cuts with …', () => {
  const narrow = g({ media: [0, 0, 120, 200] });
  const words = layoutStamp(g({ media: [0, 0, 90, 200] }), shape('aaaa bbbb cccc dddd'), font, style(), 'F');
  expect(words.lines).toBeGreaterThan(1);
  expect(words.lines).toBeLessThanOrEqual(3);
  expect(words.truncated).toBe(false);
  expect(contentText(words).replace(/\n/g, ' ')).toBe('aaaa bbbb cccc dddd');
  const long = layoutStamp(narrow, shape('x'.repeat(500)), font, style(), 'F');
  expect(long.size).toBe(4);
  expect(long.truncated).toBe(true);
  expect(long.lines).toBe(3);
  expect(contentText(long)).toMatch(/…$/);
  expect(inside(long.box, [0, 0, 120, 200])).toBe(true);
});

test('the size shrinks only as far as the whole text needs', () => {
  // A word slightly wider than the room at 7 pt fits at a smaller size above 4 pt, whole.
  const narrow = g({ media: [0, 0, 100, 200] });
  const l = layoutStamp(narrow, shape('Rechnungsnummer'), font, style(), 'F');
  expect(l.truncated).toBe(false);
  expect(l.size).toBeLessThan(7);
  expect(l.size).toBeGreaterThan(4);
  expect(contentText(l)).toBe('Rechnungsnummer');
  expect(l.box[2]).toBeLessThanOrEqual(100 - 24 + 1e-6);
});

test('lines grow away from the edge they are placed at', () => {
  const narrow = g({ media: [0, 0, 90, 400] });
  const bottom = layoutStamp(narrow, shape('aaaa bbbb cccc'), font, style(), 'F');
  const top = layoutStamp(narrow, shape('aaaa bbbb cccc'), font, style({ position: 'top-left' }), 'F');
  expect(bottom.lines).toBeGreaterThan(1);
  expect(bottom.box[1]).toBeLessThan(12);
  expect(bottom.box[3]).toBeGreaterThan(12 + 7 * 1.2);
  expect(top.box[3]).toBeCloseTo(400 - 12, 0);
});

test('the box lies in the visible area (CropBox clipped to MediaBox) for all 6 positions x 4 rotations', () => {
  for (const rotate of [0, 90, 180, 270]) {
    for (const position of POSITIONS) {
      const geo = g({ media: [-50, 20, 700, 900], crop: [10, 40, 600, 1200], rotate });
      const b = layoutStamp(geo, shape('Beleg'), font, style({ position }), 'F').box;
      expect(inside(b, [10, 40, 600, 900]), `${rotate} ${position}`).toBe(true);
      expect(displayedCorner(b, geo), `${rotate} ${position}`).toBe(position);
    }
  }
});

test('the text reads upright: its direction on the displayed page is to the right', () => {
  const tm: Record<number, string> = { 0: '1 0 0 1', 90: '0 1 -1 0', 180: '-1 0 0 -1', 270: '0 -1 1 0' };
  for (const rotate of [0, 90, 180, 270]) {
    const content = Buffer.from(layoutStamp(g({ rotate }), shape('x'), font, style(), 'F').content).toString('latin1');
    expect(content, String(rotate)).toContain(`\n${tm[rotate]} `);
  }
});

test('an empty overlap of crop and media box uses the media box; a /Rotate not a multiple of 90 is 0', () => {
  const l = layoutStamp(g({ crop: [700, 900, 800, 1000] }), shape('x'), font, style(), 'F');
  expect(l.box[0]).toBeCloseTo(24, 1);
  const odd = layoutStamp(g({ rotate: 45 }), shape('x'), font, style(), 'F');
  expect(Buffer.from(odd.content).toString('latin1')).toContain('\n1 0 0 1 ');
});

test('/UserUnit 2 halves sizes and margins in user space', () => {
  const l = layoutStamp(g({ userUnit: 2 }), shape('x'), font, style(), 'F');
  expect(l.size).toBe(3.5);
  expect(l.box[0]).toBeCloseTo(12, 1);
});

test('a given margin applies to every edge', () => {
  const l = layoutStamp(g(), shape('x'), font, style({ margin: 40, position: 'bottom-right' }), 'F');
  expect(l.box[2]).toBeCloseTo(595 - 40, 1);
});

test('colour follows the output intent', () => {
  expect(colourFor([0.35, 0.35, 0.35], undefined)).toEqual({ space: 'rgb', v: [0.35, 0.35, 0.35] });
  expect(colourFor([0.35, 0.35, 0.35], 'gray')).toEqual({ space: 'gray', v: [0.35] });
  expect(colourFor([0.35, 0.35, 0.35], 'cmyk')).toEqual({ space: 'cmyk', v: [0, 0, 0, 0.65] });
  expect(colourFor([0, 0, 0], 'cmyk')).toEqual({ space: 'cmyk', v: [0, 0, 0, 1] });
  expect(colourFor([1, 0, 0], 'rgb')).toEqual({ space: 'rgb', v: [1, 0, 0] });
});

test('rendered upright in the displayed bottom left for every rotation', { timeout: 120_000 }, async () => {
  const tools = availableReaders().filter((t) => t !== 'pdfjs');
  const text = 'MMMMMMMMMMMMMMMMMMMM';
  for (const name of ['rotate-0-crop', 'rotate-90-crop', 'rotate-180-crop', 'rotate-270-crop'] as const) {
    const input = stampCase(name);
    const { bytes } = await stamp(input, { text, size: 12 });
    for (const tool of availableReaders()) for (const p of await extractText(tool, bytes)) expect(p, `${name} ${tool}`).toContain(text);
    for (const tool of tools) {
      const before = await render(tool, input, 0);
      const after = await render(tool, bytes, 0);
      expect([after.width, after.height]).toEqual([before.width, before.height]);
      // The new ink: pixels dark in the stamped page and not in the original.
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (let y = 0; y < after.height; y += 1) {
        for (let x = 0; x < after.width; x += 1) {
          const p = 4 * (y * after.width + x);
          const dark = (im: typeof after): boolean => im.rgba[p] < 128 && im.rgba[p + 1] < 128 && im.rgba[p + 2] < 128;
          if (dark(after) && !dark(before)) {
            x0 = Math.min(x0, x);
            y0 = Math.min(y0, y);
            x1 = Math.max(x1, x);
            y1 = Math.max(y1, y);
          }
        }
      }
      expect(x1, `${name} ${tool}: no new ink`).toBeGreaterThan(x0);
      // A line across the page, not down it, in the bottom left corner of the image (y grows downwards).
      expect(x1 - x0, `${name} ${tool}`).toBeGreaterThan(3 * (y1 - y0));
      expect(x0, `${name} ${tool}`).toBeLessThan(after.width / 3);
      expect(y0, `${name} ${tool}`).toBeGreaterThan(after.height / 2);
    }
  }
});
