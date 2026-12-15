// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Packets for the claim reader's turns: for each loop of the reader that gives the event loop a turn, a packet
// in which that loop passes over a long stretch of text, and the fewest turns the reading gives for it.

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

// Each floor is derived from the size of the packet (N = 200 000 characters) and the stretch the reading gives a turn
// after (1 024 characters), not copied from a run. A loop that passes L characters gives about floor(L / 1 024) turns
// (floor(199 999 / 1 024) = 195), and one more where the search for the end of the stretch reaches the end of the text.
// The floor is nine tenths of the turns the reading gives, rounded down (a loop whose turn is left out gives a stretch
// of the text fewer for each pass, which is far below nine tenths); where nine tenths would not separate a left-out
// turn from the reading as it stands (the first case), the floor is the count itself.
export const SHAPES: Shape[] = [
  // The reading gives 2 turns (the two loops that pass the 200 000 characters after the binding give one at the end
  // each; the stretch itself is skipped in one step), 0.9 * 2 rounds down to 1, which a deleted turn would still meet:
  // the floor is 2.
  { name: 'text without a colon after a binding', text: `${BIND('id')} ${'z'.repeat(N)}`, turns: 2 },
  // 196 = 195 (the name of 199 999 characters, one turn per 1 024) + 1 (the search to the end of the text);
  // floor(0.9 * 196) = 176. This case, not the chain below, catches a deleted turn in the loop over the name.
  { name: 'a binding whose name is long', text: `xmlns:${'a'.repeat(N)}`, turns: 176 },
  // 196 = 195 + 1 as above; floor(0.9 * 196) = 176.
  { name: 'a binding with white space before the equals sign', text: `xmlns:a${SPACES}`, turns: 176 },
  // 196 = 195 + 1 as above; floor(0.9 * 196) = 176.
  { name: 'a binding with white space after the equals sign', text: `xmlns:a=${SPACES}`, turns: 176 },
  // 394 = 2 * 197: the name of 200 000 characters is passed twice (in the binding, then in the property), each pass
  // 195 turns + 2 for the ends; floor(0.9 * 394) = 354.
  { name: 'a long prefix, and a property of it', text: `xmlns:${LONG}="${PDFAID}" ${LONG}:part="1"`, turns: 354 },
  // 4 821 = 2 232 (the passes over the 1 200 bindings) + 2 589 (the passes over the 1 000 properties); the name loop
  // is no longer the one this case relies on: a deleted turn in it takes about 20 turns here, below the margin of a
  // tenth, so the case of the long name above carries that turn. floor(0.9 * 4 821) = 4 338.
  { name: 'many prefixes, one inside the next, and many properties of the longest', text: `${chain(1_200)} ${`${'a'.repeat(1_200)}:part="1" `.repeat(1_000)}`, turns: 4338 },
  // 197 = 1 + 196: one turn at the property, then 195 + 1 for the white space of 200 000 characters;
  // floor(0.9 * 197) = 177.
  { name: 'a property with white space before the equals sign', text: `${BIND('id')} id:part${SPACES}="1"`, turns: 177 },
  // 197 = 1 + 196 as above; floor(0.9 * 197) = 177.
  { name: 'a property with white space after the equals sign', text: `${BIND('id')} id:part=${SPACES}"1"`, turns: 177 },
  // 197 = 1 + 196 as above, for the value of 200 000 characters; floor(0.9 * 197) = 177.
  { name: 'a property whose value is long', text: `${BIND('id')} id:part="${'1'.repeat(N)}"`, turns: 177 },
  // 197 = 1 + 196 as above, for the text of the element; floor(0.9 * 197) = 177.
  { name: 'an element whose value is long', text: `${BIND('id')}<id:part>${'1'.repeat(N)}</id:part>`, turns: 177 },
  // 390 = 2 * 195: the run of 200 000 colons is passed by the loop for the bindings, then by the loop for the
  // properties, 195 turns each; floor(0.9 * 390) = 351. With either loop's turn left out the reading gives 195.
  { name: 'a run of colons after a binding', text: `${BIND('id')} ${':'.repeat(N)}`, turns: 351 },
];
