// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Syntax that PDF readers tolerate in different ways, to put into the object that holds an action or leads
// to it.

export interface Oddity {
  name: string;
  /** Text inserted among the entries of a dictionary. */
  text: string;
  /** Whether pdf.js fails on the object (so a tolerant reader may see what pdf.js does not). */
  pdfjsFails?: boolean;
  /** Whether it takes the next entry as its value for every reader (so an action written right after it is not one). */
  swallowsNext?: boolean;
}

export const ODDITIES: Oddity[] = [
  { name: 'numbers as a key', text: '5 6' },
  { name: 'a string as a key', text: '(key) (value)' },
  { name: 'a bare word as a value', text: '/X foo' },
  { name: 'a stray ]', text: ']' },
  { name: 'braces', text: '/P { 1 2 add }' },
  { name: 'a double minus', text: '/N --5' },
  { name: 'a plus and a point', text: '/N +.5' },
  { name: 'a trailing point', text: '/N 1.' },
  { name: 'two points', text: '/N 4.5.6' },
  { name: 'a lone minus', text: '/N -' },
  { name: 'a minus in the middle', text: '/N 1-2' },
  { name: 'an exponent', text: '/N 1e5' },
  { name: 'a bad name escape', text: '/A#zz 1 /B# 2' },
  { name: 'junk in a hex string', text: '/H <41 4x 42>' },
  { name: 'a comment', text: '% a comment\n' },
  { name: 'a vertical tab', text: '/V\x0b1' },
  { name: 'a key without a value', text: '/Y', pdfjsFails: false, swallowsNext: true },
  { name: 'a stray )', text: ')', pdfjsFails: true },
  // Always counted as unresolved, though pdf.js reads it: no producer writes it and readers disagree.
  { name: 'a nested stream', text: '/X << /Length 3 >> stream\nabc\nendstream', pdfjsFails: false },
  { name: 'a nested stream with a misspelled end', text: '/X << /Length 0 >> stream\nendsteam\x0c >> /Q 1', pdfjsFails: false },
  { name: 'a bad number', text: '/N -x', pdfjsFails: true },
];
