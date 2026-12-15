// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Files of the shapes of the header scan, the integer-form check and the PDF/A claim reader, at sizes around the
// borders where those loops give way (4,096 places, 65,536 units of a walk, 4,096 comments, 1 MiB of white space),
// small enough to read in a few milliseconds each.

import { COLONS, FLOODS, LINE_ENDS, SPLIT, embeddedLengthDict, hiddenSection, objectStreamDict, trailerDict, twoRevisions, xrefStreamDict } from './header-scan.ts';

export interface Case {
  id: string;
  bytes: () => Uint8Array;
}

const around = (border: number): number[] => [border - 1, border, border + 1];
const cases: Case[] = [];
const add = (id: string, bytes: () => Uint8Array): void => {
  if (!cases.some((c) => c.id === id)) cases.push({ id, bytes });
};

for (const n of around(4096)) {
  for (const [name, flood] of [['prefix', FLOODS.prefix], ['digits', FLOODS.digits], ['array', FLOODS.array], ['bare', FLOODS.bare]] as const) {
    add(`object stream /N ${name} ${n}`, () => objectStreamDict(flood('N', n)));
    add(`trailer /Size ${name} ${n}`, () => trailerDict(flood('Size', n)));
  }
  add(`cross-reference stream /W array ${n}`, () => xrefStreamDict(FLOODS.array('W', n)));
  add(`cross-reference stream /Size digits ${n}`, () => xrefStreamDict(FLOODS.digits('Size', n)));
  add(`embedded file /Length digits ${n}`, () => embeddedLengthDict(FLOODS.digits('Length', n)));
  add(`embedded file /Length prefix ${n}`, () => embeddedLengthDict(FLOODS.prefix('Length', n)));
  add(`trailer in other data (table) ${n}`, () => hiddenSection(FLOODS.digits('Size', n), true));
  add(`trailer in other data (keyword) ${n}`, () => hiddenSection(FLOODS.digits('Size', n), false));
  add(`two revisions, first trailer ${n}`, () => twoRevisions(FLOODS.digits('Size', n), 'first'));
  add(`two revisions, second trailer ${n}`, () => twoRevisions(FLOODS.digits('Size', n), 'second'));
}
// One place written otherwise, first, at the border and past it.
for (const bad of ['6.0', '+6', '1 0 R', '6x']) {
  for (const at of [0, 4095, 4096]) {
    add(`object stream /N ${bad} at ${at}`, () => objectStreamDict(FLOODS.badAt('N', 4100, at, bad)));
    add(`trailer /Size ${bad} at ${at}`, () => trailerDict(FLOODS.badAt('Size', 4100, at, bad)));
    add(`cross-reference stream /Size ${bad} at ${at}`, () => xrefStreamDict(FLOODS.badAt('Size', 4100, at, bad)));
    add(`embedded file /Length ${bad} at ${at}`, () => embeddedLengthDict(FLOODS.badAt('Length', 4100, at, bad)));
  }
}

for (const n of [0, 1, 2, 3, ...around(65536 / 3 | 0), ...around(65536), 70_000]) {
  add(`blank lines ${n}`, () => SPLIT.blankLines(n));
  add(`two walks ${n}`, () => SPLIT.twoWalks(n));
  add(`one comment ${n}`, () => SPLIT.oneComment(n));
}
for (const n of [0, 1, ...around(65536 / 3 | 0), ...around(21_846)]) {
  add(`comment lines ${n}`, () => SPLIT.commentLines(n));
  add(`comment lines, CR LF ${n}`, () => SPLIT.commentLinesCrlf(n));
}
for (const n of [0, 1, ...around(4096), 8193]) {
  add(`comments before obj ${n}`, () => SPLIT.commentsBeforeObj(n));
  add(`comments between objects ${n}`, () => SPLIT.commentsBetween(n));
  add(`comments in a header ${n}`, () => SPLIT.commentsInHeader(n));
}
for (const n of [0, 1, ...around(1 << 20), (1 << 20) + 5000]) add(`white space before obj ${n}`, () => SPLIT.spaceBeforeObj(n));

for (const n of [0, 1, 2, 100, 5000]) {
  add(`LF in a stream ${n}`, () => LINE_ENDS.lfInStream(n));
  add(`CR in a stream ${n}`, () => LINE_ENDS.crInStream(n));
  add(`CR LF in a stream ${n}`, () => LINE_ENDS.crlfInStream(n));
  add(`% in a stream ${n}`, () => LINE_ENDS.percentInStream(n));
  add(`CR lines before the first object ${n}`, () => LINE_ENDS.blankCrBefore(n));
  add(`comment lines before the first object ${n}`, () => LINE_ENDS.commentLinesBefore(n));
}

export const CASES: readonly Case[] = cases;

/** The XMP packets of the colon search, as text. */
export const PACKETS: { id: string; text: () => string }[] = [];
for (const n of [0, 1, 1023, 1024, 1025, 2047, 2048, 5000]) {
  PACKETS.push({ id: `colons in a comment ${n}`, text: () => COLONS.inComment(n) });
  PACKETS.push({ id: `colons after a binding ${n}`, text: () => COLONS.afterBinding(n) });
  PACKETS.push({ id: `no colon ${n}`, text: () => COLONS.none(n) });
  PACKETS.push({ id: `a colon every 16, ${n}`, text: () => COLONS.every(n, 16) });
  PACKETS.push({ id: `a colon every 17, ${n}`, text: () => COLONS.every(n, 17) });
}
