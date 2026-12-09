// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Small files that are expensive for a careless reader, for the budget tests and for measuring.

import { deflateSync } from 'node:zlib';
import { attachmentDoc, FACTUR_X, streamNum } from './attachments.ts';
import { doc, flate, latin1 } from './build.ts';

const head =
  '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
  '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
  '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n';
const tail = 'trailer\n<< /Root 1 0 R >>\n%%EOF\n';

/** A document with one embedded file declared as XML (compressed), so that it is checked. */
const xmlFile = (xml: string): Uint8Array => attachmentDoc({ attachments: [{ name: 'f.xml', content: new Uint8Array(Buffer.from(xml, 'utf8')) }] });

/** XML documents of up to 19 MB that are expensive to check carelessly: a search per item, or one long step. */
const XML_SHAPES: [string, () => string, longCall?: true][] = [
  ['1.7 million attributes in one tag', () => `<r ${Array.from({ length: 1_700_000 }, (_, i) => `a${i}=""`).join(' ')}/>`],
  ['a name of 19 MB', () => `<${'a'.repeat(19_000_000)}/>`],
  ['2.7 million nested elements', () => `${'<a>'.repeat(2_700_000)}${'</a>'.repeat(2_700_000)}`],
  ['a comment of 19 MB', () => `<r><!--${'x'.repeat(19_000_000)}--></r>`],
  ['an attribute value of 3.8 million &amp;', () => `<r a="${'&amp;'.repeat(3_800_000)}"/>`, true],
  ['9.5 million &a, then ;', () => `<r>${'&a'.repeat(9_500_000)};</r>`],
  ['3 million processing instructions', () => `<r>${'<?p ?>'.repeat(3_000_000)}</r>`],
  ['1.4 million CDATA sections', () => `<r>${'<![CDATA[x]]>'.repeat(1_400_000)}</r>`],
  ['9.5 million ]] in text', () => `<r>${']]'.repeat(9_500_000)}</r>`],
  ['4.7 million characters outside the BMP', () => `<r>${'\u{10000}'.repeat(4_700_000)}</r>`],
];

/** A document with an XMP packet (compressed) and no attachment: every open reads the packet. */
const xmpFile = (xmp: string): Uint8Array =>
  doc({ catalog: '/Metadata 9 0 R', objects: [{ num: 9, dict: '/Type /Metadata /Subtype /XML /Filter /FlateDecode', stream: flate(xmp) }] });
