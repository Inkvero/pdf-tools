// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Every loop of the header scan, the integer-form check and the reading of trailers that runs over data of the
// size of the file gives the reading a turn each stretch of its work: a walk up over separator lines every 65 536
// units, a skip over comments every 4 096 comments or 1 MiB of white space, and the search for the places of a key
// in a dictionary every 4 096 places. For each, a file in which that loop runs over a long stretch, and the fewest
// turns the reading gives (nine tenths of what the stretches add up to): a loop that gives no turn, or whose turn
// does not reach the driver, leaves the count short by every stretch it passes.
//
// The reading is run by hand, as the driver runs it, so that a turn given in a generator that was not delegated to
// with `yield*` is not counted. The count of the turns that the rest of the reading gives for a file of the same
// size is taken away (a file of the same bytes with no run for the loop to pass).

import { WINDOW } from '../src/bytes.ts';
import { run } from './support/header-scan-drive.ts';
import { FLOODS, LINE_ENDS, SPLIT, classic, embeddedLengthDict, hiddenSection, objectStreamDict, repeat, trailerDict, twoRevisions, xrefStreamDict } from './support/header-scan.ts';

/** The turns `bytes` gives. */
const turns = (bytes: Uint8Array): number => run(bytes).turns;
const floor = (units: number, stretch: number): number => Math.floor((0.9 * units) / stretch);

describe('the walk up over separator lines gives a turn every 65 536 units', () => {
  const WALK = 65_536;
  it(`gives at least ${floor(3_000_000, WALK)} turns over 3 000 000 empty lines (one unit a line), before the number of an object`, () => {
    const lines = 3_000_000;
    expect(turns(SPLIT.blankLines(lines)) - turns(SPLIT.blankLines(0))).toBeGreaterThanOrEqual(floor(lines, WALK));
  });
  it(`gives at least ${floor(3 * 1_000_000, WALK)} turns over 1 000 000 comment lines (three units a line: the backward step, the forward step, the line)`, () => {
    const lines = 1_000_000;
    expect(turns(SPLIT.commentLines(lines)) - turns(SPLIT.commentLines(0))).toBeGreaterThanOrEqual(floor(3 * lines, WALK));
  });
  it(`gives at least ${floor(3 * 1_000_000, WALK)} turns over 1 000 000 comment lines ended by CR LF`, () => {
    const lines = 1_000_000;
    expect(turns(SPLIT.commentLinesCrlf(lines)) - turns(SPLIT.commentLinesCrlf(0))).toBeGreaterThanOrEqual(floor(3 * lines, WALK));
  });
  it(`gives at least ${floor(2 * 4_000_000, WALK)} turns inside one comment line of 4 000 000 bytes (a unit a byte, in each direction)`, () => {
    const size = 4_000_000;
    expect(turns(SPLIT.oneComment(size)) - turns(SPLIT.oneComment(0))).toBeGreaterThanOrEqual(floor(2 * size, WALK));
  });
  it(`gives at least ${floor(2 * 3_000_000, WALK)} turns when the walk up from \`obj\` and the walk up from the generation each pass 3 000 000 lines`, () => {
    const lines = 3_000_000;
    expect(turns(SPLIT.twoWalks(lines)) - turns(SPLIT.twoWalks(0))).toBeGreaterThanOrEqual(floor(2 * lines, WALK));
  });
});

describe('the walk up over a line made of number characters gives a turn every 65 536 units', () => {
  const WALK = 65_536;
  const size = 3_000_000;
  it(`gives at least ${floor(3 * size, WALK)} turns over a line of ${size} digits above the generation (three units a byte)`, () => {
    expect(turns(SPLIT.numberRun(size)) - turns(SPLIT.numberRun(0))).toBeGreaterThanOrEqual(floor(3 * size, WALK));
  });
  it(`gives at least ${floor(4 * size, WALK)} turns over a line of a digit and ${size} spaces above the generation (four units a byte)`, () => {
    expect(turns(SPLIT.numberThenSpaces(size)) - turns(SPLIT.numberThenSpaces(0))).toBeGreaterThanOrEqual(floor(4 * size, WALK));
  });
});

