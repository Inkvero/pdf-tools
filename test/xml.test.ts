// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The well-formedness check of embedded XML files: a table of well-formed and malformed documents, documents
// with a DOCTYPE (entities are never expanded), very deep and very large documents, encodings, and a seeded
// differential fuzz against saxes, a strict non-validating parser: whatever saxes rejects is rejected here too.

import { SaxesParser } from 'saxes';
import { open, type EmbeddedFile, type OpenOptions } from '../src/index.ts';
import { attachmentDoc, type Attachment } from './support/attachments.ts';
import { expectCode } from './support/tools.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

type Check = EmbeddedFile['xml'];

const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'));
const utf16 = (s: string, order: 'be' | 'le'): Uint8Array => {
  const le = Buffer.from(s, 'utf16le');
  if (order === 'be') le.swap16();
  return new Uint8Array(Buffer.concat([Buffer.from(order === 'be' ? [0xfe, 0xff] : [0xff, 0xfe]), le]));
};

/** The XML checks of documents, each embedded as a file of `mediaType`, all in one PDF. */
async function checks(docs: (string | Uint8Array)[], mediaType: string | null = 'text/xml', more: Partial<Attachment> = {}, options?: OpenOptions): Promise<Check[]> {
  const attachments = docs.map((d, i) => ({ name: `f${i}.xml`, content: typeof d === 'string' ? utf8(d) : d, mediaType, ...more }));
  const pdf = await open(attachmentDoc({ attachments }), options);
  return pdf.readEmbeddedFiles().files.map((f) => f.xml);
}
const check = async (doc: string | Uint8Array, mediaType: string | null = 'text/xml'): Promise<Check> => (await checks([doc], mediaType))[0];

const ok = (name: string, namespace: string | null = null): Check => ({ wellFormed: true, doctype: false, root: { name, namespace } });
const BAD: Check = { wellFormed: false, doctype: false, root: null };
const DOCTYPE: Check = { wellFormed: false, doctype: true, root: null };

