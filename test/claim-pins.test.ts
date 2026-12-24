// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The PDF/A claim `inspect()` reads from the XMP packet, for text written shape by shape inside a description
// element: prefixes of many shapes, both forms, white space and the ends of a value. Up to 0.4 a reader of patterns
// over the raw text took a claim from most of these. The claim is now read from the structure of the packet
// (pdfa.ts): text inside a description is no statement about the document, and bindings or properties written
// as text bind or state nothing, so none of these shapes gives a claim. The table stays, each expectation as the
// structure reading gives it; test/claim-structure.test.ts has the shapes written as RDF.

import { inspect } from '../src/index.ts';
import { claimFile, packet, PDFAID } from './support/claim-packets.ts';

const NS = PDFAID;
const bind = (p: string, q = '"'): string => `xmlns:${p}=${q}${NS}${q}`;
type Claim = null | { part: 1 | 2 | 3 | 4; conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null };
const claim = (part: 1 | 2 | 3 | 4, conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null = null): Claim => ({ part, conformance });
/** A packet from text placed inside one description element (bindings and properties as the text has them). */
const p = (text: string): string => packet(text);
const spaces = (n: number): string => ' '.repeat(n);

interface Pin {
  name: string;
  text: string;
  expected: Claim;
}

const PINS: Pin[] = [
  // ---- the two forms, and which wins
  { name: 'no claim where the pattern reader read part and conformance written as attributes', text: p(`${bind('id')} id:part="2" id:conformance="B"`), expected: null },
  { name: 'no claim where the pattern reader read part and conformance written as elements', text: p(`${bind('pdfaid')}<pdfaid:part>3</pdfaid:part><pdfaid:conformance>U</pdfaid:conformance>`), expected: null },
  { name: 'no claim where the pattern reader read a part without conformance', text: p(`${bind('id')} id:part="1"`), expected: null },
  { name: 'no claim where the pattern reader took the attribute form when both forms are present, whichever comes first in the text', text: p(`${bind('id')}<id:part>3</id:part> id:part="2"`), expected: null },
  { name: 'no claim where the pattern reader took the attribute form of part and the element form of conformance when each has only one', text: p(`${bind('id')} id:part="1"<id:conformance>a</id:conformance>`), expected: null },
  { name: 'no claim where the pattern reader read the element form when the attribute form has no match', text: p(`${bind('id')} id:part="1`.concat('<id:part>4</id:part>')), expected: null },
  { name: 'no claim where the pattern reader read conformance in lower case', text: p(`${bind('id')} id:part="2" id:conformance="b"`), expected: null },
  { name: 'no claim where the pattern reader read each conformance letter', text: p(`${bind('id')} id:part="3" id:conformance="E"`), expected: null },
  { name: 'no claim where the pattern reader read an empty conformance as none', text: p(`${bind('id')} id:part="2" id:conformance=""`), expected: null },
  { name: 'no claim where the pattern reader read a conformance of white space only as none', text: p(`${bind('id')} id:part="2" id:conformance="   "`), expected: null },
  { name: 'gives no claim for a conformance that is not one letter of ABUFE', text: p(`${bind('id')} id:part="2" id:conformance="AB"`), expected: null },
  { name: 'gives no claim for a conformance whose upper case is longer', text: p(`${bind('id')} id:part="2" id:conformance="ß"`), expected: null },
  { name: 'gives no claim for a part that is not 1 to 4', text: p(`${bind('id')} id:part="5"`), expected: null },
  { name: 'gives no claim for a part of two digits, a sign or a zero', text: p(`${bind('id')} id:part="12"`), expected: null },
  { name: 'gives no claim for an empty part', text: p(`${bind('id')} id:part=""`), expected: null },
  { name: 'gives no claim for a part of white space only', text: p(`${bind('id')} id:part="${spaces(5)}"`), expected: null },
  { name: 'gives no claim for entities, which are taken literally', text: p(`${bind('id')} id:part="&#50;"`), expected: null },
  { name: 'gives no claim for an entity in an element value', text: p(`${bind('id')}<id:part>&#50;</id:part>`), expected: null },
  { name: 'gives no claim for an entity in the conformance', text: p(`${bind('id')} id:part="2" id:conformance="&#65;"`), expected: null },

  // ---- which prefixes count, and which decides
  { name: 'has no claim without a pdfaid binding', text: p('id:part="2"'), expected: null },
  { name: 'has no claim with a binding but no part', text: p(bind('id')), expected: null },
  { name: 'has no claim in an empty packet', text: packet(''), expected: null },
  { name: 'has no claim when the prefix is bound to another namespace only', text: p(`xmlns:id="http://purl.org/dc/elements/1.1/" id:part="2"`), expected: null },
  { name: 'has no claim when the property is of a prefix bound to another namespace', text: p(`${bind('id')} xmlns:dc="http://purl.org/dc/elements/1.1/" dc:part="2"`), expected: null },
  { name: 'counts a prefix bound to the namespace and also to another one', text: p(`xmlns:id="http://purl.org/dc/elements/1.1/" ${bind('id')} id:part="2"`), expected: null },
  { name: 'counts a prefix whose pdfaid binding comes first and another binding after it', text: p(`${bind('id')} xmlns:id="http://purl.org/dc/elements/1.1/" id:part="3"`), expected: null },
  { name: 'counts a prefix bound twice once', text: p(`${bind('id')} ${bind('id')} id:part="2"`), expected: null },
  { name: 'no claim where the pattern reader accepted a different quote at the end of the namespace', text: p(`xmlns:id='${NS}" id:part="2"`), expected: null },
  { name: 'no claim where the pattern reader accepted white space around the equals sign of a binding', text: p(`xmlns:id\n=\t"${NS}" id:part="2"`), expected: null },
  { name: 'no claim where the pattern reader accepted Unicode white space around the equals sign of a binding', text: p(`xmlns:id = "${NS}" id:part="2"`), expected: null },
  { name: 'does not take a namespace that differs in case, in the path or by a longer path', text: p(`xmlns:id="HTTP://www.aiim.org/pdfa/ns/id/" id:part="2"`), expected: null },
  { name: 'does not take the namespace without its closing slash', text: p(`xmlns:id="http://www.aiim.org/pdfa/ns/id" id:part="2"`), expected: null },
  { name: 'does not take the namespace with something after the slash', text: p(`xmlns:id="${NS}x" id:part="2"`), expected: null },
  { name: 'does not take a default namespace binding', text: p(`xmlns="${NS}" part="2"`), expected: null },
  { name: 'does not take a prefix that starts with a digit', text: p(`xmlns:1a="${NS}" 1a:part="2"`), expected: null },
  { name: 'does not take a prefix that starts with a non-ASCII letter', text: p(`xmlns:é="${NS}" é:part="2"`), expected: null },
  { name: 'no claim where the pattern reader took a prefix that starts with an underscore', text: p(`xmlns:_a="${NS}" _a:part="2"`), expected: null },
  { name: 'no claim where the pattern reader took a binding that follows other letters (the binding is not anchored)', text: p(`xxmlns:id="${NS}" id:part="2"`), expected: null },
  { name: 'is case sensitive in the prefix', text: p(`${bind('ID')} id:part="2"`), expected: null },
  { name: 'is case sensitive in the property name', text: p(`${bind('id')} id:Part="2"`), expected: null },
  { name: 'no claim where the pattern reader took the first prefix that has a part, in the order of binding', text: p(`${bind('b')} ${bind('a')} a:part="3" b:part="2"`), expected: null },
  { name: 'no claim where the pattern reader took the first prefix by binding, not by the place of its value in the text', text: p(`b:part="2" a:part="3" ${bind('a')} ${bind('b')}`), expected: null },
  { name: 'goes on to a later prefix when an earlier one has no part', text: p(`${bind('a')} ${bind('b')} b:part="2"`), expected: null },
  { name: 'goes on to a later prefix when an earlier one has no part but another property', text: p(`${bind('a')} ${bind('b')} a:conformance="A" b:part="2"`), expected: null },
  { name: 'gives no claim when the first prefix with a part has a bad part, although a later prefix is good', text: p(`${bind('a')} ${bind('b')} a:part="9" b:part="2"`), expected: null },
  { name: 'gives no claim when the first prefix with a part has a bad conformance, although a later prefix is good', text: p(`${bind('a')} ${bind('b')} a:part="1" a:conformance="Q" b:part="2" b:conformance="A"`), expected: null },
  { name: 'no claim where the pattern reader read a prefix of a later binding when the earlier ones are bound but have nothing', text: p(`${bind('a')} ${bind('b')} ${bind('c')} c:part="4"`), expected: null },
  { name: 'no claim where the pattern reader read the conformance of the prefix that decided, not another', text: p(`${bind('a')} ${bind('b')} a:part="1" b:conformance="F"`), expected: null },
  { name: 'counts a prefix that is bound again to the namespace later', text: p(`${bind('a')} xmlns:a="http://purl.org/dc/elements/1.1/" ${bind('a')} a:part="2"`), expected: null },
  { name: 'no claim where the pattern reader read fifty prefixes and takes the one that has a part', text: p(`${Array.from({ length: 50 }, (_, i) => bind(`p${i}`)).join(' ')} p49:part="4" p49:conformance="u"`), expected: null },

  // ---- how a prefix stands in a property name
  { name: 'no claim where the pattern reader read the first match in the text, also one that stands inside a longer name', text: p(`${bind('a')} xa:part="3"`), expected: null },
  { name: 'no claim where the pattern reader read a property that follows another name with a longer prefix (the attribute form is not anchored)', text: p(`${bind('a')} pdfa:part="2" pdfa:conformance="B"`), expected: null },
  { name: 'no claim where the pattern reader took the first match, which may stand inside a longer name, before the exact one', text: p(`${bind('a')} xa:part="5" a:part="2"`), expected: null },
  { name: 'no claim where the pattern reader took the exact name when it comes first', text: p(`${bind('a')} a:part="2" xa:part="5"`), expected: null },
  { name: 'anchors the element form on the less-than sign', text: p(`${bind('a')}<xa:part>3</xa:part>`), expected: null },
  { name: 'no claim where the pattern reader read the element form of the exact name', text: p(`${bind('a')}<xa:part>5</xa:part><a:part>3</a:part>`), expected: null },
  { name: 'no claim where the pattern reader read the property of a longer prefix of which the bound prefix is the end', text: p(`${bind('b')} ${bind('ab')} ab:part="2"`), expected: null },
  { name: 'lets the shorter prefix match inside the longer name when it is bound first', text: p(`${bind('b')} ${bind('ab')} ab:part="2" b:part="3"`), expected: null },
  { name: 'lets the longer prefix decide when it is bound first, with its own value', text: p(`${bind('ab')} ${bind('b')} b:part="3" ab:part="2"`), expected: null },
  { name: 'does not let a dot in a prefix stand for any character', text: p(`${bind('a.b')} axb:part="2"`), expected: null },
  { name: 'no claim where the pattern reader read a prefix that has a dot', text: p(`${bind('a.b')} a.b:part="2"`), expected: null },
  { name: 'does not let a dot in a prefix stand for any character in the element form', text: p(`${bind('a.b')}<axb:part>2</axb:part>`), expected: null },
  { name: 'no claim where the pattern reader read a prefix that has a dot, in the element form', text: p(`${bind('a.b')}<a.b:part>2</a.b:part>`), expected: null },
  { name: 'no claim where the pattern reader read a prefix that has a dash', text: p(`${bind('a-b')} a-b:part="3"`), expected: null },
  { name: 'no claim where the pattern reader read a prefix that has a dash, in the element form', text: p(`${bind('a-b')}<a-b:part>3</a-b:part>`), expected: null },
  { name: 'does not take a name that stops at the dash for a prefix with a dash', text: p(`${bind('a-b')} a:part="3"`), expected: null },
  { name: 'lets a prefix match after a dash in a longer name', text: p(`${bind('b')} a-b:part="3"`), expected: null },
  { name: 'lets a prefix match after a dot in a longer name', text: p(`${bind('b')} a.b:part="3"`), expected: null },
  { name: 'lets a prefix match after a colon in a longer name', text: p(`${bind('b')} a:b:part="3"`), expected: null },
  { name: 'no claim where the pattern reader read a prefix of a name that has digits and an underscore', text: p(`${bind('p_1')} p_1:part="1"`), expected: null },

  // ---- non-ASCII characters in a name, right before the colon
  { name: 'does not take a non-ASCII letter before the colon for the ASCII letter it resembles', text: p(`${bind('a')} ${bind('ba')} bâ:part="1"`), expected: null },
  { name: 'does not take a non-ASCII letter before the colon for the ASCII letter it resembles (second letter)', text: p(`${bind('ab')} ${bind('cb')} aš:part="2" aš:conformance="b"`), expected: null },
  { name: 'does not take a non-ASCII letter before the colon of an element for the ASCII letter it resembles', text: p(`${bind('a')} ${bind('ba')}<bâ:part>1</bâ:part>`), expected: null },
  { name: 'does not take a letter beyond Latin-1 whose low bits match for the ASCII letter', text: p(`${bind('a')} ${bind('ba')} b\u0161:part="1" b\u2161:part="1"`), expected: null },
  { name: 'does not take a surrogate pair before the colon for a letter', text: p(`${bind('a')} ${bind('ba')} b\u{1F600}:part="1"`), expected: null },
  { name: 'no claim where the pattern reader read a prefix that follows a non-ASCII letter, as the attribute form is not anchored', text: p(`${bind('a')} â:part="3" x\u00e2a:part="2"`), expected: null },
  { name: 'no claim where the pattern reader read the exact prefix after a non-ASCII name that stands before it', text: p(`${bind('ba')} bâ:part="1" ba:part="2"`), expected: null },

  // ---- white space and the ends of a value
  { name: 'drops white space before and after an attribute value', text: p(`${bind('id')} id:part="  2  " id:conformance=" \n b\t"`), expected: null },
  { name: 'no claim where the pattern reader accepted white space around the equals sign of a property', text: p(`${bind('id')} id:part \n = \t "2"`), expected: null },
  { name: 'no claim where the pattern reader accepted a single quote on a property', text: p(`${bind('id')} id:part='2'`), expected: null },
  { name: 'no claim where the pattern reader accepted different quotes at the two ends of a value', text: p(`${bind('id')} id:part="2'`), expected: null },
  { name: 'keeps white space inside a value, so that it is not a part', text: p(`${bind('id')} id:part="2 3"`), expected: null },
  { name: 'drops white space before and after an element value', text: p(`${bind('id')}<id:part>\n  2 \t</id:part><id:conformance>  a  </id:conformance>`), expected: null },
  { name: 'does not take an element start tag that has white space before its end', text: p(`${bind('id')}<id:part >2</id:part>`), expected: null },
  { name: 'does not take an element whose end tag has white space', text: p(`${bind('id')}<id:part>2</id:part >`), expected: null },
  { name: 'does not take an element whose end tag names another prefix', text: p(`${bind('id')}<id:part>2</x:part>`), expected: null },
  { name: 'no claim where the pattern reader read Unicode white space around an attribute value', text: p(`${bind('id')} id:part=" 2 " id:conformance="﻿u　"`), expected: null },
  { name: 'no claim where the pattern reader read Unicode white space around the equals sign of a property', text: p(`${bind('id')} id:part = "2"`), expected: null },
  { name: 'no claim where the pattern reader read Unicode white space around an element value', text: p(`${bind('id')}<id:part> 2 </id:part>`), expected: null },
  { name: 'does not read a zero width space as white space', text: p(`${bind('id')} id:part="​2"`), expected: null },
  { name: 'does not read a next-line character as white space', text: p(`${bind('id')} id:part="\u00852"`), expected: null },
  { name: 'no claim where the pattern reader read a long white space run before a value', text: p(`${bind('id')} id:part="${spaces(50)}2"`), expected: null },
  { name: 'no claim where the pattern reader read a long white space run after a value', text: p(`${bind('id')} id:part="2${spaces(50)}"`), expected: null },
  { name: 'no claim where the pattern reader read a long white space run inside a value, so that it is not a part', text: p(`${bind('id')} id:part="2${spaces(50)}3"`), expected: null },
  { name: 'no claim where the pattern reader read a long white space run around an element value', text: p(`${bind('id')}<id:part>${spaces(50)}2${spaces(50)}</id:part>`), expected: null },
  { name: 'no claim where the pattern reader read a long white space run around the equals sign', text: p(`${bind('id')} id:part${spaces(50)}=${spaces(50)}"2"`), expected: null },
  { name: 'no claim where the pattern reader read a value of white space only as an empty part', text: p(`${bind('id')} id:part="${spaces(50)}"`), expected: null },
  { name: 'no claim where the pattern reader read an element value of white space only as an empty part', text: p(`${bind('id')}<id:part>${spaces(50)}</id:part>`), expected: null },
  { name: 'has no match for an attribute value that is not closed before a less-than sign, and reads the element form', text: p(`${bind('id')} id:part="${spaces(50)}<id:part>3</id:part>`), expected: null },
  { name: 'has no claim for an unterminated attribute value that holds white space', text: p(`${bind('id')} id:part="${spaces(50)}`), expected: null },
  { name: 'has no claim for an unterminated attribute value that a less-than sign ends', text: p(`${bind('id')} id:part="2${spaces(50)}<`), expected: null },
  { name: 'has no claim for an unterminated element that holds white space', text: p(`${bind('id')}<id:part>${spaces(50)}`), expected: null },
  { name: 'has no claim for an element whose value holds a less-than sign', text: p(`${bind('id')}<id:part>2<x/></id:part>`), expected: null },
  { name: 'goes on past an unclosed element to a later one that is closed', text: p(`${bind('id')}<id:part>2<x/></id:part><id:part>${spaces(50)}1${spaces(50)}</id:part>`), expected: null },
  { name: 'goes on past an attribute that is not closed before a less-than sign to a later one', text: p(`${bind('id')} id:part="2<x/> id:part='3'`), expected: null },
  { name: 'ends an attribute value at the first quote of either kind', text: p(`${bind('id')} id:part="a'b"`), expected: null },
  { name: 'no claim where the pattern reader read the value up to a quote that belongs to the next attribute', text: p(`${bind('id')} id:part="2 id:conformance="B"`), expected: null },
  { name: 'no claim where the pattern reader read a less-than sign or a quote in an element value as part of it', text: p(`${bind('id')}<id:part>2"</id:part>`), expected: null },
  { name: 'no claim where the pattern reader read a greater-than sign in an attribute value as part of it', text: p(`${bind('id')} id:part="2>"`), expected: null },
  { name: 'no claim where the pattern reader read a greater-than sign in an element value as part of it', text: p(`${bind('id')}<id:part>1>2</id:part>`), expected: null },
  { name: 'has no claim for a part with a bad value even when an element later gives a good one', text: p(`${bind('id')} id:part="7"<id:part>2</id:part>`), expected: null },
  { name: 'no claim where the pattern reader read a conformance of the element form when the attribute form is not closed', text: p(`${bind('id')} id:part="2" id:conformance="${spaces(20)}<id:conformance>f</id:conformance>`), expected: null },
  { name: 'no claim where the pattern reader read the conformance of another prefix name that ends with the prefix', text: p(`${bind('id')} id:part="1" pdfid:conformance="B"`), expected: null },
  { name: 'no claim where the pattern reader read text around the properties, such as comments and other fields', text: p(`<!-- id:part="4" -->${bind('id')} dc:title="x" id:part="2"`), expected: null },
];

