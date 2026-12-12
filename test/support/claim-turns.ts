// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Packets for the claim reader's turns: for each place where the reader gives the event loop a turn inside a
// loop, a packet in which that loop runs over a long stretch of text, and how many turns the reading gives there.

import { PDFAID } from './claim-packets.ts';

const N = 200_000;
const BIND = (p: string): string => `xmlns:${p}="${PDFAID}"`;
const SPACES = ' '.repeat(N);

export interface Shape {
  name: string;
  text: string;
  /** The fewest turns the reading gives: nine tenths of what it gives with every turn in place (a place left out gives fewer, by a stretch of the text each time the loop passes it). */
  turns: number;
}

/** A chain of prefixes `a`, `aa`, ... one inside the next, so that the walk back from a colon passes a node at every character. */
const chain = (length: number): string => Array.from({ length }, (_, i) => BIND('a'.repeat(i + 1))).join(' ');
const LONG = 'q'.repeat(N);

export const SHAPES: Shape[] = [
  { name: 'text without a colon after a binding', text: `${BIND('id')} ${'z'.repeat(N)}` , turns: 350 },
  { name: 'a binding whose name is long', text: `xmlns:${'a'.repeat(N)}` , turns: 350 },
  { name: 'a binding with white space before the equals sign', text: `xmlns:a${SPACES}` , turns: 350 },
  { name: 'a binding with white space after the equals sign', text: `xmlns:a=${SPACES}` , turns: 350 },
  { name: 'a long prefix, and a property of it', text: `xmlns:${LONG}="${PDFAID}" ${LONG}:part="1"` , turns: 1050 },
  { name: 'many prefixes, one inside the next, and many properties of the longest', text: `${chain(1_200)} ${`${'a'.repeat(1_200)}:part="1" `.repeat(1_000)}` , turns: 5500 },
  { name: 'a property with white space before the equals sign', text: `${BIND('id')} id:part${SPACES}="1"` , turns: 520 },
  { name: 'a property with white space after the equals sign', text: `${BIND('id')} id:part=${SPACES}"1"` , turns: 520 },
  { name: 'a property whose value is long', text: `${BIND('id')} id:part="${'1'.repeat(N)}"` , turns: 520 },
  { name: 'an element whose value is long', text: `${BIND('id')}<id:part>${'1'.repeat(N)}</id:part>` , turns: 520 },
];
