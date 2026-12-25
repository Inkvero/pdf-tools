// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Every content stream a page can draw through its resources (form XObjects, tiling patterns, Type 3 glyph procedures
// and soft-mask groups, at any depth of nested resources) is read on its own and held to the rules of the page's own
// contents. It must also never restore more graphics states than it has saved: pdf.js lets such a stream pop the save
// it makes around the stream and then the page's own, so the stamp after it could be drawn under the stream's matrix
// or not at all, and no wrapping of the page's contents can prevent that (a form drawn three times pops three levels).
// It may leave saved states open (every reader restores its own save at the stream's end), but not a text object or
// a marked-content sequence, which nothing after it could end. Such a page is DAMAGED, with the page's number. A page
// that reaches more such streams than limits.maxReachedStreams, or resources nested deeper than
// limits.maxResourceDepth, is LIMIT_EXCEEDED.

import { stamp } from '../src/index.ts';
import { REACHED_READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { buildPdf, flate, type PdfObject } from './support/build.ts';
import { availableReaders, extractText } from './support/readers.ts';
import { expectCode } from './support/tools.ts';

type Kind = 'form' | 'pattern' | 'glyph' | 'soft mask';
const KINDS: Kind[] = ['form', 'pattern', 'glyph', 'soft mask'];

interface Reach {
  /** Entries of the resources that reach the stream. */
  resources: string;
  /** What the page's contents draw to use it once. */
  draw: string;
  objects: PdfObject[];
}

/**
 * A stream of `kind` holding `content`, as object `num` (and `num + 1` for a dictionary it needs), with what a page
 * (or a form) puts in its resources and draws to use it.
 */
function reach(kind: Kind, content: string | Uint8Array, num: number): Reach {
  const stream = (dict: string): PdfObject => (typeof content === 'string' ? { num, dict, stream: content } : { num, dict: `${dict} /Filter /FlateDecode`, stream: content });
  switch (kind) {
    case 'form':
      return { resources: `/XObject << /X${num} ${num} 0 R >>`, draw: `q /X${num} Do Q`, objects: [stream('/Type /XObject /Subtype /Form /BBox [0 0 595 842]')] };
    case 'pattern':
      return {
        resources: `/Pattern << /P${num} ${num} 0 R >>`,
        draw: `q /Pattern cs /P${num} scn 100 100 200 200 re f Q`,
        objects: [stream('/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 20 20] /XStep 20 /YStep 20 /Resources << >>')],
      };
    case 'glyph':
      return {
        resources: `/Font << /T${num} ${num + 1} 0 R >>`,
        draw: `q BT /T${num} 50 Tf 300 300 Td (a) Tj ET Q`,
        objects: [
          stream(''),
          { num: num + 1, body: `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a ${num} 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>` },
        ],
      };
    case 'soft mask':
      return {
        resources: `/ExtGState << /G${num} << /SMask << /S /Luminosity /G ${num} 0 R >> >> >>`,
        draw: `q /G${num} gs 0 0 1 rg 100 100 200 200 re f Q`,
        objects: [stream('/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Group << /S /Transparency /CS /DeviceGray >>')],
      };
  }
}

/** The glyph procedure's first operator, which a glyph needs and the other kinds do not have. */
const lead = (kind: Kind): string => (kind === 'glyph' ? '1000 0 0 0 1000 1000 d1 ' : '');

/**
 * One 595 by 842 page that reaches a stream of `kind` holding `content` through `nesting` levels (1: the page's own
 * resources; 2 and 3: inside one and two forms), drawn `times` times.
 */
function pageReaching(kind: Kind, content: string, nesting = 1, times = 1): Uint8Array {
  let inner = reach(kind, `${lead(kind)}${content}\n`, 40);
  const objects: PdfObject[] = [...inner.objects];
  for (let level = 2; level <= nesting; level += 1) {
    const num = 40 + 2 * level;
    objects.push({ num, dict: `/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << ${inner.resources} >>`, stream: `${inner.draw}\n` });
    inner = { resources: `/XObject << /X${num} ${num} 0 R >>`, draw: `q /X${num} Do Q`, objects: [] };
  }
  return onePage(`${Array.from({ length: times }, () => inner.draw).join('\n')}\n0 0 1 rg 300 300 50 50 re f\n`, inner.resources, objects);
}

function onePage(contents: string, resources: string, objects: PdfObject[]): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << ${resources} >> /Contents 10 0 R >>` },
      { num: 10, dict: '', stream: contents },
      ...objects,
    ],
  });
}

const refused = async (name: string, input: Uint8Array, reason = REACHED_READ_DIFFERENTLY, page = 1): Promise<void> => {
  const e = await expectCode(stamp(input, { text: 'Received 2026-12-25' }), 'DAMAGED');
  expect(e.details, name).toEqual({ reason, page });
};

/** Stamped, and the stamp's text found by every reader. */
const stamped = async (name: string, input: Uint8Array, readers = true): Promise<void> => {
  const { bytes, report } = await stamp(input, { text: 'MMMMMMMMMM', size: 12 });
  expect(report.pages, name).toBeGreaterThan(0);
  if (readers) for (const tool of availableReaders()) expect((await extractText(tool, bytes, true)).join(' '), `${name}: ${tool}`).toContain('MMMMMMMMMM');
};

describe('a stream the page reaches through its resources', () => {
  describe.each(KINDS)('of kind %s', (kind) => {
    it('that restores more graphics states than it saves is refused, at every depth, drawn once or more', async () => {
      for (const nesting of [1, 2, 3]) {
        for (const times of [1, 3]) {
          await refused(`Q Q cm, nesting ${nesting}, ${times}x`, pageReaching(kind, 'Q Q 1 0 0 1 5000 5000 cm', nesting, times));
          await refused(`q Q Q, nesting ${nesting}, ${times}x`, pageReaching(kind, 'q 0 0 1 rg Q Q 2 0 0 2 0 0 cm', nesting, times));
        }
      }
      // A Q before its q, balanced in the end.
      await refused('Q then q', pageReaching(kind, 'Q 1 0 0 1 5000 5000 cm q'));
    });

    it('that is balanced, or leaves saved states open, is stamped', async () => {
      await stamped('balanced', pageReaching(kind, 'q 2 0 0 2 0 0 cm 0 0 1 rg 0 0 5 5 re f Q', 2));
      await stamped('q left open', pageReaching(kind, 'q 1 0 0 1 5000 5000 cm', 1, 3));
      await stamped('1,024 q left open', pageReaching(kind, 'q '.repeat(1024)), false);
    });

    it('that leaves more than 1,024 saved states, a text object or marked content open is refused', async () => {
      await refused('1,025 q', pageReaching(kind, 'q '.repeat(1025)));
      await refused('BT', pageReaching(kind, 'BT /F1 12 Tf'));
      await refused('BDC', pageReaching(kind, '/OC /oc1 BDC 0 0 1 rg'));
      await refused('BMC', pageReaching(kind, '/Tx BMC'));
    });

    it('that holds an inline image, or what readers read differently, is refused', async () => {
      await refused('inline image', pageReaching(kind, 'q 4 0 0 4 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G ID \x80 EI Q'));
      await refused('BI in an array', pageReaching(kind, '[1 BI] 0 d'));
      await refused('a word pdf.js splits', pageReaching(kind, 'qq Q Q'));
      await refused('a ) outside a string', pageReaching(kind, 'q ) Q'));
      await refused('ends inside a string', pageReaching(kind, 'q Q (open'));
      await refused('ends inside an array', pageReaching(kind, 'q Q [1 2'));
      await refused('ends inside a dictionary', pageReaching(kind, 'q Q << /A 1'));
      // BI inside a string, a hex string and a comment is data to every reader.
      await stamped('BI in a string', pageReaching(kind, '/Span << /ActualText (BI) >> BDC EMC /Span << /ActualText <4249> >> BDC EMC % BI'), false);
    });
  });

  it('is decoded as the reading decodes it, and one whose /Length is not its data is refused', async () => {
    const form = reach('form', flate('q 0 0 1 rg 0 0 5 5 re f Q\n'), 40);
    await stamped('flate', onePage(`${form.draw}\n`, form.resources, form.objects));
    const wrong: PdfObject = { num: 40, dict: '/Type /XObject /Subtype /Form /BBox [0 0 595 842]', stream: 'q Q\n', length: 99 };
    await refused('/Length', onePage('q /X40 Do Q\n', '/XObject << /X40 40 0 R >>', [wrong]));
  });

  it('as a glyph procedure accepts d0 and d1', async () => {
    const t3 = reach('glyph', '1000 0 d0 0 0 1 rg 0 0 1000 1000 re f\n', 40);
    await stamped('d0', onePage(`${t3.draw}\n`, t3.resources, t3.objects));
  });

  it('is found through a form, a pattern, a Type 3 font and a soft mask in turn', async () => {
    // page -> soft mask -> its form's resources -> pattern -> its resources -> Type 3 font -> its resources -> form.
    const deepest = reach('form', 'Q 1 0 0 1 5000 5000 cm\n', 50);
    const font = reach('glyph', '1000 0 0 0 1000 1000 d1\n', 46);
    font.objects[1] = { ...font.objects[1], body: font.objects[1].body!.replace('/Widths [1000]', `/Widths [1000] /Resources << ${deepest.resources} >>`) };
    const pattern: PdfObject = { num: 44, dict: `/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 20 20] /XStep 20 /YStep 20 /Resources << ${font.resources} >>`, stream: `${font.draw}\n` };
    const mask: PdfObject = { num: 42, dict: `/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /Pattern << /P44 44 0 R >> >>`, stream: '/Pattern cs /P44 scn 0 0 10 10 re f\n' };
    const input = onePage('q /G42 gs 0 0 1 rg 100 100 200 200 re f Q\n', '/ExtGState << /G42 << /SMask << /S /Luminosity /G 42 0 R >> >> >>', [mask, pattern, ...font.objects, ...deepest.objects]);
    await refused('the chain', input);
  });

  it('is not reached through what is not a content stream', async () => {
    // A form with surplus Q under /XObject as an image, a pattern that is a shading, a font that is not Type 3, and
    // an /SMask that is /None: none of these is drawn as content, so none is walked.
    const bad = 'Q 1 0 0 1 5000 5000 cm\n';
    const objects: PdfObject[] = [
      { num: 40, dict: '/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray', stream: '\x80' },
      { num: 41, dict: '/PatternType 2 /Shading << /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 1 0] /Function << /FunctionType 2 /Domain [0 1] /N 1 >> >>', stream: bad },
      { num: 42, dict: '', stream: bad },
    ];
    const resources = '/XObject << /I 40 0 R >> /Pattern << /S 41 0 R >> /Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /CharProcs << /a 42 0 R >> >> >> /ExtGState << /N << /SMask /None >> >>';
    await stamped('not content', onePage('q 0 0 1 rg 10 10 20 20 re f Q\n', resources, objects), false);
  });

  it('on a later page is refused with that page', async () => {
    const form = reach('form', 'Q Q 1 0 0 1 5000 5000 cm\n', 40);
    const input = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 595 842] >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << >> /Contents 10 0 R >>' },
        { num: 4, body: `<< /Type /Page /Parent 2 0 R /Resources << ${form.resources} >> /Contents 11 0 R >>` },
        { num: 10, dict: '', stream: '0 0 1 rg 10 10 20 20 re f\n' },
        { num: 11, dict: '', stream: `${form.draw}\n` },
        ...form.objects,
      ],
    });
    await refused('page 2', input, REACHED_READ_DIFFERENTLY, 2);
  });

  it('in a cycle is walked once', async () => {
    const cycle = (content: string): Uint8Array =>
      onePage('q /X40 Do Q\n', '/XObject << /X40 40 0 R >>', [
        { num: 40, dict: '/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /XObject << /X40 40 0 R /X41 41 0 R >> >>', stream: content },
        { num: 41, dict: '/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /XObject << /X40 40 0 R >> >>', stream: 'q Q\n' },
      ]);
    await stamped('balanced', cycle('q 0 0 1 rg 0 0 5 5 re f Q\n'), false);
    await refused('surplus Q', cycle('Q 1 0 0 1 5000 5000 cm\n'));
  });

  it('through Type 3 fonts that share resources is looked at once a font', { timeout: 30_000 }, async () => {
    // 30 levels of two fonts each, whose resources hold both fonts of the next level: 2^30 paths through 60 fonts,
    // 29 levels of resources deep (within the cap of 32).
    const levels = 30;
    const objects: PdfObject[] = [{ num: 40, dict: '', stream: '1000 0 0 0 1000 1000 d1\n' }];
    const fontAt = (level: number, which: number): number => 100 + 2 * level + which;
    for (let level = 0; level < levels; level += 1) {
      const below = level + 1 < levels ? `/Resources << /Font << /A ${fontAt(level + 1, 0)} 0 R /B ${fontAt(level + 1, 1)} 0 R >> >>` : '';
      for (const which of [0, 1]) {
        objects.push({ num: fontAt(level, which), body: `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 40 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] ${below} >>` });
      }
    }
    const input = onePage('q BT /A 50 Tf 300 300 Td (a) Tj ET Q\n', `/Font << /A ${fontAt(0, 0)} 0 R /B ${fontAt(0, 1)} 0 R >>`, objects);
    const started = performance.now();
    await stamped('lattice', input, false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('in a Type 3 font used on 300 pages is walked once', async () => {
    const glyph = flate(`600 0 0 0 500 700 d1 ${'0 0 100 100 re f '.repeat(2_000)}\n`);
    const decoded = '600 0 0 0 500 700 d1 '.length + '0 0 100 100 re f '.length * 2_000 + 1;
    const pages = 300;
    const objects: PdfObject[] = [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${100 + i} 0 R`).join(' ')}] /Count ${pages} /MediaBox [0 0 595 842] /Resources << /Font << /T 41 0 R >> >> >>` },
      { num: 10, dict: '', stream: 'q BT /T 20 Tf 72 700 Td (a) Tj ET Q\n' },
      { num: 40, dict: '/Filter /FlateDecode', stream: glyph },
      { num: 41, body: '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 40 0 R >> /Encoding << /Type /Encoding /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [600] >>' },
      ...Array.from({ length: pages }, (_, i): PdfObject => ({ num: 100 + i, body: '<< /Type /Page /Parent 2 0 R /Contents 10 0 R >>' })),
    ];
    const { report } = await stamp(buildPdf({ objects }), { text: 'Received 2026-12-25', limits: { maxInflateBytes: decoded + 1_000 } });
    expect(report.pages).toBe(pages);
  });

  it('shared by many pages is decoded once', async () => {
    const content = flate(`q ${'0 0 1 rg 0 0 5 5 re f '.repeat(4_000)}Q\n`);
    const decoded = 4 + '0 0 1 rg 0 0 5 5 re f '.length * 4_000;
    const pages = 200;
    const objects: PdfObject[] = [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${100 + i} 0 R`).join(' ')}] /Count ${pages} /MediaBox [0 0 595 842] /Resources << /XObject << /X 40 0 R >> >> >>` },
      { num: 10, dict: '', stream: 'q /X Do Q\n' },
      { num: 40, dict: '/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Filter /FlateDecode', stream: content },
      ...Array.from({ length: pages }, (_, i): PdfObject => ({ num: 100 + i, body: '<< /Type /Page /Parent 2 0 R /Contents 10 0 R >>' })),
    ];
    const { report } = await stamp(buildPdf({ objects }), { text: 'Received 2026-12-25', limits: { maxInflateBytes: decoded + 1_000 } });
    expect(report.pages).toBe(pages);
  });
});

describe('the caps on the streams a page reaches', () => {
  /** One page whose resources hold `n` small forms. */
  const manyForms = (n: number): Uint8Array =>
    onePage(
      'q /X0 Do Q\n',
      `/XObject << ${Array.from({ length: n }, (_, i) => `/X${i} ${100 + i} 0 R`).join(' ')} >>`,
      Array.from({ length: n }, (_, i): PdfObject => ({ num: 100 + i, dict: '/Type /XObject /Subtype /Form /BBox [0 0 10 10]', stream: 'q 0 0 1 rg 0 0 5 5 re f Q\n' })),
    );

  /** One page that reaches a chain of `n` forms, each in the resources of the one before. */
  const chain = (n: number): Uint8Array => {
    const objects: PdfObject[] = [];
    for (let i = 0; i < n; i += 1) {
      const next = i + 1 < n ? `/XObject << /X ${101 + i} 0 R >>` : '';
      objects.push({ num: 100 + i, dict: `/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << ${next} >>`, stream: i + 1 < n ? 'q /X Do Q\n' : 'q Q\n' });
    }
    return onePage('q /X Do Q\n', '/XObject << /X 100 0 R >>', objects);
  };

  const over = async (input: Uint8Array, limit: string, value: number): Promise<void> => {
    const e = await expectCode(stamp(input, { text: 'Received 2026-12-25' }), 'LIMIT_EXCEEDED');
    expect(e.details).toEqual({ limit, value });
  };

  it('10,000 streams are stamped, 10,001 refused, and stamped with the limit raised', { timeout: 120_000 }, async () => {
    await stamped('10,000', manyForms(10_000), false);
    await over(manyForms(10_001), 'maxReachedStreams', 10_000);
    const { report } = await stamp(manyForms(10_001), { text: 'Received 2026-12-25', limits: { maxReachedStreams: 10_001 } });
    expect(report.pages).toBe(1);
  });

  it('resources nested 32 deep are stamped, 33 refused, and stamped with the limit raised', async () => {
    await stamped('32', chain(32), false);
    await over(chain(33), 'maxResourceDepth', 32);
    const { report } = await stamp(chain(33), { text: 'Received 2026-12-25', limits: { maxResourceDepth: 33 } });
    expect(report.pages).toBe(1);
  });

  it('a page with 20 Type 3 fonts of 256 glyphs each is stamped', { timeout: 60_000 }, async () => {
    const objects: PdfObject[] = [];
    const fonts: string[] = [];
    for (let f = 0; f < 20; f += 1) {
      const first = 1000 + f * 300;
      const procs = Array.from({ length: 256 }, (_, g) => `/g${g} ${first + 1 + g} 0 R`).join(' ');
      const differences = Array.from({ length: 256 }, (_, g) => `/g${g}`).join(' ');
      objects.push({ num: first, body: `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << ${procs} >> /Encoding << /Type /Encoding /Differences [0 ${differences}] >> /FirstChar 0 /LastChar 255 /Widths [${'600 '.repeat(256)}] >>` });
      for (let g = 0; g < 256; g += 1) objects.push({ num: first + 1 + g, dict: '', stream: `600 0 0 0 500 700 d1 ${g % 7} 0 400 ${100 + g} re f\n` });
      fonts.push(`/T${f} ${first} 0 R`);
    }
    await stamped('5,120 glyphs', onePage('q BT /T0 20 Tf 72 700 Td (abc) Tj /T19 20 Tf (xyz) Tj ET Q\n', `/Font << ${fonts.join(' ')} >>`, objects), false);
  });
});
