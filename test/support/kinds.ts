// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// One example of each kind of active content, and where it lives in a document, for the tests.

import { expect } from 'vitest';
import type { ActiveCounts, ActiveKind, Inspection } from '../../src/index.ts';
import { escapeName, type DocParts, type PdfObject } from './build.ts';

export const KINDS: ActiveKind[] = [
  'javascript', 'launch', 'uri', 'uriOther', 'submitForm', 'importData', 'embeddedFile', 'xfa', 'richMedia', 'openAction',
  'additionalActions', 'goToRemote', 'goToEmbedded', 'media', 'threeD', 'unresolved',
];

export const zero = (): ActiveCounts => Object.fromEntries(KINDS.map((k) => [k, 0])) as ActiveCounts;

/** Expects exactly `expected` (all other kinds 0). */
export function expectActive(result: Inspection, expected: Partial<ActiveCounts>): void {
  expect(result.active).toEqual({ ...zero(), ...expected });
}

/** Writes a name, plainly (`/JavaScript`) or escaped (`/J#61vaScript`). */
export type NameWriter = (name: string) => string;
export const plain: NameWriter = (name) => `/${name}`;
export const escaped: NameWriter = (name) => escapeName(name);

/**
 * One kind of active content: object 9 (and more from 10) to add to a document, how the document refers to
 * it, and the counts it gives. `n` writes the names that identify the kind.
 */
export interface KindCase {
  kind: ActiveKind;
  /** The counts the case gives. */
  counts: Partial<ActiveCounts>;
  /** The body of object 9: its dictionary. */
  object: (n: NameWriter) => string;
  /** Further objects the case needs (numbers 10 to 19), outside any object stream. */
  extra?: PdfObject[];
  /** How the document refers to object 9. */
  refer: Pick<DocParts, 'catalog' | 'page'>;
  /** The name that identifies the kind, when it is the value of `/S` or `/Subtype` (for the indirect-name test). */
  typeKey?: 'S' | 'Subtype';
  typeName?: string;
}

const link = (action: string): string => `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /A ${action} >>]`;
const action = (n: NameWriter, s: string, rest: string): string => `<< /Type /Action /S ${n(s)} ${rest} >>`;

export const CASES: KindCase[] = [
  {
    kind: 'javascript',
    counts: { javascript: 1 },
    object: (n) => action(n, 'JavaScript', `${n('JS')} {{app.alert('SECRET-SCRIPT')}}`),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'JavaScript',
  },
  {
    kind: 'launch',
    counts: { launch: 1 },
    object: (n) => action(n, 'Launch', '/F {{SECRET-launch.exe}}'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'Launch',
  },
  {
    kind: 'uri',
    counts: { uri: 1 },
    object: (n) => action(n, 'URI', '/URI {{https://secret.example.invalid/x}}'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'URI',
  },
  {
    kind: 'submitForm',
    counts: { submitForm: 1 },
    object: (n) => action(n, 'SubmitForm', '/F << /FS /URL /F {{https://secret.example.invalid/submit}} >>'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'SubmitForm',
  },
  {
    kind: 'importData',
    counts: { importData: 1 },
    object: (n) => action(n, 'ImportData', '/F {{SECRET-data.fdf}}'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'ImportData',
  },
  {
    kind: 'goToRemote',
    counts: { goToRemote: 1 },
    object: (n) => action(n, 'GoToR', '/F {{SECRET-other.pdf}} /D [0 /Fit]'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'GoToR',
  },
  {
    kind: 'goToEmbedded',
    counts: { goToEmbedded: 1 },
    object: (n) => action(n, 'GoToE', '/T << /R /C /N {{SECRET-inner.pdf}} >> /D [0 /Fit]'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'GoToE',
  },
  {
    kind: 'media',
    counts: { media: 1 },
    object: (n) => action(n, 'Rendition', '/OP 0'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'Rendition',
  },
  {
    kind: 'richMedia',
    counts: { richMedia: 1 },
    object: (n) => `<< /Type /Annot /Subtype ${n('RichMedia')} /Rect [0 0 10 10] >>`,
    refer: { page: '/Annots [9 0 R]' },
    typeKey: 'Subtype',
    typeName: 'RichMedia',
  },
  {
    kind: 'threeD',
    counts: { threeD: 1 },
    object: (n) => `<< /Type /Annot /Subtype ${n('3D')} /Rect [0 0 10 10] >>`,
    refer: { page: '/Annots [9 0 R]' },
    typeKey: 'Subtype',
    typeName: '3D',
  },
  {
    kind: 'embeddedFile',
    counts: { embeddedFile: 1 },
    object: (n) => `<< /Type /Filespec /F {{SECRET-file.txt}} /UF {{SECRET-file.txt}} ${n('EF')} << /F 10 0 R >> >>`,
    extra: [{ num: 10, dict: '/Type /EmbeddedFile', stream: 'SECRET-FILE-CONTENT' }],
    refer: { catalog: '/Names << /EmbeddedFiles << /Names [{{SECRET-file.txt}} 9 0 R] >> >>' },
  },
  {
    kind: 'xfa',
    counts: { xfa: 1 },
    object: (n) => `<< /Fields [] ${n('XFA')} 10 0 R >>`,
    extra: [{ num: 10, dict: '', stream: '<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><!-- SECRET-XFA --></xdp:xdp>' }],
    refer: { catalog: '/AcroForm 9 0 R' },
  },
  {
    kind: 'openAction',
    counts: { openAction: 1, uri: 1 },
    object: (n) => `<< /Type /Catalog /Pages 2 0 R ${n('OpenAction')} << /S /URI /URI {{https://secret.example.invalid/open}} >> >>`,
    refer: {},
  },
  {
    kind: 'additionalActions',
    counts: { additionalActions: 1, uri: 1 },
    object: (n) => `<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] ${n('AA')} << /U << /S /URI /URI {{https://secret.example.invalid/aa}} >> >> >>`,
    refer: { page: '/Annots [9 0 R]' },
  },
  {
    kind: 'uriOther',
    counts: { uri: 1, uriOther: 1 },
    object: (n) => action(n, 'URI', '/URI {{file://SECRET-host/share/x.exe}}'),
    refer: { page: link('9 0 R') },
    typeKey: 'S',
    typeName: 'URI',
  },
];

/**
 * The parts of a document holding `c`. Object 9 is the case's object. The `openAction` case's object 9 is a
 * second catalog; the trailer then points at it.
 */
export function caseParts(c: KindCase, n: NameWriter = plain, where: 'plain' | 'objectStream' = 'plain'): DocParts {
  const nine = { num: 9, body: c.object(n) };
  const parts: DocParts = { ...c.refer, objects: [...(c.extra ?? [])] };
  if (where === 'objectStream') parts.objectStreams = [{ num: 20, members: [nine] }];
  else parts.objects!.push(nine);
  if (c.kind === 'openAction') parts.trailer = '/Root 9 0 R';
  return parts;
}