const fileOf = (text: string): Uint8Array => claimFile(text);

describe('the PDF/A claim of an XMP packet, shape by shape', () => {
  for (const pin of PINS) {
    it(`${pin.name}`, async () => {
      expect((await inspect(fileOf(pin.text))).pdfa).toEqual(pin.expected);
    });
  }

  it('has as many pins as the table has, each with its own name', () => {
    expect(new Set(PINS.map((x) => x.name)).size).toBe(PINS.length);
  });
});

describe('a packet that is not UTF-8 text of the claim', () => {
  it('has no claim in a file without a metadata stream', async () => {
    const bytes = claimFile('');
    expect((await inspect(bytes)).pdfa).toBeNull();
  });

  it('gives no claim for text with multi-byte characters inside a description', async () => {
    const text = p(`${bind('id')} dc:title="日本語 ✓" id:part="2" id:conformance="B"`);
    expect((await inspect(claimFile(text))).pdfa).toBeNull();
  });

  it('reads the claim from a packet in UTF-8 that holds multi-byte characters elsewhere', async () => {
    const text = packet('<dc:title>日本語 ✓</dc:title>', ` xmlns:dc="http://purl.org/dc/elements/1.1/" ${bind('id')} id:part="2" id:conformance="B"`);
    expect((await inspect(claimFile(text))).pdfa).toEqual(claim(2, 'B'));
  });
});