describe('the skip over white space and comments gives a turn every 4 096 comments and every 1 MiB', () => {
  const M = 1_200_000;
  const walkUnits = 3 * M;
  it(`gives at least ${floor(3 * M, 4096) + floor(walkUnits, 65_536)} turns over ${M} comment lines between the generation and \`obj\` (three skips: the readings, the walk, the check of the offsets; and the walk up over the lines)`, () => {
    const got = turns(SPLIT.commentsBeforeObj(M)) - turns(SPLIT.commentsBeforeObj(0));
    expect(got).toBeGreaterThanOrEqual(floor(3 * M, 4096) + floor(walkUnits, 65_536));
  });
  it(`gives at least ${floor(M, 4096)} turns over ${M} comment lines between two objects (the skip in the walk)`, () => {
    const got = turns(SPLIT.commentsBetween(M)) - turns(SPLIT.commentsBetween(0));
    expect(got).toBeGreaterThanOrEqual(floor(M, 4096));
  });
  it(`gives at least ${floor(3 * M, 4096)} turns over ${M} comment lines inside the header of an object (the same three skips)`, () => {
    const got = turns(SPLIT.commentsInHeader(M)) - turns(SPLIT.commentsInHeader(0));
    expect(got).toBeGreaterThanOrEqual(floor(3 * M, 4096));
  });
  it('gives a turn for every mebibyte of white space between the generation and `obj`, in each of the four skips that pass it', () => {
    const size = 16 << 20;
    const got = turns(SPLIT.spaceBeforeObj(size)) - turns(LINE_ENDS.lettersInStream(size));
    expect(got).toBeGreaterThanOrEqual(Math.floor(0.9 * 4 * ((size >> 20) - 1)));
  });
});

describe('a header with white space longer than one bounded skip is read in steps', () => {
  it('gives three turns more for white space between the number and the generation that is 2 bytes past one skip than for white space of exactly one skip', () => {
    // Each place that reads such a header on to its end (the walk back from `obj`, the scan of the objects and the
    // check of the offsets) gives one turn at the end of the first skip; the white space of both files is walked
    // back in the same number of stretches.
    expect(turns(SPLIT.spaceBeforeGeneration(WINDOW + 2)) - turns(SPLIT.spaceBeforeGeneration(WINDOW))).toBeGreaterThanOrEqual(3);
  });
});

