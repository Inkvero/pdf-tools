// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The two loops of the PDF/A claim reader that look for the next colon (the one that finds the bindings, and the one
// that finds the properties) find the same colons as a search one character at a time, whatever stands between them
// (no colon for a long way, a colon at every offset around the short look-ahead, a run of colons, colons in names),
// and each gives a turn, and checks the time limit and the abort first, for every stretch of 1 024 characters of
// work that includes the colons themselves: a run of colons gives as many turns as any other text.

import { pdfaClaim } from '../src/pdfa.ts';
import { claimReference, claimRegex } from './support/claim-reference.ts';
import { PDFAID, random } from './support/claim-packets.ts';
import { COLONS } from './support/header-scan.ts';

/** Reads the claim to its end: the result, how many turns it gave, and how many times it checked. */
function read(text: string): { claim: unknown; turns: number; checks: number } {
  let checks = 0;
  let turns = 0;
  const steps = pdfaClaim(text, () => {
    checks += 1;
  });
  let step = steps.next();
  while (!step.done) {
    turns += 1;
    step = steps.next();
  }
  return { claim: step.value, turns, checks };
}

const STRETCH = 1024;
const floor = (units: number): number => Math.floor((0.9 * units) / STRETCH);

describe('every colon is found, wherever it stands from the start of the search', () => {
  const bind = (p: string): string => `xmlns:${p}="${PDFAID}"`;
  const claimOf = (text: string): unknown => read(text).claim;

  it('finds a property whose colon stands k characters after the last colon, for k from 0 to 70 and after 0 to 70 characters of other text', () => {
    for (let k = 0; k <= 70; k += 1) {
      for (let j = 0; j <= 70; j += 7) {
        const text = `<d ${bind('id')}${'.'.repeat(j)} ${'a'.repeat(k)} id:part="2"${'b'.repeat(j)} id:conformance="A">`;
        expect(claimOf(text)).toEqual({ part: 2, conformance: 'A' });
      }
    }
  });
  it('finds a binding whose colon stands at every offset around the look-ahead of 16 characters', () => {
    for (let k = 0; k <= 40; k += 1) {
      const text = `<d ${'-'.repeat(k)} ${bind('id')} id:part="3">`;
      expect(claimOf(text)).toEqual({ part: 3, conformance: null });
      const spaced = `<d ${'x'.repeat(k)}:${'y'.repeat(k)} ${bind('id')} id:part="1" ${':'.repeat(k)}>`;
      expect(claimOf(spaced)).toEqual({ part: 1, conformance: null });
    }
  });
  it('finds the same claim as the two slow readings in 20 000 packets of colons, names and borders, up to 3 000 characters long', () => {
    const r = random(4001);
    const pieces = [':', ':', ':', 'a', 'b', ' ', '=', '"', "'", '<', '>', 'xmlns', 'xmlns:id', `xmlns:id="${PDFAID}"`, `xmlns:a.b="${PDFAID}"`, 'id:part', 'id:part="2"', 'id:conformance="B"', '<id:part>4</id:part>', 'a.b:part="1"', '::', 'part', 'pdfaid:'];
    for (let n = 0; n < 20_000; n += 1) {
      const count = Math.floor(r() * (r() < 0.05 ? 1_500 : 60));
      let text = '';
      for (let i = 0; i < count; i += 1) {
        const roll = r();
        text += roll < 0.15 ? 'z'.repeat(Math.floor(r() * 40)) : roll < 0.25 ? ':'.repeat(Math.floor(r() * 30)) : pieces[Math.floor(r() * pieces.length)];
      }
      const got = claimOf(text);
      expect(got).toEqual(claimRegex(text));
      expect(got).toEqual(claimReference(text));
    }
  });
  it('finds the claim after a run of colons, and a colon at the end of the text', () => {
    for (const run of [0, 1, 15, 16, 17, 1_023, 1_024, 1_025, 5_000]) {
      expect(claimOf(`${bind('id')}${':'.repeat(run)} id:part="2"`)).toEqual({ part: 2, conformance: null });
      expect(claimOf(`${bind('id')} id:part="2"${':'.repeat(run)}`)).toEqual({ part: 2, conformance: null });
      expect(claimOf(`${':'.repeat(run)}${bind('id')} id:part="2"`)).toEqual({ part: 2, conformance: null });
    }
    expect(claimOf(':')).toBeNull();
    expect(claimOf('')).toBeNull();
  });
});

describe('a colon two characters after a colon in a field name is still found', () => {
  const packet = (body: string): string => `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  const claimOf = (text: string): unknown => read(text).claim;

  it('reads a property written p:p:part, in a packet and bare', () => {
    const bare = `<x xmlns:p="${PDFAID}" p:p:part="2" p:conformance="B"/>`;
    expect(claimOf(bare)).toEqual({ part: 2, conformance: 'B' });
    expect(claimOf(packet(`<rdf:Description xmlns:p="${PDFAID}" p:p:part="2" p:conformance="B"/>`))).toEqual({ part: 2, conformance: 'B' });
  });
  it('reads neighbours: the conformance after the same shape, and a colon one and three characters after', () => {
    expect(claimOf(`<x xmlns:p="${PDFAID}" p:part="2" p:p:conformance="A"/>`)).toEqual({ part: 2, conformance: 'A' });
    expect(claimOf(`<x xmlns:p="${PDFAID}" p:pp:part="1" p:conformance="B"/>`)).toEqual({ part: 1, conformance: 'B' });
    expect(claimOf(`<x xmlns:p="${PDFAID}" p:ppp:part="4" p:conformance="U"/>`)).toEqual({ part: 4, conformance: 'U' });
  });
});

describe('the colon search gives a turn for every stretch of work, the colons counted, and checks before each', () => {
  const N = 300_000;
  it(`gives at least ${floor(N)} turns over a run of ${N} colons before any binding, and checks before each`, () => {
    const got = read(COLONS.inComment(N));
    expect(got.turns - read(COLONS.inComment(0)).turns).toBeGreaterThanOrEqual(floor(N));
    expect(got.checks).toBe(got.turns);
  });
  it(`gives at least ${floor(2 * N)} turns over a run of ${N} colons after a binding (the loop for the bindings, then the loop for the properties), and checks before each`, () => {
    const got = read(COLONS.afterBinding(N));
    expect(got.turns - read(COLONS.afterBinding(0)).turns).toBeGreaterThanOrEqual(floor(2 * N));
    expect(got.checks).toBe(got.turns);
  });
  for (const gap of [2, 3, 8, 15, 16, 17, 32]) {
    it(`gives at least ${floor(N)} turns over ${N} characters with a colon every ${gap}, before any binding`, () => {
      expect(read(COLONS.every(N, gap)).turns - read(COLONS.every(0, gap)).turns).toBeGreaterThanOrEqual(floor(N));
    });
  }
  it('gives a turn for a long text with no colon at all', () => {
    expect(read(COLONS.none(5_000_000)).turns).toBeGreaterThanOrEqual(1);
  });
});