const packet = (rootAttributes: string, body: string): string =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/" xmlns:fx="${FACTUR_X}"${rootAttributes}>` +
  `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;

/** XMP packets that name an invoice namespace and are expensive to read carelessly: a copy of the bindings per element. */
const XMP_SHAPES: [string, () => string][] = [
  ['10 000 namespace declarations on the root, 150 000 elements', () => packet(Array.from({ length: 10_000 }, (_, i) => ` xmlns:p${i}="u:${i}"`).join(''), '<a/>'.repeat(150_000))],
  ['200 000 nested elements, each declaring a namespace', () => packet('', `${'<p:a xmlns:p="u:p">'.repeat(200_000)}${'</p:a>'.repeat(200_000)}`)],
  ['300 000 descriptions with an invoice property', () => packet('', `<rdf:Description rdf:about="" fx:DocumentType="INVOICE"/>`.repeat(300_000))],
  ['3.9 million processing instructions', () => packet('', '<?a?>'.repeat(3_900_000))],
  ['2.8 million comments', () => packet('', '<!---->'.repeat(2_800_000))],
];

/**
 * Shapes of the embedded-file description that cost a careless reader work in proportion to the product of two
 * numbers: one large value (a string, a dictionary, an array) and the many places that use it by reference. Each
 * takes the number of uses; `big` is the size of the shared value. The description must cost time and memory in
 * proportion to the file, whatever the shape.
 */
export const SHARED_SHAPES: { name: string; make: (uses: number, big: number) => Uint8Array; uses: number; big: number }[] = [
  {
    name: 'one long string by reference as every name-tree key',
    uses: 4_000,
    big: 100_000,
    make: (uses, big) =>
      doc({
        catalog: `/Names << /EmbeddedFiles 7 0 R >>`,
        objects: [
          { num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' },
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 6, body: `(${'a'.repeat(big)})` },
          { num: 7, body: `<< /Names [${'6 0 R 4 0 R '.repeat(uses)}] >>` },
        ],
      }),
  },
  {
    name: 'one long string by reference as both /Limits of every leaf',
    uses: 4_000,
    big: 100_000,
    make: (uses, big) =>
      doc({
        catalog: `/Names << /EmbeddedFiles 7 0 R >>`,
        objects: [
          { num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' },
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 6, body: `(${'a'.repeat(big)})` },
          { num: 7, body: `<< /Kids [${Array.from({ length: uses }, (_, i) => `${100 + i} 0 R`).join(' ')}] >>` },
          ...Array.from({ length: uses }, (_, i) => ({ num: 100 + i, body: '<< /Limits [6 0 R 6 0 R] /Names [(a) 4 0 R] >>' })),
        ],
      }),
  },
  {
    name: 'one long string by reference as /F and /UF of every file specification',
    uses: 4_000,
    big: 100_000,
    make: (uses, big) =>
      doc({
        objects: [
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 6, body: `(${'a'.repeat(big)})` },
          ...Array.from({ length: uses }, (_, i) => ({ num: 100 + i, body: '<< /Type /Filespec /F 6 0 R /UF 6 0 R /EF << /F 5 0 R >> >>' })),
        ],
      }),
  },
  {
    name: 'one long date by reference in the /Params of every stream',
    uses: 4_000,
    big: 100_000,
    make: (uses, big) =>
      doc({
        objects: [
          { num: 6, body: `(D:${'2'.repeat(big)})` },
          { num: 7, body: '<< /CreationDate 6 0 R /ModDate 6 0 R >>' },
          ...Array.from({ length: uses }, (_, i) => [
            { num: 100 + 2 * i, body: `<< /Type /Filespec /F (a) /UF (a) /EF << /F ${101 + 2 * i} 0 R >> >>` },
            { num: 101 + 2 * i, dict: '/Type /EmbeddedFile /Params 7 0 R', stream: 'x' },
          ]).flat(),
        ],
      }),
  },
  {
    name: 'one /Params dictionary by reference, with two long dates written in it, in every stream',
    uses: 4_000,
    big: 4_090,
    make: (uses, big) =>
      doc({
        objects: [
          { num: 7, body: `<< /CreationDate (D:${'2'.repeat(big)}) /ModDate (D:${'2'.repeat(big)}) >>` },
          ...Array.from({ length: uses }, (_, i) => [
            { num: 100 + 2 * i, body: `<< /Type /Filespec /F (a) /UF (a) /EF << /F ${101 + 2 * i} 0 R >> >>` },
            { num: 101 + 2 * i, dict: '/Type /EmbeddedFile /Params 7 0 R', stream: 'x' },
          ]).flat(),
        ],
      }),
  },
  {
    name: 'one stream with a large dictionary given by every file specification',
    uses: 4_000,
    big: 40_000,
    make: (uses, big) =>
      doc({
        objects: [
          { num: 5, dict: `/Type /EmbeddedFile ${Array.from({ length: big }, (_, i) => `/K${i} 0`).join(' ')}`, stream: 'x' },
          ...Array.from({ length: uses }, (_, i) => ({ num: 100 + i, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' })),
        ],
      }),
  },
  {
    name: 'one large /EF dictionary by reference in every file specification',
    uses: 4_000,
    big: 40_000,
    make: (uses, big) =>
      doc({
        objects: [
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 6, body: `<< ${Array.from({ length: big }, (_, i) => `/K${i} 0`).join(' ')} /F 5 0 R >>` },
          ...Array.from({ length: uses }, (_, i) => ({ num: 100 + i, body: '<< /Type /Filespec /F (a) /UF (a) /EF 6 0 R >>' })),
        ],
      }),
  },
  {
    name: 'one large /Kids array by reference in every node of the name tree',
    uses: 4_000,
    big: 1,
    make: (uses) =>
      doc({
        catalog: `/Names << /EmbeddedFiles << /Kids 6 0 R >> >>`,
        objects: [
          { num: 6, body: `[${Array.from({ length: uses }, (_, i) => `${100 + i} 0 R`).join(' ')}]` },
          ...Array.from({ length: uses }, (_, i) => ({ num: 100 + i, body: '<< /Limits [(a) (a)] /Kids 6 0 R >>' })),
        ],
      }),
  },
  {
    name: 'one large /Names array by reference in every leaf of the name tree',
    uses: 2_000,
    big: 20_000,
    make: (uses, big) =>
      doc({
        catalog: `/Names << /EmbeddedFiles << /Kids [${Array.from({ length: uses }, (_, i) => `${100 + i} 0 R`).join(' ')}] >> >>`,
        objects: [
          { num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' },
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 6, body: `[${'(a) 4 0 R '.repeat(big)}]` },
          ...Array.from({ length: uses }, (_, i) => ({ num: 100 + i, body: '<< /Limits [(a) (a)] /Names 6 0 R >>' })),
        ],
      }),
  },
  {
    name: 'one large /AF array by reference, and many file attachment annotations',
    uses: 15_000,
    big: 1,
    make: (uses) =>
      doc({
        catalog: '/AF 6 0 R',
        page: `/Annots [${'<< /Subtype /FileAttachment /FS 4 0 R >> '.repeat(uses)}]`,
        objects: [
          { num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' },
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 6, body: `[${'4 0 R '.repeat(uses)}]` },
        ],
      }),
  },
  {
    name: 'a name tree as deep as maxDepth, every node with one long string by reference as its /Limits',
    uses: 4_000,
    big: 100_000,
    make: (uses, big) => {
      const depth = 60;
      const objects: { num: number; body?: string; dict?: string; stream?: string }[] = [
        { num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' },
        { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
        { num: 6, body: `(${'a'.repeat(big)})` },
      ];
      const tops: number[] = [];
      let next = 100;
      for (let leaf = 0; leaf < Math.max(1, Math.floor(uses / depth)); leaf += 1) {
        let child = next++;
        objects.push({ num: child, body: '<< /Limits [6 0 R 6 0 R] /Names [(a) 4 0 R] >>' });
        for (let d = 1; d < depth; d += 1) {
          const node = next++;
          objects.push({ num: node, body: `<< /Limits [6 0 R 6 0 R] /Kids [${child} 0 R] >>` });
          child = node;
        }
        tops.push(child);
      }
      return doc({ catalog: `/Names << /EmbeddedFiles << /Kids [${tops.map((t) => `${t} 0 R`).join(' ')}] >> >>`, objects });
    },
  },
];

/** Each shared shape at its size, as a file. */
function sharedCases(): { name: string; make: () => Uint8Array }[] {
  return SHARED_SHAPES.map((s) => ({ name: `${s.name} (${s.uses} uses)`, make: () => s.make(s.uses, s.big) }));
}

/**
 * A test file. `longCall` marks the files whose call lasts long enough for the waits of the event loop to say how
 * often the reader gives way: even with a reader that gave way only every 150 ms, the call would span several
 * such waits. On a shorter call there are only a few waits, and a percentile of them is just the largest one.
 * `xmlCheck` marks a file whose call is almost all the XML check: its time bound follows the XML workload of
 * support/pace.ts, not the general one.
 */
export type TestFile = { name: string; make: () => Uint8Array; longCall?: true; xmlCheck?: true };

/** The files: each small, each expensive for a careless reader. */
export const REPRODUCERS: TestFile[] = [
  {
    // 40 cross-reference streams of 499 000 one-byte entries each, from about 500 bytes of compressed zeros.
    name: 'many cross-reference streams with large /Index',
    make: () => {
      const zeros = new Uint8Array(deflateSync(new Uint8Array(499_000), { level: 9 }));
      const parts: Uint8Array[] = [latin1(head)];
      for (let i = 0; i < 40; i += 1) {
        parts.push(latin1(`${10 + i} 0 obj\n<< /Type /XRef /W [0 0 1] /Index [0 499000] /Size 499000 /Filter /FlateDecode /Length ${zeros.length} >>\nstream\n`), zeros, latin1('\nendstream\nendobj\n'));
      }
      parts.push(latin1(tail));
      return new Uint8Array(Buffer.concat(parts));
    },
  },
  {
    // 20 000 definitions of object 5 and an array of 20 000 actions whose /S refers to it.
    name: 'many definitions of one object, referred to many times',
    make: () => {
      let s = head;
      for (let i = 0; i < 20_000; i += 1) s += `5 0 obj\n/N${i}\nendobj\n`;
      s += `6 0 obj\n[${'<</S 5 0 R>>'.repeat(20_000)}]\nendobj\n`;
      return latin1(s + tail);
    },
  },
  {
    name: 'one array of 4.9 million empty dictionaries',
    make: () => latin1(`${head}4 0 obj\n[${'<<>>'.repeat(4_900_000)}]\nendobj\n${tail}`),
  },
  {
    name: 'stream data full of headers that open unterminated strings',
    make: () => {
      const data = ' 1 0 obj ('.repeat(1_900_000);
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'stream data full of headers that open strings closed only at the end',
    make: () => {
      const n = 900_000;
      const data = ' 1 0 obj ('.repeat(n) + ')'.repeat(n);
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    name: 'stream data full of headers that open hex strings closed only at the end',
    make: () => {
      const data = ' 1 0 obj <'.repeat(1_800_000) + '>';
      return latin1(`${head}4 0 obj\n<< /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n${tail}`);
    },
  },
  {
    // As many values as maxValues allows, in objects just under maxObjectValues each.
    name: 'twenty objects of 99 000 empty dictionaries',
    make: () => latin1(head + Array.from({ length: 20 }, (_, i) => `${10 + i} 0 obj\n[${'<<>>'.repeat(99_000)}]\nendobj\n`).join('') + tail),
  },
  {
    // Object streams that each decompress to just under maxStreamBytes, together past maxInflateBytes.
    name: 'object streams decompressing to 100 MB of spaces',
    make: () => {
      const data = new Uint8Array(19_900_000).fill(0x20);
      data.set(latin1('9 0 null'), 0);
      const z = new Uint8Array(deflateSync(data, { level: 9 }));
      const parts: Uint8Array[] = [latin1(head)];
      for (let i = 0; i < 6; i += 1) {
        parts.push(latin1(`${20 + i} 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, latin1('\nendstream\nendobj\n'));
      }
      parts.push(latin1(tail));
      return new Uint8Array(Buffer.concat(parts));
    },
  },
  {
    // A /Prev chain of 300 000 empty cross-reference tables.
    name: 'a /Prev chain of 300 000 empty tables',
    make: () => {
      const parts: string[] = [head];
      let size = head.length;
      let prev = -1;
      for (let i = 0; i < 300_000; i += 1) {
        const t = `xref\n0 0\ntrailer\n<< /Root 1 0 R${prev >= 0 ? ` /Prev ${prev}` : ''} >>\n`;
        prev = size;
        parts.push(t);
        size += t.length;
      }
      parts.push(`startxref\n${prev}\n%%EOF\n`);
      return latin1(parts.join(''));
    },
  },
  {
    // 20 000 cross-reference streams inside the data of an unused stream, each reachable only through an entry
    // of the one before (their headers have comments between the tokens, which the header scan does not
    // read), and 100 000 more object headers in another stream.
    name: '20 000 cross-reference streams found one through another',
    make: () => {
      const n = 20_000;
      const row = (offset: number) => String.fromCharCode(1, (offset >>> 24) & 255, (offset >>> 16) & 255, (offset >>> 8) & 255, offset & 255, 0, 0);
      const objectText = (num: number, next: number) =>
        `${num} %c\n0 obj\n<< /Type /XRef /Size ${num + 2} /W [1 4 2] /Index [${num + 1} 1] /Length 7 >>\nstream\n${row(next)}\nendstream\nendobj\n`;
      const filler = Array.from({ length: 100_000 }, (_, i) => `${500_000 + i} 0 obj null endobj\n`).join('');
      const fillerObject = `8 0 obj\n<< /Length ${filler.length} >>\nstream\n${filler}\nendstream\nendobj\n`;
      // Every object text has the same length for numbers of the same width; work out offsets in one pass.
      const start = head.length + fillerObject.length;
      const prefix = `7 0 obj\n<< /Length LLLLLLLLLL >>\nstream\n`;
      const offsets: number[] = [];
      let at = start + prefix.length;
      for (let i = 0; i < n; i += 1) {
        offsets.push(at);
        at += objectText(10 + i, 0).length;
      }
      const inner = Array.from({ length: n }, (_, i) => objectText(10 + i, i + 1 < n ? offsets[i + 1] : 0)).join('');
      const unused = `${prefix.replace('LLLLLLLLLL', String(inner.length).padStart(10, '0'))}${inner}\nendstream\nendobj\n`;
      const main = head.length + fillerObject.length + unused.length;
      const mainObject = `9 0 obj\n<< /Type /XRef /Size 11 /W [1 4 2] /Index [10 1] /Root 1 0 R /Length 7 >>\nstream\n${row(offsets[0])}\nendstream\nendobj\n`;
      return latin1(`${head}${fillerObject}${unused}${mainObject}startxref\n${main}\n%%EOF\n`);
    },
  },
  {
    // 124 000 object streams of one object each.
    name: '124 000 one-object object streams',
    longCall: true,
    make: () => {
      const parts: string[] = [head];
      for (let i = 0; i < 124_000; i += 1) {
        parts.push(`${10 + i} 0 obj\n<< /Type /ObjStm /N 1 /First 9 /Length 13 >>\nstream\n${String(200_000 + i)} 0 null\nendstream\nendobj\n`);
      }
      parts.push(tail);
      return latin1(parts.join(''));
    },
  },
  {
    name: 'one comment of 19 MB',
    make: () => latin1(`${head}%${'x'.repeat(19_000_000)}\n${tail}`),
  },
  {
    name: 'a string of 19 MB of nested parentheses',
    make: () => latin1(`${head}4 0 obj\n${'('.repeat(9_500_000)}${')'.repeat(9_500_000)}\nendobj\n${tail}`),
  },
  {
    // 600 definitions of object 5, each a reference to object 4, a dictionary of 90 000 entries; one /EF
    // refers to object 5. A careless reader copies object 4's entries once per definition.
    name: '600 definitions behind one /EF, each to 90 000 entries',
    make: () => {
      let s = head + `4 0 obj\n<< ${Array.from({ length: 90_000 }, (_, i) => `/k${i} 1 0 R`).join(' ')} >>\nendobj\n`;
      for (let i = 0; i < 600; i += 1) s += '5 0 obj\n4 0 R\nendobj\n';
      s += '6 0 obj\n<< /Type /Filespec /F (a) /EF 5 0 R >>\nendobj\n';
      return latin1(s + tail);
    },
  },
  {
    // Comments ended by CR only, inside one array: a careless reader looks for LF to the end of the file for each.
    name: 'an array of 400 000 comments ended by CR only',
    make: () => latin1(`${head.replace(/\n/g, '\r')}4 0 obj [ ${'%\r'.repeat(400_000)}] endobj\r${tail.replace(/\n/g, '\r')}`),
  },
  {
    // The same between objects, where the file is read object by object.
    name: '400 000 comments ended by CR only between objects',
    make: () => latin1(`${head.replace(/\n/g, '\r')}${'%\r'.repeat(400_000)}${tail.replace(/\n/g, '\r')}`),
  },
  {
    // Object headers with CR-only comments between their tokens, which the header scan looks at one by one.
    name: '300 000 headers with CR-only comments between their tokens',
    make: () => latin1(`${head.replace(/\n/g, '\r')}5 0 obj << /Length 0 >> stream\r${'1 %\r0 obj '.repeat(300_000)}\rendstream endobj\r${tail.replace(/\n/g, '\r')}`),
  },
  {
    // A cross-reference table whose entries are separated by CR-only comments.
    name: 'a cross-reference table of 200 000 entries with CR-only comments between them',
    make: () => latin1(`${head.replace(/\n/g, '\r')}xref\r0 200000\r${'0000000000 00000 f %\r'.repeat(200_000)}trailer\r<< /Root 1 0 R >>\r%%EOF\r`),
  },
  {
    // Dictionaries followed by 'stream' and no end of line anywhere after: each start of data is looked for to the end.
    name: '500 000 nested dictionaries followed by stream without an end of line',
    make: () => latin1(`${head}4 0 obj [ ${'<<>>stream '.repeat(500_000)}] endobj ${tail.replace(/\n/g, ' ')}`),
  },
  {
    // 20 000 objects with a nested stream whose /Length object has four definitions: each is read again for
    // every candidate length and every way of reading a nested stream.
    name: '20 000 objects with nested streams and a four-way /Length',
    make: () => {
      let s = head;
      for (let i = 0; i < 4; i += 1) s += `9 0 obj ${i + 1} endobj\n`;
      const values = Array.from({ length: 40 }, (_, k) => k).join(' ');
      for (let i = 0; i < 20_000; i += 1) s += `${100 + i} 0 obj << /X << /Length 9 0 R >> stream\nab\nendstream /V [${values}] >> endobj\n`;
      return latin1(s + tail);
    },
  },
  {
    // 19 MB of the misspelled end of stream data, with a stream whose /Length is a reference.
    name: "a stream with /Length by reference and 2 million 'endstrea ' in the file",
    make: () => latin1(`${head}9 0 obj 5 endobj\n4 0 obj << /Length 9 0 R >> stream\n${'endstrea '.repeat(2_100_000)}\nendstream endobj\n${tail}`),
  },
  {
    // One comment line, then 4.75 million ' obj' on the next line.
    name: "a comment line, then 4.75 million ' obj'",
    make: () => latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\nx\n%${' obj'.repeat(4_750_000)}\nendstream endobj\n${tail}`),
  },
  {
    // Short comment lines, each followed by obj on the next line.
    name: "1.9 million short comment lines, each followed by 'obj'",
    make: () => latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\n${'%c\nobj '.repeat(1_900_000)}\nendstream endobj\n${tail}`),
  },
  {
    name: "3.8 million '%obj' lines ended by CR",
    make: () => latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\n${'%obj\r'.repeat(3_800_000)}\nendstream endobj\n${tail}`),
  },
  {
    // A number, 9.5 million comment lines, then obj: the walk up over comment lines must not be repeated.
    name: "a number, 9.5 million '%' lines, then obj",
    make: () => latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\n1\n${'%\n'.repeat(9_500_000)}obj\nendstream endobj\n${tail}`),
  },
  {
    // 19 MB of a commented header after a % inside a string on its line.
    name: "1.2 million '(%) 7 %c' lines, each followed by '0 obj'",
    make: () => latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\n${'(%) 7 %c\n0 obj\n'.repeat(1_200_000)}endstream endobj\n${tail}`),
  },
  {
    // Every line offers two numbers that may end a header: one before a comment and one inside it.
    name: "2.4 million '1 %2' lines, each followed by '0 obj'",
    make: () => latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\n${'1 %2\n0 obj\n'.repeat(1_600_000)}endstream endobj\n${tail}`),
  },
  {
    // Digits, signs, % and line ends in a fixed pseudo-random soup with obj keywords.
    name: 'digits, % and obj soup',
    make: () => {
      let s = 1;
      const parts = ['1', '23', ' ', '%', '\n', '\r', '+', '-', '.', ' obj ', '0', '%9 ', '\n7 '];
      let soup = '';
      while (soup.length < 18_000_000) {
        s = (s * 1103515245 + 12345) % 2147483648;
        soup += parts[s % parts.length];
      }
      return latin1(`${head}4 0 obj\n<< /Length 0 >>\nstream\n${soup}\nendstream endobj\n${tail}`);
    },
  },
  {
    name: '800 000 tiny objects',
    make: () => latin1(head + Array.from({ length: 800_000 }, (_, i) => `${10 + i} 0 obj null endobj\n`).join('') + tail),
  },
  // (Their longCall is taken in LOOP_SHAPES, where the same files are measured with the event loop's waits.)
  ...XML_SHAPES.map(([name, xml]) => ({ name: `an embedded XML file: ${name}`, make: () => xmlFile(xml()) })),
  ...XMP_SHAPES.map(([name, xmp]) => ({ name: `an XMP packet: ${name}`, make: () => xmpFile(xmp()) })),
  {
    // One uncompressed XML file of 1 MB, given by 20 000 file specifications: to be checked once, not 20 000 times.
    name: 'an embedded XML file of 1 MB given by 20 000 file specifications',
    make: () =>
      attachmentDoc({
        attachments: [{ name: 'a.xml', plain: true, content: `<a>${'x'.repeat(1_000_000 - 7)}</a>` }],
        objects: Array.from({ length: 19_999 }, (_, i) => ({ num: 1000 + i, body: `<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F ${streamNum(0)} 0 R >> >>` })),
      }),
  },
  {
    // Five compressed XML files of 19 MB each from a file of a few hundred kB: about 95 MB of XML to check, the
    // most maxInflateBytes lets the check read.
    name: 'five embedded XML files decompressing to 19 MB each',
    longCall: true,
    xmlCheck: true,
    make: () => {
      const xml = new Uint8Array(Buffer.from(`<r>${'<a b="c"/>'.repeat(1_899_999)}</r>`));
      return attachmentDoc({ attachments: Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.xml`, content: xml })) });
    },
  },
  {
    // A name tree 62 levels deep over 18 000 keys of 1 000 bytes, every node with /Limits: checking each key
    // against the limits of every node above it would compare about a billion bytes.
    name: 'a name tree 62 levels deep over 18 000 keys of 1 000 bytes',
    longCall: true,
    make: () => {
      const keys = Array.from({ length: 18_000 }, (_, i) => `${'k'.repeat(1_000)}${String(i).padStart(8, '0')}`);
      const objects: { num: number; body?: string; dict?: string; stream?: string }[] = [
        { num: 10, body: '<< /Type /Filespec /F (a.xml) /UF (a.xml) /EF << /F 11 0 R >> >>' },
        { num: 11, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: '<a/>' },
      ];
      const per = keys.length / 20;
      let kids: number[] = [];
      for (let l = 0; l < 20; l += 1) {
        const ks = keys.slice(l * per, (l + 1) * per);
        objects.push({ num: 1000 + l, body: `<< /Limits [(${ks[0]}) (${ks.at(-1)})] /Names [${ks.map((k) => `(${k}) 10 0 R`).join(' ')}] >>` });
        kids.push(1000 + l);
      }
      for (let d = 0; d < 62; d += 1) {
        objects.push({ num: 100 + d, body: `<< /Limits [(${keys[0]}) (${keys.at(-1)})] /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >> ` });
        kids = [100 + d];
      }
      return doc({ catalog: `/Names << /EmbeddedFiles << /Kids [${kids[0]} 0 R] >> >>`, objects });
    },
  },
  ...sharedCases(),
  {
    // Every member of one object stream a string with an escape readers read differently: each string's end and
    // escapes must be found once, not again for every member read after it.
    name: 'an object stream of 60 000 strings with an undefined escape',
    make: () => doc({ catalog: '/X 100 0 R', objectStreams: [{ num: 99, members: Array.from({ length: 60_000 }, (_, i) => ({ num: 100 + i, body: '(\\q)' })) }] }),
  },
];



/**
 * Files made of one kind of item that a loop over the file reads, as many as fit in a small file or within the
 * limits: each loop must give the event loop a turn and check the time and the signal as it goes, and keep no
 * object per item it skips.
 */
export const LOOP_SHAPES: TestFile[] = [
  { name: 'an XMP packet: an invoice property value of 19.9 million characters with one reference', make: () => xmpFile(packet('', `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>${'x'.repeat(19_900_000)}&amp;</fx:DocumentType></rdf:Description>`)) },
  { name: 'an embedded XML file: 320 000 sibling elements each declaring a namespace', make: () => xmlFile(`<r>${'<a xmlns="u"/>'.repeat(320_000)}</r>`) },
  { name: 'an XMP packet: 320 000 sibling elements each declaring a namespace', longCall: true, make: () => xmpFile(packet('', `<rdf:Description rdf:about="" xmlns:a="urn:a#">${'<a:o xmlns:b="u"/>'.repeat(320_000)}</rdf:Description>`)) },
  { name: 'an XMP packet: an rdf:resource of 3.2 million references', longCall: true, make: () => xmpFile(packet('', `<rdf:Description rdf:about="" xmlns:a="urn:a#"><a:r rdf:resource="urn:${'&#x41;'.repeat(3_200_000)}"/></rdf:Description>`)) },
  { name: 'an XMP packet: an rdf:about of 3.2 million references on another node', longCall: true, make: () => xmpFile(packet('', `<rdf:Description rdf:about="urn:${'&#x41;'.repeat(3_200_000)}"/>`)) },
  { name: 'an XMP packet: an invoice property value of 3.2 million references', longCall: true, make: () => xmpFile(packet('', `<rdf:Description rdf:about="" xmlns:fx="${FACTUR_X}"><fx:DocumentType>${'&#x41;'.repeat(3_200_000)}</fx:DocumentType></rdf:Description>`)) },
  { name: 'an embedded XML file: a namespace name of 3.2 million references', make: () => xmlFile(`<r><c xmlns="${'&#x41;'.repeat(3_200_000)}"/></r>`) },
  { name: 'an embedded XML file: 400 000 prefixed attributes on one element', make: () => xmlFile(`<r xmlns:p="urn:p"><c ${Array.from({ length: 400_000 }, (_, i) => `p:a${i}="1"`).join(' ')}/></r>`) },
  { name: 'an embedded XML file: an attribute value of 600 000 references', make: () => xmlFile(`<r a="${'&#x41;'.repeat(600_000)}"/>`) },
  { name: 'an embedded XML file: a text of 600 000 references', make: () => xmlFile(`<r>${'&#x41;'.repeat(600_000)}</r>`) },
  { name: 'an XMP packet: a property value of 600 000 references', make: () => xmpFile(packet('', `<rdf:Description rdf:about="" xmlns:a="urn:a#"><a:p>${'&#x41;'.repeat(600_000)}</a:p></rdf:Description>`)) },
  {
    // Keys above ASCII that pypdf would decode, one of them holding a line feed: decoded without an exception per key.
    name: 'a dictionary of 49 000 keys above ASCII, one with a line feed',
    make: () => doc({ catalog: '/X 40 0 R', objects: [{ num: 40, body: `<< /A#0A#E9 0 ${Array.from({ length: 49_000 }, (_, i) => `/K#FF${i} ${i}`).join(' ')} >>` }] }),
  },
  { name: 'an XMP packet of 3.9 million processing instructions', longCall: true, make: () => xmpFile(packet('', '<?a?>'.repeat(3_900_000))) },
  { name: 'an XMP packet of 2.8 million comments', longCall: true, make: () => xmpFile(packet('', '<!---->'.repeat(2_800_000))) },
  { name: 'an XMP packet of 4.5 million empty elements', longCall: true, make: () => xmpFile(packet('', '<a/>'.repeat(4_500_000))) },
  { name: 'an XMP packet of 2 million end tags', make: () => xmpFile(packet('', '<a>'.repeat(60) + 'x' + '</a>'.repeat(60) + '<b></b>'.repeat(2_000_000))) },
  ...XML_SHAPES.map(([name, xml, longCall]) => ({ name: `an embedded XML file: ${name}`, make: () => xmlFile(xml()), longCall })),
  {
    name: 'a name tree of 49 000 entries',
    make: () =>
      doc({
        catalog: `/Names << /EmbeddedFiles 7 0 R >>`,
        objects: [
          { num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' },
          { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' },
          { num: 7, body: `<< /Names [${Array.from({ length: 49_000 }, (_, i) => `(${String(i).padStart(6, '0')}) 4 0 R`).join(' ')}] >>` },
        ],
      }),
  },
  { name: 'a cross-reference table of 240 000 entries', longCall: true, make: () => doc({ objects: Array.from({ length: 240_000 }, (_, i) => ({ num: 10 + i, body: 'null' })) }) },
  { name: '60 000 file attachment annotations', make: () => doc({ page: `/Annots [${'<< /Subtype /FileAttachment /FS 4 0 R >> '.repeat(30_000)}]`, objects: [{ num: 4, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' }, { num: 5, dict: '/Type /EmbeddedFile', stream: 'x' }, { num: 6, body: `[${'<< /Subtype /FileAttachment /FS 4 0 R >> '.repeat(30_000)}]` }] }) },
  { name: '50 000 file specifications of one stream', longCall: true, make: () => doc({ objects: [{ num: 5, dict: '/Type /EmbeddedFile', stream: 'x' }, ...Array.from({ length: 50_000 }, (_, i) => ({ num: 100 + i, body: '<< /Type /Filespec /F (a) /UF (a) /EF << /F 5 0 R >> >>' }))] }) },
];
