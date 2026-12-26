// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The two small ICC profiles the stamp draws in when it may not use a device colour space (see `colourFor` in
// stamp-layout.ts): a grey one and an RGB one, both standing for sRGB, so that a reader that manages colour draws the
// stamp as it draws the same values in DeviceGray or DeviceRGB. They are made here, byte by byte, not read from a file.
//
// Each is an ICC version 2.1 display profile (class `mntr`, connection space `XYZ `, D50) with the tags such a profile
// needs: `desc`, `cprt`, `wtpt` and, for grey, `kTRC`; for RGB, `rXYZ`, `gXYZ`, `bXYZ` (sRGB's primaries adapted to D50,
// as the sRGB profile of IEC 61966-2-1 has them) and `rTRC`, `gTRC`, `bTRC`, which share one curve. The curve is sRGB's
// (IEC 61966-2-1) sampled at 256 points. The bytes are the same on every call.

/** Points the sRGB curve is sampled at. */
const CURVE_POINTS = 256;

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number): number[] => [(n >>> 8) & 255, n & 255];
const zeros = (n: number): number[] => new Array<number>(n).fill(0);
/** A number as s15Fixed16Number. */
const s15 = (x: number): number => Math.round(x * 65536) >>> 0;
const xyz = (x: number, y: number, z: number): number[] => [...ascii('XYZ '), ...zeros(4), ...u32(s15(x)), ...u32(s15(y)), ...u32(s15(z))];

/** A textDescriptionType: the ASCII text, no Unicode or ScriptCode text. */
const desc = (text: string): number[] => [...ascii('desc'), ...zeros(4), ...u32(text.length + 1), ...ascii(text), 0, ...u32(0), ...u32(0), ...zeros(2 + 1 + 67)];
const textTag = (text: string): number[] => [...ascii('text'), ...zeros(4), ...ascii(text), 0];

/** sRGB's curve from encoded value to linear light, sampled at CURVE_POINTS points as a curveType. */
function srgbCurve(): number[] {
  const out = [...ascii('curv'), ...zeros(4), ...u32(CURVE_POINTS)];
  for (let i = 0; i < CURVE_POINTS; i += 1) {
    const v = i / (CURVE_POINTS - 1);
    const linear = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    out.push(...u16(Math.round(linear * 65535)));
  }
  return out;
}

/** A profile of `space` (`GRAY`, `RGB `) with the tags given; a tag given as a signature shares that tag's data. */
function profile(space: string, tags: [string, number[] | string][]): Uint8Array {
  const table: number[] = [];
  const data: number[] = [];
  const placed = new Map<string, [number, number]>();
  let at = 128 + 4 + 12 * tags.length;
  for (const [sig, bytes] of tags) {
    if (typeof bytes === 'string') {
      const [offset, length] = placed.get(bytes)!;
      table.push(...ascii(sig), ...u32(offset), ...u32(length));
      continue;
    }
    placed.set(sig, [at, bytes.length]);
    table.push(...ascii(sig), ...u32(at), ...u32(bytes.length));
    const padded = [...bytes, ...zeros((4 - (bytes.length % 4)) % 4)];
    data.push(...padded);
    at += padded.length;
  }
  const size = 128 + 4 + table.length + data.length;
  const header = [
    ...u32(size),
    ...zeros(4), // preferred CMM: none
    0x02, 0x10, 0, 0, // version 2.1.0
    ...ascii('mntr'),
    ...ascii(space),
    ...ascii('XYZ '),
    0x07, 0xea, 0, 1, 0, 1, ...zeros(6), // 2026-01-01 00:00:00, fixed so that the bytes never change
    ...ascii('acsp'),
    ...zeros(4 + 4 + 4 + 4 + 8 + 4), // platform, flags, manufacturer, model, attributes, rendering intent (perceptual)
    ...u32(s15(0.9642)), ...u32(s15(1)), ...u32(s15(0.8249)), // the connection space's illuminant, D50
    ...zeros(4 + 16 + 28), // creator, profile ID (none in version 2), reserved
  ];
  return new Uint8Array([...header, ...u32(tags.length), ...table, ...data]);
}

const COPYRIGHT = 'No copyright, use freely';
const D50_WHITE = xyz(0.9642, 1, 0.8249);

let grey: Uint8Array | undefined;
let rgb: Uint8Array | undefined;

/** The grey profile: sRGB's curve for the grey's lightness. */
export function greyProfile(): Uint8Array {
  grey ??= profile('GRAY', [
    ['desc', desc('sRGB grey')],
    ['cprt', textTag(COPYRIGHT)],
    ['wtpt', D50_WHITE],
    ['kTRC', srgbCurve()],
  ]);
  return grey;
}

/** The RGB profile: sRGB's primaries (adapted to D50) and curve. */
export function rgbProfile(): Uint8Array {
  rgb ??= profile('RGB ', [
    ['desc', desc('sRGB')],
    ['cprt', textTag(COPYRIGHT)],
    ['wtpt', D50_WHITE],
    ['rXYZ', xyz(0.4361, 0.2225, 0.0139)],
    ['gXYZ', xyz(0.3851, 0.7169, 0.0971)],
    ['bXYZ', xyz(0.1431, 0.0606, 0.7141)],
    ['rTRC', srgbCurve()],
    ['gTRC', 'rTRC'],
    ['bTRC', 'rTRC'],
  ]);
  return rgb;
}
