// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Pages that reach one object in two roles on the way to the streams they draw (see stamp-reached-roles.test.ts),
// made in code.

import { buildPdf, type PdfObject } from './build.ts';

/** The object read in two roles. */
export const N = 20;
/** The streams a role's payload reaches, each restoring more states than it saves (or balanced, for the control). */
export const BAD = { form: 30, tiling: 31, type3: 32, glyph: 33, softMask: 34 };
export const FORM = '/Type /XObject /Subtype /Form /BBox [0 0 595 842]';
export const T3 = '/Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000]';
export const SURPLUS = 'Q Q 1 0 0 1 5000 5000 cm\n';
export const BALANCED = 'q 1 0 0 1 5 5 cm Q\n';

function payloads(bad: boolean): PdfObject[] {
  const body = bad ? SURPLUS : BALANCED;
  return [
    { num: BAD.form, dict: FORM, stream: body },
    { num: BAD.tiling, dict: '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 20 20] /XStep 20 /YStep 20 /Resources << >>', stream: body },
    { num: BAD.type3, body: `<< ${T3} /CharProcs << /a ${BAD.glyph} 0 R >> >>` },
    { num: BAD.glyph, dict: '', stream: `1000 0 0 0 1000 1000 d1 ${body}` },
    { num: BAD.softMask, dict: `${FORM} /Group << /S /Transparency /CS /DeviceGray >>`, stream: body },
  ];
}

export const SMASK = (g: number): string => `<< /SMask << /S /Luminosity /G ${g} 0 R >> >>`;

export interface Role {
  name: string;
  /** Whether the object must be a stream in this role. */
  stream?: boolean;
  /** The `/Subtype` the role needs, if any. */
  subtype?: string;
  /** Other keys the role needs on the object. */
  needs?: string;
  /** Entries of a resource dictionary that reach the object in this role; `host` is a free number for an object they need. */
  reach: (host: number) => { resources: string; objects: PdfObject[] };
  /** What the object holds that, read in this role, reaches a payload. */
  payload: string;
  /** For the glyph role: the payload is the object's own content. */
  ownContent?: boolean;
}

export const ROLES: Role[] = [
  {
    name: 'resource dictionary',
    reach: (host) => ({ resources: `/XObject << /H ${host} 0 R >>`, objects: [{ num: host, dict: `${FORM} /Resources ${N} 0 R`, stream: BALANCED }] }),
    payload: `/XObject << /RB ${BAD.form} 0 R >>`,
  },
  { name: '/XObject dictionary', reach: () => ({ resources: `/XObject ${N} 0 R`, objects: [] }), payload: `/XB ${BAD.form} 0 R` },
  { name: '/Pattern dictionary', reach: () => ({ resources: `/Pattern ${N} 0 R`, objects: [] }), payload: `/PB ${BAD.tiling} 0 R` },
  { name: '/Font dictionary', reach: () => ({ resources: `/Font ${N} 0 R`, objects: [] }), payload: `/FB ${BAD.type3} 0 R` },
  { name: '/ExtGState dictionary', reach: () => ({ resources: `/ExtGState ${N} 0 R`, objects: [] }), payload: `/GB ${SMASK(BAD.softMask)}` },
  {
    name: 'Type 3 font',
    subtype: 'Type3',
    needs: T3.replace('/Type /Font /Subtype /Type3 ', ''),
    reach: () => ({ resources: `/Font << /T ${N} 0 R >>`, objects: [] }),
    payload: `/CharProcs << /a ${BAD.glyph} 0 R >>`,
  },
  {
    name: 'Type 3 font of a graphics state',
    subtype: 'Type3',
    needs: T3.replace('/Type /Font /Subtype /Type3 ', ''),
    reach: () => ({ resources: `/ExtGState << /GF << /Font [${N} 0 R 12] >> >>`, objects: [] }),
    payload: `/CharProcs << /a ${BAD.glyph} 0 R >>`,
  },
  {
    name: '/CharProcs',
    reach: (host) => ({ resources: `/Font << /T ${host} 0 R >>`, objects: [{ num: host, body: `<< ${T3} /CharProcs ${N} 0 R >>` }] }),
    payload: `/a ${BAD.glyph} 0 R`,
  },
  { name: 'graphics state', reach: () => ({ resources: `/ExtGState << /G ${N} 0 R >>`, objects: [] }), payload: `/SMask << /S /Luminosity /G ${BAD.softMask} 0 R >>` },
  {
    name: 'form',
    stream: true,
    subtype: 'Form',
    needs: '/Type /XObject /BBox [0 0 595 842]',
    reach: () => ({ resources: `/XObject << /X ${N} 0 R >>`, objects: [] }),
    payload: `/Resources << /XObject << /RB ${BAD.form} 0 R >> >>`,
  },
  {
    name: 'tiling pattern',
    stream: true,
    needs: '/PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 20 20] /XStep 20 /YStep 20',
    reach: () => ({ resources: `/Pattern << /P ${N} 0 R >>`, objects: [] }),
    payload: `/Resources << /XObject << /RB ${BAD.form} 0 R >> >>`,
  },
  {
    name: 'soft-mask group',
    stream: true,
    needs: '/Group << /S /Transparency /CS /DeviceGray >>',
    reach: () => ({ resources: `/ExtGState << /S ${SMASK(N)} >>`, objects: [] }),
    payload: `/Resources << /XObject << /RB ${BAD.form} 0 R >> >>`,
  },
  {
    name: 'glyph procedure',
    stream: true,
    reach: (host) => ({ resources: `/Font << /T ${host} 0 R >>`, objects: [{ num: host, body: `<< ${T3} /CharProcs << /a ${N} 0 R >> >>` }] }),
    payload: '',
    ownContent: true,
  },
];

