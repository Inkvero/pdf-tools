// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The form of ASCII85 data the reader accepts, as docs/api.md states it, pinned through the public calls with files
// the tests build themselves: through stamp() (a page's content, alone and before /FlateDecode) and through
// readMetadata() (an XMP stream; its text is null when the stream cannot be decoded).

import { deflateSync } from 'node:zlib';
import { open, stamp } from '../src/index.ts';
import { buildPdf, latin1 } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const TEXT = { text: 'Received 2026-12-27' };
const XMP =
  '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta><?xpacket end="w"?>';

/** The standard ASCII85 text of `bytes` (a partial last group of n bytes gives n + 1 characters), without `~>`. */
function encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const n = Math.min(4, bytes.length - i);
    let v = 0;
    for (let k = 0; k < 4; k += 1) v = v * 256 + (k < n ? bytes[i + k] : 0);
    const digits: number[] = [];
    for (let k = 0; k < 5; k += 1) {
      digits.unshift(v % 85);
      v = Math.floor(v / 85);
    }
    out += digits.slice(0, n + 1).map((d) => String.fromCharCode(d + 33)).join('');
  }
  return out;
}

/** `text` followed by spaces up to a whole number of four-byte groups. */
const wholeGroups = (text: string): Uint8Array => latin1(text.padEnd(Math.ceil(text.length / 4) * 4));

/** Page content whose deflated form is a whole number of groups (spaces are added to the content until it is). */
function wholeDeflated(): Uint8Array {
  for (let spaces = 0; ; spaces += 1) {
    const z = new Uint8Array(deflateSync(latin1(`q 0 0 1 rg 10 10 50 50 re f Q${' '.repeat(spaces)}\n`)));
    if (z.length % 4 === 0) return z;
  }
}

/** A one-page file whose content stream has the filters and the data given. */
const pageFile = (filter: string, data: string | Uint8Array): Uint8Array =>
  buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>' },
      { num: 4, dict: `/Filter ${filter}`, stream: data },
    ],
  });

/** A one-page file whose XMP stream is `/ASCII85Decode` of the data given. */
const xmpFile = (data: string): Uint8Array =>
  buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /Metadata 5 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>' },
      { num: 5, dict: '/Type /Metadata /Subtype /XML /Filter /ASCII85Decode', stream: data },
    ],
  });

const FLATE_CHAIN = '[ /ASCII85Decode /FlateDecode ]';
const WHOLE = encode(wholeDeflated());
const PACKET = XMP.padEnd(Math.ceil(XMP.length / 4) * 4);
const PACKET_TEXT = encode(wholeGroups(XMP));

const stamps = async (data: string): Promise<void> => {
  await stamp(pageFile(FLATE_CHAIN, data), TEXT);
};
const refusedByStamp = async (data: string, filter = FLATE_CHAIN): Promise<void> => {
  const e = await expectCode(stamp(pageFile(filter, data), TEXT), 'DAMAGED');
  expect(e.details).toEqual({ reason: 'ASCII85 data' });
};
const xmpOf = async (data: string): Promise<string | null> => (await open(xmpFile(data))).readMetadata().xmp;

