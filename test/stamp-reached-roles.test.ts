// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// One object can be read in several roles on the way from a page's resources to the streams it draws: as a resource
// dictionary, as the /XObject, /Pattern, /Font or /ExtGState dictionary of resources, as a Type 3 font (named in
// /Font or in a graphics state's /Font), as a font's /CharProcs, as a graphics state, and, for a stream, as a form, a
// tiling pattern, a soft-mask group or a glyph procedure. Whatever it holds in each role is looked at: having read it
// in one role never hides what it reaches in another. For every ordered pair of roles one object can play, the object
// is met first in the first role and then in the second, and only the second reaches a stream that restores more
// graphics states than it saves: the page is DAMAGED. The same file with that stream balanced is stamped.

import { stamp } from '../src/index.ts';
import { REACHED_READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { BALANCED, file, FORM, NAMED, PAIRS, pair, SMASK, T3 } from './support/reached-roles.ts';
import { expectCode } from './support/tools.ts';

const TEXT = { text: 'Received 2026-12-25' };

const refused = async (name: string, input: Uint8Array): Promise<void> => {
  const e = await expectCode(stamp(input, TEXT), 'DAMAGED');
  expect(e.details, name).toEqual({ reason: REACHED_READ_DIFFERENTLY, page: 1 });
};

const stamped = async (name: string, input: Uint8Array): Promise<void> => {
  const { report } = await stamp(input, TEXT);
  expect(report.pages, name).toBe(1);
};

describe('an object read in two roles on the way to the streams a page draws', () => {
  it('covers every ordered pair of roles one object can play', () => {
    // 13 ways to read an object, less the pairs a form and a Type 3 font would make (a /Subtype of each).
    expect(PAIRS.length).toBe(13 * 12 - 4);
  });

  it.each(PAIRS.map(([a, b]) => [`${a.name}, then ${b.name}`, a, b] as const))('%s: refused when the second role reaches a surplus Q, stamped when balanced', async (name, a, b) => {
    await refused(name, pair(a, b, true));
    await stamped(`${name}, balanced`, pair(a, b, false));
  });
});

describe('the inputs that showed a stream hidden by a mark in another role', () => {
  it.each(NAMED)('%s is refused; balanced, it is stamped', async (name, make) => {
    await refused(name, make(true));
    await stamped(`${name}, balanced`, make(false));
  });
});

describe('the count of reached streams against maxReachedStreams', () => {
  it('counts a stream reached in several roles once', async () => {
    // One stream as a form, a tiling pattern, a soft-mask group and a glyph procedure: one stream of the two allowed.
    const s = { num: 8, dict: `${FORM} /PatternType 1 /PaintType 1 /TilingType 1 /XStep 20 /YStep 20 /Group << /S /Transparency >>`, stream: BALANCED };
    const input = file(`<< /XObject << /F 8 0 R >> /Pattern << /P 8 0 R >> /ExtGState << /G ${SMASK(8)} >> /Font << /T 5 0 R >> >>`, 'q /F Do Q\n', [
      s,
      { num: 5, body: `<< ${T3} /CharProcs << /a 8 0 R /b 9 0 R >> >>` },
      { num: 9, dict: '', stream: BALANCED },
    ]);
    expect((await stamp(input, { ...TEXT, limits: { maxReachedStreams: 2 } })).report.pages).toBe(1);
    const e = await expectCode(stamp(input, { ...TEXT, limits: { maxReachedStreams: 1 } }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit: 'maxReachedStreams', value: 1 });
  });
});