const WELL_FORMED: [string, string | Uint8Array, Check][] = [
  ['an empty element', '<a/>', ok('a')],
  ['an XML declaration', '<?xml version="1.0"?><a/>', ok('a')],
  ['a full declaration', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<a/>\n', ok('a')],
  ['a declaration in single quotes, lower-case encoding', "<?xml version='1.0' encoding='utf-8'?><a></a>", ok('a')],
  ['comments and processing instructions everywhere', '<!-- c --><?pi data?>\n<a><!--x--><?p?></a><!-- end -->\n<?q?>', ok('a')],
  ['CDATA with markup characters', '<a><![CDATA[<b>&]]]]></a>', ok('a')],
  ['attributes with references', `<a x="1" y='2' z="&lt;&amp;&#65;&#x42;&quot;&apos;&gt;"/>`, ok('a')],
  ['a prefixed root', '<inv:Invoice xmlns:inv="urn:example:invoice"><inv:Line/></inv:Invoice>', ok('Invoice', 'urn:example:invoice')],
  ['a default namespace', '<a xmlns="urn:example:y"><b/></a>', ok('a', 'urn:example:y')],
  ['an empty default namespace', '<a xmlns=""/>', ok('a')],
  ['the xml prefix', '<a xml:lang="de">x</a>', ok('a')],
  ['non-ASCII text and attribute values', '<cafe ete="ü">ß – 😀</cafe>', ok('cafe')],
  ['a byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from('<a/>')]), ok('a')],
  ['an encoding declared in capitals', '<?xml version="1.0" encoding="UTF-8"?><a/>', ok('a')],
  ['prefixes bound on inner elements', '<a xmlns:p="urn:p"><b xmlns:q="urn:q"><p:c q:d="1"/></b></a>', ok('a')],
  ['a namespace with a percent escape and a fragment', '<a xmlns="http://example.com/a%20b#c"/>', ok('a', 'http://example.com/a%20b#c')],
  ['a namespace name of 2 048 bytes', `<a xmlns="urn:${'x'.repeat(2044)}"/>`, ok('a', `urn:${'x'.repeat(2044)}`)],
  ['names of 1 024 bytes', `<${'a'.repeat(1024)} ${'b'.repeat(1024)}="1"/>`, ok('a'.repeat(1024))],
  ['200 levels of nesting', `${'<a>'.repeat(200)}${'</a>'.repeat(200)}`, ok('a')],
  ['1 024 attributes on one element', `<a ${Array.from({ length: 1024 }, (_, i) => `b${i}="1"`).join(' ')}/>`, ok('a')],
  ['an xml:id that is a name', '<a xml:id="a1"/>', ok('a')],
  ['a processing instruction target of 1 024 bytes', `<?${'p'.repeat(1024)} x?><a/>`, ok('a')],
  ['a character reference with leading zeros', '<a>&#000000065;</a>', ok('a')],
  ['a character reference of 64 characters as written', `<a>&#${'0'.repeat(61)}65;</a>`, ok('a')],
  ['an XML declaration of 256 characters', `<?xml version="1.0"${' '.repeat(256 - 21)}?><a/>`, ok('a')],
  ['a character outside the BMP across the boundary of a check step', `<a>${'x'.repeat(65_536 - 4)}\u{1F600}</a>`, ok('a')],
  ['the xml prefix on an inner attribute', '<a><b xml:lang="de"/></a>', ok('a')],
  [']] and > in text', '<a>]] > ] ]></a>'.replace(']]>', ']] >'), ok('a')],
  ['character references beyond the BMP', '<a>&#x1F600;&#128512;</a>', ok('a')],
  ['nested elements with text', '<a>t<b>u<c/>v</b>w</a>', ok('a')],
  ['whitespace inside tags', '<a  x = "1"\n\ty="2" ></a >', ok('a')],
  ['a UTF-8 byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('<?xml version="1.0" encoding="UTF-8"?><a/>')]), ok('a')],

  ['a DOCTYPE inside a comment is text', '<!-- <!DOCTYPE a> --><a/>', ok('a')],
  ['character references at the edges of every range of characters', '<a b="&#9;&#32;">&#9;&#10;&#13;&#32;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;&#1114111;</a>', ok('a')],
  // Checked in steps of 2^20 code units: no step ends between the two halves of a pair.
  ['1.1 million characters U+10000, over three steps', `<r>${'\u{10000}'.repeat(1_100_000)}</r>`, ok('r')],
  ['600 000 characters U+10FFFF, over two steps', `<r>${'\u{10FFFF}'.repeat(600_000)}</r>`, ok('r')],
  ['a pair that starts right where a step ends', `<r>${'a'.repeat(2 ** 20 - 3)}${'\u{10000}'.repeat(10)}</r>`, ok('r')],
];

const MALFORMED: [string, string | Uint8Array, Check][] = [
  ['nothing', '', BAD],
  ['only whitespace', ' \n', BAD],
  ['text only', 'invoice', BAD],
  ['an element not closed', '<a>', BAD],
  ['mismatched tags', '<a></b>', BAD],
  ['crossed tags', '<a><b></a></b>', BAD],
  ['two roots', '<a/><b/>', BAD],
  ['text after the root', '<a/>text', BAD],
  ['a reference after the root', '<a/>&amp;', BAD],
  ['text before the root', 'x<a/>', BAD],
  ['a repeated attribute', '<a x="1" x="2"/>', BAD],
  ['an unquoted attribute', '<a x=1/>', BAD],
  ['an attribute without a value', '<a x/>', BAD],
  ['attributes without space between them', '<a x="1"y="2"/>', BAD],
  ['< in an attribute value', '<a x="<"/>', BAD],
  ['an undeclared entity', '<a>&foo;</a>', BAD],
  ['a bare &', '<a>&</a>', BAD],
  ['& without ;', '<a>&amp</a>', BAD],
  ['a character reference to NUL', '<a>&#0;</a>', BAD],
  ['a character reference to a surrogate', '<a>&#xD800;</a>', BAD],
  ['a character reference past Unicode', '<a>&#x110000;</a>', BAD],
  ['an empty character reference', '<a>&#;</a>', BAD],
  ['an empty hex character reference', '<a>&#x;</a>', BAD],
  ['a huge character reference', `<a>&#${'9'.repeat(400)};</a>`, BAD],
  [']]> in text', '<a>]]></a>', BAD],
  ['-- in a comment', '<a><!-- a -- b --></a>', BAD],
  ['a comment ending in --->', '<a><!-- a ---></a>', BAD],
  ['a comment not closed', '<a/><!-- x', BAD],
  ['CDATA not closed', '<a><![CDATA[x</a>', BAD],
  ['CDATA outside the root', '<![CDATA[x]]><a/>', BAD],
  ['XML 1.1', '<?xml version="1.1"?><a/>', BAD],
  ['a declaration without a version', '<?xml encoding="UTF-8"?><a/>', BAD],
  ['a declaration with entries out of order', '<?xml encoding="UTF-8" version="1.0"?><a/>', BAD],
  ['a declared encoding this check does not read', '<?xml version="1.0" encoding="ISO-8859-1"?><a/>', BAD],
  ['UTF-16 declared, UTF-8 bytes', '<?xml version="1.0" encoding="UTF-16"?><a/>', BAD],
  ['UTF-8 declared, UTF-16 bytes', utf16('<?xml version="1.0" encoding="UTF-8"?><a/>', 'be'), BAD],
  ['a declaration after whitespace', ' <?xml version="1.0"?><a/>', BAD],
  ['a declaration after the root', '<a/><?xml version="1.0"?>', BAD],
  ['a processing instruction named XML', '<a><?XML x?></a>', BAD],
  ['a processing instruction without a target', '<a><? x?></a>', BAD],
  ['invalid UTF-8', new Uint8Array([0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e]), BAD],
  ['an overlong UTF-8 sequence', new Uint8Array([0x3c, 0x61, 0x3e, 0xc0, 0xbc, 0x3c, 0x2f, 0x61, 0x3e]), BAD],
  ['UTF-16 without a byte order mark', utf16('<a/>', 'be').subarray(2), BAD],
  ['UTF-16 with an odd number of bytes', new Uint8Array([...utf16('<a/>', 'be'), 0x00]), BAD],
  ['a control character', '<a>\u0001</a>', BAD],
  ['a NUL in text', '<a>\u0000</a>', BAD],
  ['U+FFFE', '<a>\ufffe</a>', BAD],
  ['a name starting with a digit', '<1a/>', BAD],
  ['a name starting with -', '<-a/>', BAD],
  ['space after <', '< a/>', BAD],
  ['an unbound prefix on the root', '<p:a/>', BAD],
  ['a root name with two colons', '<a:b:c xmlns:a="urn:x"/>', BAD],
  ['a root bound to the xmlns prefix', '<xmlns:a/>', BAD],
  ['an end tag with attributes', '<a></a x="1">', BAD],
  ['bytes before the root whose third byte is BF', new Uint8Array([0x61, 0x62, 0xbf, ...Buffer.from('<r/>')]), BAD],
  ['a character U+F000 before the root', new Uint8Array([0xef, 0x80, 0x80, ...Buffer.from('<r/>')]), BAD],
  // The subset read: UTF-8 only, names in ASCII, namespaces on every element.
  ['UTF-16BE with a byte order mark (outside the subset read)', utf16('<?xml version="1.0" encoding="UTF-16"?><a>é</a>', 'be'), BAD],
  ['UTF-16LE with a byte order mark (outside the subset read)', utf16('<a>é</a>', 'le'), BAD],
  ['two byte order marks', new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, ...Buffer.from('<a/>')]), BAD],
  ['an element name outside ASCII', '<café/>', BAD],
  ['an attribute name outside ASCII', '<a été="1"/>', BAD],
  ['a name with a character of the fifth edition only', '<a\u0d7a/>', BAD],
  ['a name part that starts with U+00B7', '<p:\u00b7r xmlns:p="urn:p"/>', BAD],
  ['a root local name that starts with a digit', '<p:1r xmlns:p="urn:p"/>', BAD],
  ['an unbound prefix on an inner element', '<a><p:b/></a>', BAD],
  ['an unbound prefix on an inner attribute', '<a><b p:c="1"/></a>', BAD],
  ['two attributes with one expanded name on an inner element', '<a xmlns:p="urn:x" xmlns:q="urn:x"><b p:c="1" q:c="2"/></a>', BAD],
  ['a prefix bound to no namespace', '<a><b xmlns:p=""/></a>', BAD],
  ['a namespace that is not a URI in ASCII', '<a xmlns:p="é"/>', BAD],
  ['a namespace with a line feed', '<a xmlns:p="a&#10;b"/>', BAD],
  ['a namespace with white space', '<p:a xmlns:p="urn:a\tb\r\nc"/>', BAD],
  ['a namespace with a character reference to a tab', '<a xmlns="urn:a&#9;b"/>', BAD],
  ['a namespace with a bad percent escape', '<a xmlns="urn:%zz"/>', BAD],
  ['a namespace with a percent escape of one hex digit', '<a xmlns="urn:%4"/>', BAD],
  ['a character reference of 65 characters as written', `<a>&#${'0'.repeat(62)}65;</a>`, BAD],
  ['an XML declaration of 257 characters', `<?xml version="1.0"${' '.repeat(257 - 21)}?><a/>`, BAD],
  ['a namespace with a space', '<a xmlns="urn:a b"/>', BAD],
  ['a processing instruction target of 1 025 bytes', `<?${'p'.repeat(1025)} x?><a/>`, BAD],
  ['a namespace with a character RFC 3986 does not allow', '<a xmlns="urn:[x]"/>', BAD],
  ['a namespace with an empty scheme', '<a xmlns:p=":x"/>', BAD],
  ['a namespace with a reference', '<a xmlns="urn:&#x41;"/>', BAD],
  ['a namespace with references', '<a xmlns="urn:&#x61;&amp;b"/>', BAD],
  ['a namespace name of 2 049 bytes', `<a xmlns="urn:${'x'.repeat(2045)}"/>`, BAD],
  ['an element name of 1 025 bytes', `<${'a'.repeat(1025)}/>`, BAD],
  ['an attribute name of 1 025 bytes', `<a ${'b'.repeat(1025)}="1"/>`, BAD],
  ['201 levels of nesting', `${'<a>'.repeat(201)}${'</a>'.repeat(201)}`, BAD],
  ['1 025 attributes on one element', `<a ${Array.from({ length: 1025 }, (_, i) => `b${i}="1"`).join(' ')}/>`, BAD],
  ['an xml:id that is not a name', '<a xml:id="1"/>', BAD],
  ['an xml:id with a colon', '<a xml:id="p:a"/>', BAD],
  ['a prefix used after the element that bound it has ended', '<r><a xmlns:p="urn:p"></a><p:b/></r>', BAD],
  ['a prefix used after the empty element that bound it', '<r><a xmlns:p="urn:p"/><p:b/></r>', BAD],
  ['a processing instruction target with a colon', '<?a:b x?><r/>', BAD],
  ['the xml prefix bound to another namespace', '<a xmlns:xml="urn:x"/>', BAD],
  ['the xmlns namespace bound', '<a xmlns:p="http://www.w3.org/2000/xmlns/"/>', BAD],
  ['a processing instruction target outside ASCII', '<a><?pé x?></a>', BAD],
];

const DOCTYPES: [string, string][] = [
  ['an external entity (XXE)', '<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'],
  [
    'entity expansion (billion laughs)',
    `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol">${Array.from({ length: 9 }, (_, i) => `<!ENTITY lol${i + 1} "${`&lol${i === 0 ? '' : i};`.repeat(10)}">`).join('')}]><lolz>&lol9;</lolz>`,
  ],
  ['an external DTD', '<!DOCTYPE a SYSTEM "http://example.invalid/a.dtd"><a/>'],
  ['a plain DOCTYPE', '<!DOCTYPE a><a/>'],
  ['a DOCTYPE after a comment', '<!-- x --><!DOCTYPE a []><a/>'],
];

describe('the XML check: well-formed documents', () => {
  it.each(WELL_FORMED)('%s', async (_name, doc, expected) => {
    expect(await check(doc)).toEqual(expected);
  });
});

describe('the XML check: malformed documents', () => {
  it.each(MALFORMED)('%s', async (_name, doc, expected) => {
    expect(await check(doc)).toEqual(expected);
  });
});

describe('the XML check: documents with a DOCTYPE are never well-formed, and nothing is expanded', () => {
  it.each(DOCTYPES)('%s', async (_name, doc) => {
    expect(await check(doc)).toEqual(DOCTYPE);
  });
});

describe('which files are checked', () => {
  const doc = '<a/>';
  it('text/xml, application/xml and +xml types, in any case', async () => {
    for (const type of ['text/xml', 'application/xml', 'application/vnd.example+xml', 'Text/XML', 'image/svg+xml']) {
      expect(await check(doc, type), type).toEqual(ok('a'));
    }
  });

  it('other types and no type are not checked', async () => {
    for (const type of ['application/octet-stream', 'text/plain', 'application/xml-dtd', 'text/xmlx', null]) {
      expect(await check(doc, type), String(type)).toBeNull();
    }
  });

  it('a file that is not decoded is not checked', async () => {
    const [x] = await checks(['<a/>'], 'text/xml', { raw: new Uint8Array([1, 2, 3]) });
    expect(x).toBeNull();
  });

  it('the check is the same whether the data is compressed or not', async () => {
    expect(await checks(['<a/>', '<a>'], 'text/xml', { plain: true })).toEqual(await checks(['<a/>', '<a>'], 'text/xml'));
  });
});

describe('the XML check, bounded', () => {
  it('100 000 levels of nesting: outside the subset read, refused at once', async () => {
    const deep = `${'<a>'.repeat(100_000)}${'</a>'.repeat(100_000)}`;
    expect(await check(deep)).toEqual(BAD);
    expect(await check(`${'<a>'.repeat(100_000)}${'</a>'.repeat(99_999)}`)).toEqual(BAD);
  });

  it('a flat document of 19 MB within the default time limit', async () => {
    const item = '<item id="1" kind="x">text &amp; more</item>\n';
    const doc = `<?xml version="1.0"?><list xmlns="urn:example:list">${item.repeat(Math.floor(19_000_000 / item.length))}</list>`;
    const before = sample();
    const started = performance.now();
    expect(await check(doc)).toEqual(ok('list', 'urn:example:list'));
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(allowance(10_000, slowdown([...before, ...sample()]), 30_000));
  });

  /** Six documents of 18 MB, each quick to decompress and slow to check: made before the clock starts. */
  const slow = (): Uint8Array => {
    const doc = utf8(`<a>${'<b x="1">t</b>'.repeat(1_200_000)}</a>`);
    return attachmentDoc({ attachments: Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.xml`, content: doc })) });
  };

  it('a timeout while XML is checked is a TIMEOUT', async () => {
    const bytes = slow();
    await expectCode(open(bytes, { limits: { timeoutMs: 300, maxInflateBytes: 1e9 } }), 'TIMEOUT');
  });

  it('an abort while XML is checked is ABORTED', async () => {
    const bytes = slow();
    await expectCode(open(bytes, { limits: { timeoutMs: 60_000, maxInflateBytes: 1e9 }, signal: AbortSignal.timeout(300) }), 'ABORTED');
  });
});

// ---- against saxes --------------------------------------------------------------------------------------

/** Whether saxes (strict, non-validating, namespaces not checked) reads the document without an error. */
function saxesAccepts(text: string): boolean {
  const parser = new SaxesParser({ xmlns: false });
  let accepted = true;
  parser.on('error', () => {
    accepted = false;
  });
  try {
    parser.write(text).close();
  } catch {
    accepted = false;
  }
  return accepted;
}

/** The root element as saxes with namespaces reports it, when saxes reads the document without an error. */
function saxesRoot(text: string): { name: string; namespace: string | null } | null {
  const parser = new SaxesParser({ xmlns: true });
  let root: { name: string; namespace: string | null } | null = null;
  let accepted = true;
  parser.on('error', () => {
    accepted = false;
  });
  parser.on('opentag', (tag) => {
    root ??= { name: tag.local ?? tag.name, namespace: tag.uri || null };
  });
  try {
    parser.write(text).close();
  } catch {
    accepted = false;
  }
  return accepted ? root : null;
}

/**
 * Where this check is stricter than saxes, by design: a DOCTYPE, an XML version other than 1.0, a declared
 * encoding other than UTF-8 for UTF-8 bytes, and the namespace of the root (an unbound prefix, a name that is
 * not a qualified name).
 */
/** An attribute value with its references decoded. */
const unref = (v: string): string =>
  v.replace(/&#x([0-9a-fA-F]+);|&#([0-9]+);|&(lt|gt|amp|quot|apos);/g, (_m, h: string, d: string, e: string) =>
    h ? String.fromCodePoint(Number.parseInt(h, 16)) : d ? String.fromCodePoint(Number(d)) : ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[e]);

function stricterByDesign(text: string): boolean {
  if (/<!DOCTYPE/.test(text)) return true;
  const decl = /^<\?xml\s[^]*?\?>/.exec(text)?.[0] ?? '';
  if (/version\s*=\s*["'](?!1\.0["'])/.test(decl)) return true;
  if (/encoding\s*=\s*["'](?!utf-8["'])/i.test(decl)) return true;
  // The subset read: names in ASCII, and namespaces checked on every element (saxes, here without namespaces,
  // takes any name and any prefix).
  const markup = text.replace(/<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>/g, '');
  const names = [...markup.matchAll(/<\??\/?([^ \t\r\n/>?]+)/g), ...markup.matchAll(/<[^>]*?[ \t\r\n]([^ \t\r\n=<>"']+)[ \t\r\n]*=/g)].map((m) => m[1]);
  if (names.some((n) => !/^[A-Za-z_][A-Za-z0-9._-]*$/.test(n))) return true;
  // Limits: references and the declaration in characters as written.
  if (/&[^;&]{65,};/.test(text) || decl.length > 256) return true;
  // Limits: depth, name length, attributes per element; xml:id a name; namespace names without references.
  let depth = 0;
  for (const m of markup.matchAll(/<(\/?)[^!?][^>]*?(\/?)>/g)) {
    if (m[1]) depth -= 1;
    else if (!m[2]) depth += 1;
    if (depth > 200) return true;
  }
  if (names.some((n) => n.length > 1024)) return true;
  if ([...markup.matchAll(/<[^>]*>/g)].some((t) => (t[0].match(/=/g) ?? []).length > 1024)) return true;
  if ([...markup.matchAll(/xml:id[ \t\r\n]*=[ \t\r\n]*("([^"]*)"|'([^']*)')/g)].some((m) => !/^[A-Za-z_][A-Za-z0-9._-]*$/.test(m[2] ?? m[3]))) return true;
  if ([...markup.matchAll(/xmlns(?::[^ \t\r\n=]*)?[ \t\r\n]*=[ \t\r\n]*("([^"]*)"|'([^']*)')/g)].some((m) => (m[2] ?? m[3]).includes('&') || (m[2] ?? m[3]).length > 2048 || /[[\]]/.test(m[2] ?? m[3]) || (m[2] ?? m[3]).startsWith(':'))) return true;
  // Namespace names: URI references in ASCII only.
  if ([...markup.matchAll(/xmlns(?::[^ \t\r\n=]*)?[ \t\r\n]*=[ \t\r\n]*("([^"]*)"|'([^']*)')/g)].some((m) => !/^(?:[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=]|%[0-9A-Fa-f]{2})*$/.test(unref(m[2] ?? m[3])))) return true;
  const rootTag = /<([^\s/>!?]+)([^>]*)>/.exec(text.replace(/<!--[^]*?-->|<\?[^]*?\?>/g, ''));
  if ((rootTag?.[1] ?? '').includes(':')) return true;
  // A root namespace with white space around it (once references are decoded), which readers report differently.
  const spaced = (v: string): boolean => /^\s|\s$/.test(v.replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (_m, n: string) => String.fromCodePoint(n.startsWith('x') ? Number.parseInt(n.slice(1), 16) : Number(n))));
  return [...(rootTag?.[2] ?? '').matchAll(/xmlns(?::[^\s=]+)?\s*=\s*("([^"]*)"|'([^']*)')/g)].some((m) => spaced(m[2] ?? m[3]));
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = Number(process.env.FUZZ_SEED ?? 20261203);
const CASES = Number(process.env.FUZZ_CASES ?? 3000);

/** Pieces of XML, well-formed and not, that the generator puts together. */
const PIECES = [
  '<a>', '</a>', '<b x="1">', '</b>', '<c/>', '<p:d xmlns:p="urn:x">', '</p:d>', 'text', ' ', '\n', '&amp;', '&lt;', '&#65;', '&#x10FFFF;', '&#xFFFE;',
  '&bogus;', '&', '<', '>', ']]>', '<![CDATA[', ']]>', '<!--', '-->', '--', '<?pi x?>', '<?xml version="1.0"?>', '<!DOCTYPE a>', 'é', '😀', '\u0001',
  'xmlns="urn:&#x61;"', 'xmlns:p="a&amp;\tb"', ' xmlns="u\r\nv"', '<e a="1" a="2"/>', "<f g='h'/>", '<g h="<"/>', '"', "'", '=', '/', '<1/>', '<:a/>', '<a:b/>', '\ufeff', '\r\n', '<h xmlns="urn:y">', '</h>',
];
const SEEDS = ['<a/>', '<?xml version="1.0" encoding="UTF-8"?>\n<a x="1"><b>t</b><!-- c --><![CDATA[d]]></a>\n', '<r xmlns="urn:r"><s y="&amp;">&#x41;</s></r>'];

function generate(r: () => number): string {
  const pick = <T>(l: readonly T[]): T => l[Math.floor(r() * l.length)];
  if (r() < 0.5) {
    // Put pieces together.
    let s = '';
    const n = 1 + Math.floor(r() * 12);
    for (let i = 0; i < n; i += 1) s += pick(PIECES);
    return s;
  }
  // Mutate a well-formed document: insert, delete or repeat a piece.
  let s = pick(SEEDS);
  const rounds = 1 + Math.floor(r() * 3);
  for (let k = 0; k < rounds; k += 1) {
    const at = Math.floor(r() * (s.length + 1));
    const op = r();
    if (op < 0.5) s = s.slice(0, at) + pick(PIECES) + s.slice(at);
    else if (op < 0.8) s = s.slice(0, at) + s.slice(at + 1 + Math.floor(r() * 4));
    else s = s.slice(0, at) + s.slice(at, at + 6) + s.slice(at);
  }
  return s;
}

describe('the XML check against saxes', () => {
  it('the tables: saxes reads every well-formed document, and every document saxes rejects is malformed here', () => {
    for (const [name, doc, expected] of [...WELL_FORMED, ...MALFORMED, ...DOCTYPES.map(([n, d]) => [n, d, DOCTYPE] as const)]) {
      if (typeof doc !== 'string') continue;
      const theirs = saxesAccepts(doc);
      if (expected!.wellFormed) expect(theirs, name).toBe(true);
      if (!theirs) expect(expected!.wellFormed, name).toBe(false);
      if (theirs && !expected!.wellFormed) expect(stricterByDesign(doc), `only this check rejects: ${name}`).toBe(true);
    }
  });

  it(`${CASES} generated documents (seed ${SEED}): never more lenient than saxes; stricter only by design`, async () => {
    const r = rng(SEED);
    const docs = Array.from({ length: CASES }, () => generate(r));
    const ours: Check[] = [];
    // Many documents per PDF, so the test runs quickly.
    for (let i = 0; i < docs.length; i += 100) ours.push(...(await checks(docs.slice(i, i + 100), 'text/xml', { plain: true })));
    let accepted = 0;
    let rejected = 0;
    for (const [i, generated] of docs.entries()) {
      // The text as the embedded bytes hold it (a lone surrogate the generator cut becomes U+FFFD in UTF-8).
      const doc = Buffer.from(generated, 'utf8').toString('utf8');
      const theirs = saxesAccepts(doc);
      const mine = ours[i];
      expect(mine, JSON.stringify(doc)).not.toBeNull();
      const named = saxesRoot(doc);
      if (named && mine!.wellFormed) expect(mine!.root, `root of ${JSON.stringify(doc)}`).toEqual(named);
      if (!theirs) {
        rejected += 1;
        expect(mine!.wellFormed, `saxes rejects ${JSON.stringify(doc)}`).toBe(false);
      } else {
        accepted += 1;
        if (!mine!.wellFormed) expect(stricterByDesign(doc), `only this check rejects ${JSON.stringify(doc)}`).toBe(true);
      }
    }
    // Both kinds are well represented.
    expect(accepted).toBeGreaterThan(CASES / 40);
    expect(rejected).toBeGreaterThan(CASES / 4);
  }, 120_000);
});