/**
 * A page that meets object N first in role `a` (through a form in its resources) and then in role `b` (through a
 * form inside a form, one level deeper), N holding what both need and `b`'s payload; the payload's stream surplus or
 * balanced.
 */
export function pair(a: Role, b: Role, bad: boolean): Uint8Array {
  const first = a.reach(60);
  const second = b.reach(61);
  const subtype = a.subtype ?? b.subtype;
  const keys = [subtype ? `/Subtype /${subtype}` : '', a.needs ?? '', b.needs === a.needs ? '' : (b.needs ?? ''), b.ownContent ? '' : b.payload].filter(Boolean).join(' ');
  const content = b.ownContent ? `1000 0 0 0 1000 1000 d1 ${bad ? SURPLUS : BALANCED}` : BALANCED;
  const n: PdfObject = a.stream || b.stream ? { num: N, dict: keys, stream: content } : { num: N, body: `<< ${keys} >>` };
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /WA 50 0 R /WB 51 0 R >> >> /Contents 10 0 R >>` },
      { num: 10, dict: '', stream: 'q /WA Do Q q /WB Do Q\n0 0 1 rg 300 300 50 50 re f\n' },
      { num: 50, dict: `${FORM} /Resources << ${first.resources} >>`, stream: BALANCED },
      { num: 51, dict: `${FORM} /Resources << /XObject << /WC 52 0 R >> >>`, stream: BALANCED },
      { num: 52, dict: `${FORM} /Resources << ${second.resources} >>`, stream: BALANCED },
      n,
      ...first.objects,
      ...second.objects,
      ...payloads(bad),
    ],
  });
}

export const PAIRS = ROLES.flatMap((a) => ROLES.filter((b) => b !== a && !(a.subtype && b.subtype && a.subtype !== b.subtype)).map((b) => [a, b] as const));

// Inputs that showed a stream hidden by a mark in another role, by name; each made with the stream that restores more
// states than it saves (refused), or balanced (stamped).
export function file(resources: string, contents: string, objects: PdfObject[]): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources ${resources} /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: contents },
      { num: 6, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
      ...objects,
    ],
  });
}

const DRAW = (op: string): string => `${Array.from({ length: 3 }, () => op).join('\n')}\n0 0 1 rg 300 300 50 50 re f\n`;
const T3CALL = 'q BT /T3 40 Tf 120 100 Td (a) Tj ET Q';

/** The named inputs: [name, the input with the surplus stream or balanced]. */
export const NAMED: [string, (bad: boolean) => Uint8Array][] = [
  // A resource dictionary that is a form's /Resources and also the page's graphics state.
  [
    'alias-gs-resources',
    (bad) =>
      file('<< /Font << /F1 6 0 R >> /XObject << /Fx 7 0 R >> /ExtGState << /GS0 30 0 R >> >>', 'q /GS0 gs /Fx Do Q\n', [
        { num: 7, dict: `${FORM} /Resources 30 0 R`, stream: '/Fy Do\n' },
        { num: 12, dict: FORM, stream: bad ? SURPLUS : BALANCED },
        { num: 30, body: '<< /XObject << /Fy 12 0 R >> >>' },
      ]),
  ],
  // A Type 3 font whose /Resources is the font dictionary itself; its glyph draws a form.
  [
    't3-own-resources',
    (bad) =>
      file('<< /Font << /F1 6 0 R /T3 8 0 R >> >>', T3CALL, [
        { num: 8, body: `<< ${T3} /CharProcs << /a 9 0 R >> /Resources 8 0 R /XObject << /Fm 12 0 R >> >>` },
        { num: 9, dict: '', stream: '1000 0 0 0 1000 1000 d1\n/Fm Do\n' },
        { num: 12, dict: FORM, stream: bad ? SURPLUS : BALANCED },
      ]),
  ],
  // /CharProcs that is the same object as the page's /XObject dictionary.
  [
    'alias-charprocs',
    (bad) =>
      file('<< /Font << /F1 6 0 R /T3 8 0 R >> /XObject 20 0 R >>', T3CALL, [
        { num: 8, body: `<< ${T3} /CharProcs 20 0 R >>` },
        { num: 20, body: '<< /a 9 0 R >>' },
        { num: 9, dict: '', stream: `1000 0 0 0 1000 1000 d1\n${bad ? 'Q Q 2 0 0 2 0 0 cm 0 0 1000 1000 re f' : '0 0 1000 1000 re f'}\n` },
      ]),
  ],
  // A resource dictionary that is a form's /Resources and also the page's /ExtGState dictionary.
  [
    'role-gs',
    (bad) =>
      file('<< /XObject << /F 5 0 R >> /ExtGState 7 0 R >>', DRAW('q /F Do Q'), [
        { num: 5, dict: `${FORM} /Resources 7 0 R`, stream: 'q /M Do Q' },
        { num: 7, body: '<< /XObject << /M 8 0 R >> >>' },
        { num: 8, dict: FORM, stream: bad ? SURPLUS : BALANCED },
      ]),
  ],
  // A dictionary that is a Type 3 font's /CharProcs and also the page's /XObject dictionary.
  [
    'role-charprocs',
    (bad) =>
      file('<< /XObject 7 0 R /Font << /T 5 0 R >> >>', DRAW('q BT /T 50 Tf 300 300 Td (a) Tj ET Q'), [
        { num: 5, body: `<< ${T3} /CharProcs 7 0 R >>` },
        { num: 7, body: '<< /a 8 0 R >>' },
        { num: 8, dict: '', stream: `1000 0 0 0 1000 1000 d1 ${bad ? SURPLUS : BALANCED}` },
      ]),
  ],
  // A form that is also a glyph procedure, met first as the glyph, then as a form whose resources draw a form.
  [
    'role-glyph-form',
    (bad) =>
      file('<< /XObject << /F 5 0 R >> /Font << /T 7 0 R >> >>', DRAW('q /F Do Q'), [
        { num: 5, dict: `${FORM} /Resources << /XObject << /N 9 0 R >> >>`, stream: 'q /N Do Q' },
        { num: 7, body: `<< ${T3} /CharProcs << /a 9 0 R >> >>` },
        { num: 8, dict: FORM, stream: bad ? SURPLUS : BALANCED },
        { num: 9, dict: `${FORM} /Resources << /XObject << /M 8 0 R >> >>`, stream: 'q /M Do Q' },
      ]),
  ],
  // A form whose /Resources is the form itself, naming a form.
  [
    'self-resources',
    (bad) =>
      file('<< /XObject << /F 5 0 R >> >>', DRAW('q /F Do Q'), [
        { num: 5, dict: `${FORM} /Resources 5 0 R /XObject << /M 8 0 R >>`, stream: 'q /M Do Q' },
        { num: 8, dict: FORM, stream: bad ? SURPLUS : BALANCED },
      ]),
  ],
  // One dictionary that is the page's /XObject and /Pattern dictionary: one of its entries a tiling pattern.
  [
    'xobject-and-pattern',
    (bad) =>
      file('<< /XObject 7 0 R /Pattern 7 0 R >>', 'q /Pattern cs /P scn 100 100 200 200 re f Q\n', [
        { num: 7, body: '<< /P 8 0 R >>' },
        { num: 8, dict: '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 20 20] /XStep 20 /YStep 20 /Resources << >>', stream: bad ? SURPLUS : BALANCED },
      ]),
  ],
  // A Type 3 font set through a graphics state's /Font entry, not in /Font.
  [
    'gs-font-type3',
    (bad) =>
      file('<< /ExtGState << /G << /Font [5 0 R 50] >> >> >>', 'q BT /G gs 300 300 Td (a) Tj ET Q\n0 0 1 rg 300 300 50 50 re f\n', [
        { num: 5, body: `<< ${T3} /CharProcs << /a 7 0 R >> >>` },
        { num: 7, dict: '', stream: `1000 0 0 0 1000 1000 d1 ${bad ? 'Q Q Q Q Q Q Q Q 1 0 0 1 5000 5000 cm' : BALANCED}` },
      ]),
  ],
];