describe('the search for the places of a key gives a turn every 4 096 places', () => {
  const P = 400_000;
  // Three counts: every occurrence the search finds (including a longer name that begins with the key), every place
  // in the pass over the digits, and every place and every element in the pass over the arrays.
  const SITES: [string, (flood: string) => Uint8Array, string][] = [
    ['the trailer read by the walk', trailerDict, 'Size'],
    ['the object stream dictionary', objectStreamDict, 'N'],
    ['the embedded file stream dictionary (the check of /Length)', embeddedLengthDict, 'Length'],
    ['the cross-reference stream dictionary', xrefStreamDict, 'Size'],
    ['the trailer of a table in other data, read from the offset', (flood) => hiddenSection(flood, true), 'Size'],
    ['the trailer found by the scan for the keyword', (flood) => hiddenSection(flood, false), 'Size'],
  ];
  for (const [name, make, key] of SITES) {
    it(`gives at least ${floor(P, 4096)} turns for ${P} occurrences of /${key} that begin a longer name, in ${name}`, () => {
      expect(turns(make(FLOODS.prefix(key, P))) - turns(make(FLOODS.prefix(key, 0)))).toBeGreaterThanOrEqual(floor(P, 4096));
    });
    it(`gives at least ${floor(2 * P, 4096)} turns for ${P} places of /${key} with a whole number (the occurrence, then the place), in ${name}`, () => {
      expect(turns(make(FLOODS.digits(key, P))) - turns(make(FLOODS.digits(key, 0)))).toBeGreaterThanOrEqual(floor(2 * P, 4096));
    });
  }
  it(`gives at least ${floor(3 * P, 4096)} turns for ${P} places of /W with an array of one number (the occurrence, the place, the element), in the cross-reference stream dictionary`, () => {
    expect(turns(xrefStreamDict(FLOODS.array('W', P))) - turns(xrefStreamDict(FLOODS.array('W', 0)))).toBeGreaterThanOrEqual(floor(3 * P, 4096));
  });
  it(`gives at least ${floor(P, 4096)} turns for one array of ${P} numbers (the element), in the cross-reference stream dictionary`, () => {
    expect(turns(xrefStreamDict(FLOODS.longArray('W', P))) - turns(xrefStreamDict(FLOODS.longArray('W', 0)))).toBeGreaterThanOrEqual(floor(P, 4096));
  });
  it('gives a turn at each trailer when two revisions each hold a flood (the walk reads both)', () => {
    const both = turns(twoRevisions(FLOODS.digits('Size', P), 'first')) - turns(twoRevisions(FLOODS.digits('Size', 0), 'first'));
    expect(both).toBeGreaterThanOrEqual(floor(2 * P, 4096));
    const second = turns(twoRevisions(FLOODS.digits('Size', P), 'second')) - turns(twoRevisions(FLOODS.digits('Size', 0), 'second'));
    expect(second).toBeGreaterThanOrEqual(floor(2 * P, 4096));
  });
});

describe('the walk back from `obj` over white space and number characters gives a turn every 65 536 bytes', () => {
  const WALK = 65_536;
  const size = 1_000_000;
  // Whole stretches in a run of `size` bytes: each is a turn the walk gives. The count of the turns the rest of the
  // reading gives for a file of the same size with nothing to walk over is the yardstick (a stream of letters).
  const stretches = Math.floor(size / WALK);
  const others = turns(LINE_ENDS.lettersInStream(size));
  const tail = '\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  const rest = [
    { num: 2, data: '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' },
    { num: 3, data: '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n' },
  ];
  const first = (...parts: (string | Buffer)[]): Uint8Array => classic([{ num: 1, data: Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p))) }, ...rest]);

  it(`gives at least ${stretches} turns more than a file of the same size with nothing to pass, for 1 000 000 empty lines between the number and \`0 obj\` (the walk back over white space)`, () => {
    // Without the turn in the white space walk the file gives the yardstick plus nine turns; with it, fifteen more.
    expect(turns(SPLIT.blankLines(size))).toBeGreaterThanOrEqual(others + stretches);
  });
  it(`gives at least ${stretches} turns more than a file of the same size with nothing to pass, for 1 000 000 spaces between the generation and \`obj\` (the walk back within the line)`, () => {
    expect(turns(SPLIT.spaceBeforeObj(size))).toBeGreaterThanOrEqual(others + stretches);
  });
  it(`gives at least ${Math.floor(stretches / 2)} turns more than a file of the same size with nothing to pass, for a number of 1 000 000 digits before \`obj\` (the walk back over a number run)`, () => {
    // Nothing else in this file walks a line, so the file gives fewer turns than the yardstick without the walk's
    // turns (the yardstick less six); the half of the stretches is above that and below what the stretches add.
    expect(turns(first('1 ', repeat('0', size), ` obj${tail}`))).toBeGreaterThanOrEqual(others + Math.floor(stretches / 2));
  });
  it(`gives at least ${stretches} turns more than a file of the same size with nothing to pass, for 1 000 000 spaces between the number and the generation of \`0 obj\` (the walk back within the line from the generation)`, () => {
    expect(turns(first('1', repeat(' ', size), `0 obj${tail}`))).toBeGreaterThanOrEqual(others + stretches);
  });
});