describe('ASCII85 data: the accepted form', () => {
  it('the whole groups used here are accepted, in the ways the other tests vary', async () => {
    await stamps(`${WHOLE}~>`);
    expect(await xmpOf(`${PACKET_TEXT}~>`)).toBe(PACKET);
  });

  describe('1. groups of five characters ! to u give four bytes; z at the start of a group gives four zero bytes', () => {
    it('gives each group four bytes', async () => {
      expect(await xmpOf(`${PACKET_TEXT}~>`)).toBe(PACKET);
    });

    it('reads z at the start of a group as four zero bytes', async () => {
      expect(await xmpOf(`${PACKET_TEXT}z~>`)).toBe(`${PACKET}\0\0\0\0`);
      expect(await xmpOf(`z${PACKET_TEXT}~>`)).toBe(`\0\0\0\0${PACKET}`);
    });

    it('reads the characters ! and u at the ends of the range', async () => {
      // `!!!!!` is four zero bytes; `uu` after whole groups is a partial group of one byte.
      expect(await xmpOf(`${PACKET_TEXT}!!!!!~>`)).toBe(`${PACKET}\0\0\0\0`);
      expect((await xmpOf(`${PACKET_TEXT}uu~>`))?.length).toBe(PACKET.length + 1);
    });
  });

  describe('2. white space is skipped anywhere', () => {
    it.each([
      ['space', 0x20],
      ['tab', 0x09],
      ['carriage return', 0x0d],
      ['line feed', 0x0a],
      // Skipped today although some readers do not skip them (see docs/api.md: not promised for ever).
      ['NUL', 0x00],
      ['form feed', 0x0c],
      ['vertical tab', 0x0b],
    ])('skips a %s inside a group, between groups, before the data and before the end', async (_name, byte) => {
      const w = String.fromCharCode(byte);
      const spread = [...PACKET_TEXT].map((c, i) => (i % 3 === 0 ? `${w}${c}` : c)).join('');
      expect(await xmpOf(`${w}${spread}${w}~>`)).toBe(PACKET);
      await stamps(`${w}${[...WHOLE].map((c, i) => (i % 5 === 2 ? `${c}${w}` : c)).join('')}${w}~>`);
    });
  });

  describe('3. the data ends at the first ~, with or without > after it, or at its end', () => {
    it.each([
      ['~>', '~>'],
      ['~ alone', '~'],
      ['~ then white space then >', '~ >'],
      ['no end marker', ''],
      ['bytes after ~>', '~>!!!!!!!!!! not read'],
      ['a lone character after ~', '~!'],
    ])('accepts %s', async (_name, end) => {
      expect(await xmpOf(`${PACKET_TEXT}${end}`)).toBe(PACKET);
      await stamps(`${WHOLE}${end}`);
    });

    it('does not read what follows the first ~, so a character that would be refused there is not', async () => {
      expect(await xmpOf(`${PACKET_TEXT}~>z!v`)).toBe(PACKET);
    });
  });

  describe('4. a last partial group of 2, 3 or 4 characters gives 1, 2 or 3 bytes', () => {
    it.each([
      [1, 'a'],
      [2, 'ab'],
      [3, 'abc'],
    ])('a last group of %i bytes is written with %i + 1 characters and read back as such', async (count, tail) => {
      const text = `${PACKET_TEXT}${encode(latin1(tail))}`;
      expect(text.length - PACKET_TEXT.length).toBe(count + 1);
      expect(await xmpOf(`${text}~>`)).toBe(`${PACKET}${tail}`);
      expect(await xmpOf(text)).toBe(`${PACKET}${tail}`);
    });

    it('also in page content, before /FlateDecode and alone', async () => {
      const z = new Uint8Array(deflateSync(latin1('q 0 0 1 rg 10 10 50 50 re f Q\n')));
      await stamp(pageFile(FLATE_CHAIN, `${encode(z)}~>`), TEXT);
      await stamp(pageFile('/ASCII85Decode', `${encode(latin1('q 0 0 1 rg 10 10 50 50 re f Q\n'))}~>`), TEXT);
    });
  });
});

describe('open() does not decode page content', () => {
  it('opens a file whose page content stamp() refuses for its ASCII85 form', async () => {
    const bytes = pageFile(FLATE_CHAIN, `${WHOLE}i~>`);
    expect((await open(bytes)).pageCount).toBe(1);
    await refusedByStamp(`${WHOLE}i~>`);
  });
});

describe('ASCII85 data: everything else is refused', () => {
  describe('5. a last group of one character', () => {
    it.each(['!', 'i', 'u'])('refuses %s after whole groups through stamp(), with and without ~>', async (c) => {
      await refusedByStamp(`${WHOLE}${c}~>`);
      await refusedByStamp(`${WHOLE}${c}`);
      await refusedByStamp(`${WHOLE}${c}~`);
    });

    it('refuses it alone as the filter and after white space', async () => {
      const content = encode(wholeGroups('q 0 0 1 rg 10 10 50 50 re f Q  '));
      await stamp(pageFile('/ASCII85Decode', `${content}~>`), TEXT);
      await refusedByStamp(`${content}i~>`, '/ASCII85Decode');
      await refusedByStamp(`${content}\n i \n~>`, '/ASCII85Decode');
    });

    it('also when it is the only data', async () => {
      await refusedByStamp('i~>');
    });

    it.each(['!', 'i', 'u'])('reads no XMP text through readMetadata() for %s after whole groups', async (c) => {
      expect(await xmpOf(`${PACKET_TEXT}${c}~>`)).toBeNull();
      expect(await xmpOf(`${PACKET_TEXT}${c}`)).toBeNull();
    });

    it('does not count a character that follows a complete group of five', async () => {
      // Five characters then one: the sixth is a lone final group.
      await refusedByStamp(`${WHOLE}!!!!!i~>`);
    });
  });

  describe('5. z inside a group, and any other character', () => {
    it.each([
      ['z after the first character of a group', 'az'],
      ['z in the middle of a group', '!!z!'],
      ['z before the last character of a group', '!!!!z'],
      ['v, one above u', '!!!!v'],
      ['a character below !, not white space', '!!!\u0001!'],
      ['DEL', '!!!\u007f!'],
      ['a byte of 0x80 or more', '!!!\u00e9!'],
      ['{', '!!!{'],
    ])('refuses %s', async (_name, bad) => {
      await refusedByStamp(`${WHOLE}${bad}~>`);
      expect(await xmpOf(`${PACKET_TEXT}${bad}~>`)).toBeNull();
    });

    it('reads z as four zero bytes only at the start of a group, so a group of five may follow it', async () => {
      expect(await xmpOf(`${PACKET_TEXT}z!!!!!~>`)).toBe(`${PACKET}\0\0\0\0\0\0\0\0`);
    });
  });
});
