// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// `uriOther`: link addresses outside the ordinary form (http://, https:// or mailto:, bytes 0x21 to 0x7E, at most
// 2,048 bytes, a string read directly or through one reference). `uri` still counts every URI action.

import { inspect } from '../src/index.ts';
import { appendUpdate, doc } from './support/build.ts';
import { expectActive } from './support/kinds.ts';

const link = (action: string): string => `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /A ${action} >>]`;
/** A one-page document whose link runs a URI action with `/URI` written as `value` (PDF syntax). */
const withAddress = (value: string): Uint8Array => doc({ page: link(`<< /S /URI /URI ${value} >>`) });

const hex = (s: string): string => `<${Buffer.from(s, 'latin1').toString('hex')}>`;
const octal = (s: string): string => [...s].map((c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`).join('');
const utf16be = (s: string): string => `<feff${Buffer.from(s, 'utf16le').swap16().toString('hex')}>`;
const utf16le = (s: string): string => `<fffe${Buffer.from(s, 'utf16le').toString('hex')}>`;
/** An address of exactly `n` bytes: `http://` and then letters. */
const ofLength = (n: number): string => `http://${'a'.repeat(n - 7)}`;

/** Addresses that are not ordinary: each counts under `uri` and `uriOther`. Written as PDF syntax. */
const OTHER: [string, string][] = [
  ['javascript:', '(javascript:alert(1))'],
  ['JavaScript:', '(JavaScript:alert(1))'],
  ['mixed case JaVaScRiPt:', '(JaVaScRiPt:void(0))'],
  ['upper case JAVASCRIPT:', '(JAVASCRIPT:x)'],
  ['javascript: after a scheme-like text', '(javascript://http://example.invalid/%0aalert(1))'],
  ['file: with a host', '(file://host/share/x.exe)'],
  ['file: local', '(file:///C:/Windows/x.exe)'],
  ['data:', '(data:text/html,<b>x</b>)'],
  ['vbscript:', '(vbscript:msgbox)'],
  ['smb:', '(smb://host/share)'],
  ['ftp:', '(ftp://example.invalid/x)'],
  ['tel:', '(tel:+10000000)'],
  ['about:', '(about:blank)'],
  ['blob:', '(blob:https://example.invalid/x)'],
  ['jar:', '(jar:file:x!/y)'],
  ['view-source:', '(view-source:https://example.invalid/)'],
  ['a near miss of http (hxxp)', '(hxxp://example.invalid/)'],
  ['a longer scheme (httpx)', '(httpx://example.invalid/)'],
  ['a semicolon for the colon', '(https;//example.invalid/)'],
  ['no colon', '(https//example.invalid/)'],
  ['mailto without a colon', '(mailto)'],
  ['a space inside the scheme', '(mail to:a@example.invalid)'],
  ['a space before the colon', '(http ://example.invalid/)'],
  ['scheme-less (relative)', '(example.invalid/page)'],
  ['scheme-less path', '(/etc/passwd)'],
  ['a fragment only', '(#top)'],
  ['a query only', '(?q=1)'],
  ['//host', '(//example.invalid/x)'],
  ['a UNC path', '(\\\\\\\\host\\\\share)'],
  ['a drive path', '(C:\\\\x.exe)'],
  ['empty string', '()'],
  ['empty hex string', '<>'],
  ['leading space', '( http://example.invalid/)'],
  ['leading tab', '(\\thttp://example.invalid/)'],
  ['leading line feed', '(\\nhttp://example.invalid/)'],
  ['leading carriage return', '(\\rhttp://example.invalid/)'],
  ['leading NUL', '(\\000http://example.invalid/)'],
  ['leading form feed', '(\\fhttp://example.invalid/)'],
  ['tab inside the scheme', '(ht\\ttp://example.invalid/)'],
  ['line feed inside the scheme', '(ht\\ntp://example.invalid/)'],
  ['carriage return inside the scheme', '(htt\\rp://example.invalid/)'],
  ['tab inside javascript', '(java\\tscript:alert(1))'],
  ['line feed inside javascript', '(java\\nscript:alert(1))'],
  ['NUL inside javascript', '(java\\000script:alert(1))'],
  ['NUL inside an http address', '(http://exa\\000mple.invalid/)'],
  ['http: without //', '(http:example.invalid)'],
  ['https: with one slash', '(https:/example.invalid)'],
  ['http:/\\', '(http:/\\\\example.invalid/)'],
  ['http:\\\\', '(http:\\\\\\\\example.invalid/)'],
  ['UTF-16BE with a byte order mark', utf16be('http://example.invalid/')],
  ['UTF-16LE with a byte order mark', utf16le('http://example.invalid/')],
  ['UTF-8 byte order mark', '(\\357\\273\\277http://example.invalid/)'],
  ['hex writing of javascript:', hex('javascript:alert(1)')],
  ['hex writing of file:', hex('file://host/share')],
  ['octal escapes spelling javascript:', `(${octal('javascript')}:alert(1))`],
  ['an octal escape for the colon', '(javascript\\072alert(1))'],
  ['backslash escapes spelling javascript:', '(\\j\\a\\v\\ascript:alert(1))'],
  ['a raw space inside', '(http://exa mple.invalid/)'],
  ['a tab inside', '(https://example.invalid/\\tx)'],
  ['a trailing line feed', '(mailto:a@example.invalid\\n)'],
  ['a trailing carriage return', '(http://example.invalid/\\r)'],
  ['DEL', '(http://example.invalid/\\177)'],
  ['a byte 0x80', '(http://example.invalid/\\200)'],
  ['a byte 0xFF', '(http://example.invalid/\\377)'],
  ['a Latin-1 letter', '(http://ex\\351mple.invalid/)'],
  ['2,049 bytes', `(${ofLength(2049)})`],
  ['2,049 bytes in hex', hex(ofLength(2049))],
  ['a name', '/javascript:alert'],
  ['a number', '42'],
  ['an array holding an address', '[(http://example.invalid/)]'],
  ['a dictionary', '<< /U (http://example.invalid/) >>'],
  ['null', 'null'],
  ['a boolean', 'true'],
];

/** Ordinary addresses: each counts under `uri` only. */
const ORDINARY: [string, string][] = [
  ['http://', '(http://example.invalid/)'],
  ['https://', '(https://example.invalid/path?q=1&r=2#frag)'],
  ['HTTPS://', '(HTTPS://EXAMPLE.INVALID/)'],
  ['Http:// in mixed case', '(Http://example.invalid/)'],
  ['mailto:', '(mailto:someone@example.invalid?subject=Hello)'],
  ['MAILTO:', '(MAILTO:someone@example.invalid)'],
  ['the bare prefix', '(http://)'],
  ['hex writing of http://', hex('http://example.invalid/')],
  ['hex writing of HTTPS://', hex('HTTPS://EXAMPLE.INVALID/')],
  ['hex writing of mailto:', hex('mailto:someone@example.invalid')],
  ['upper-case hex digits', hex('https://example.invalid/').toUpperCase()],
  ['octal escapes spelling http', `(${octal('http')}://example.invalid/)`],
  ['every byte as an octal escape', `(${octal('https://example.invalid/')})`],
  ['escaped parentheses', '(https://example.invalid/a\\(b\\))'],
  ['an escaped backslash-free path with percent escapes', '(https://example.invalid/a%20b)'],
  ['every printable byte', `(http://${Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)).join('').replace(/[\\()]/g, (c) => `\\${c}`)})`],
  ['2,048 bytes', `(${ofLength(2048)})`],
  ['2,048 bytes in hex', hex(ofLength(2048))],
  ['2,048 bytes, every byte an octal escape', `(${octal(ofLength(2048))})`],
];

describe('uriOther: the H1 table', () => {
  it('holds at least 60 addresses that are not ordinary', () => {
    expect(OTHER.length).toBeGreaterThanOrEqual(60);
  });

  for (const [name, value] of OTHER) {
    it(`not ordinary: ${name}`, async () => {
      expectActive(await inspect(withAddress(value)), { uri: 1, uriOther: 1 });
    });
  }

  for (const [name, value] of ORDINARY) {
    it(`ordinary: ${name}`, async () => {
      expectActive(await inspect(withAddress(value)), { uri: 1 });
    });
  }
});

describe('uriOther: where the address is', () => {
  it('a URI action without /URI is not ordinary', async () => {
    expectActive(await inspect(doc({ page: link('<< /S /URI >>') })), { uri: 1, uriOther: 1 });
  });

  it('an address through one reference is read', async () => {
    const ok = doc({ page: link('<< /S /URI /URI 9 0 R >>'), objects: [{ num: 9, body: '(https://example.invalid/)' }] });
    expectActive(await inspect(ok), { uri: 1 });
    const bad = doc({ page: link('<< /S /URI /URI 9 0 R >>'), objects: [{ num: 9, body: '(javascript:alert(1))' }] });
    expectActive(await inspect(bad), { uri: 1, uriOther: 1 });
  });

  it('an address through a reference inside an object stream is read', async () => {
    const bytes = doc({ page: link('<< /S /URI /URI 9 0 R >>'), objectStreams: [{ num: 20, members: [{ num: 9, body: '(https://example.invalid/)' }] }] });
    expectActive(await inspect(bytes), { uri: 1 });
  });

  it('a reference chain is not ordinary, even to an ordinary address', async () => {
    const bytes = doc({
      page: link('<< /S /URI /URI 9 0 R >>'),
      objects: [
        { num: 9, body: '10 0 R' },
        { num: 10, body: '(https://example.invalid/)' },
      ],
    });
    expectActive(await inspect(bytes), { uri: 1, uriOther: 1 });
  });

  it('a dangling reference is not ordinary (and is not unresolved: /URI decides no kind)', async () => {
    expectActive(await inspect(withAddress('99 0 R')), { uri: 1, uriOther: 1 });
  });

  it('a reference to a reference loop is not ordinary', async () => {
    const bytes = doc({
      page: link('<< /S /URI /URI 9 0 R >>'),
      objects: [
        { num: 9, body: '10 0 R' },
        { num: 10, body: '9 0 R' },
      ],
    });
    expectActive(await inspect(bytes), { uri: 1, uriOther: 1 });
  });

  it('an object whose earlier definition is ordinary and whose later one is not: not ordinary', async () => {
    const base = doc({ page: link('<< /S /URI /URI 9 0 R >>'), objects: [{ num: 9, body: '(https://example.invalid/)' }] });
    const updated = appendUpdate(base, { objects: [{ num: 9, body: '(javascript:alert(1))' }] });
    expectActive(await inspect(updated), { uri: 1, uriOther: 1 });
    const earlier = doc({ page: link('<< /S /URI /URI 9 0 R >>'), objects: [{ num: 9, body: '(javascript:x)' }] });
    const reverse = appendUpdate(earlier, { objects: [{ num: 9, body: '(https://example.invalid/)' }] });
    expectActive(await inspect(reverse), { uri: 1, uriOther: 1 });
  });

  it('an action replaced by an update is counted per definition, as uri is', async () => {
    const base = doc({ page: link('9 0 R'), objects: [{ num: 9, body: '<< /S /URI /URI (https://example.invalid/) >>' }] });
    const updated = appendUpdate(base, { objects: [{ num: 9, body: '<< /S /URI /URI (javascript:alert(1)) >>' }] });
    expectActive(await inspect(updated), { uri: 2, uriOther: 1 });
  });

  it('a second /URI entry that is not ordinary makes the action not ordinary', async () => {
    const bytes = doc({ page: link('<< /S /URI /URI (https://example.invalid/) /URI (javascript:alert(1)) >>') });
    expectActive(await inspect(bytes), { uri: 1, uriOther: 1 });
  });

  it('an /S behind a reference still decides, as for uri', async () => {
    const ok = doc({ page: link('<< /S 9 0 R /URI (https://example.invalid/) >>'), objects: [{ num: 9, body: '/URI' }] });
    expectActive(await inspect(ok), { uri: 1 });
    const bad = doc({ page: link('<< /S 9 0 R /URI (file://host/share) >>'), objects: [{ num: 9, body: '/URI' }] });
    expectActive(await inspect(bad), { uri: 1, uriOther: 1 });
  });

  it('an action that is not a URI action is not looked at', async () => {
    expectActive(await inspect(doc({ page: link('<< /S /GoTo /D [3 0 R /Fit] /URI (javascript:x) >>') })), {});
  });

  it('each action counts once: two links, one of each', async () => {
    const bytes = doc({
      page: '/Annots [<< /Subtype /Link /Rect [0 0 1 1] /A << /S /URI /URI (https://example.invalid/) >> >> << /Subtype /Link /Rect [0 0 1 1] /A << /S /URI /URI (smb://host/x) >> >>]',
    });
    expectActive(await inspect(bytes), { uri: 2, uriOther: 1 });
  });

  for (const [label, encrypt] of [
    ['AES-256', { user: '', owner: 'o' }],
    ['RC4', { user: '', owner: 'o', method: 'rc4-128' as const }],
  ] as const) {
    it(`an encrypted file (${label}): the address is read decrypted`, async () => {
      const ok = doc({ page: link('<< /S /URI /URI {{https://example.invalid/}} >>'), encrypt });
      expectActive(await inspect(ok), { uri: 1 });
      const bad = doc({ page: link('<< /S /URI /URI {{javascript:alert(1)}} >>'), encrypt });
      expectActive(await inspect(bad), { uri: 1, uriOther: 1 });
      const viaRef = doc({ page: link('<< /S /URI /URI 9 0 R >>'), objects: [{ num: 9, body: '{{mailto:a@example.invalid}}' }], encrypt });
      expectActive(await inspect(viaRef), { uri: 1 });
    });
  }

  it('an encrypted file, the action inside an object stream', async () => {
    const bytes = doc({
      page: link('9 0 R'),
      objectStreams: [{ num: 20, members: [{ num: 9, body: '<< /S /URI /URI {{https://example.invalid/}} >>' }] }],
      encrypt: { user: '', owner: 'o' },
    });
    expectActive(await inspect(bytes), { uri: 1 });
  });
});

describe('uriOther: the bound on how an address is written', () => {
  it('an address written in more than 8,320 bytes is not decoded and not ordinary', async () => {
    // An ordinary 23-byte address in hex with white space between the digits: irregular, but decoded it is ordinary.
    const spaced = (pad: number): string => `<${[...Buffer.from('https://example.invalid/').toString('hex')].join(' '.repeat(pad))}>`;
    expectActive(await inspect(withAddress(spaced(1))), { uri: 1 });
    expect(spaced(200).length - 2).toBeGreaterThan(8320);
    expectActive(await inspect(withAddress(spaced(200))), { uri: 1, uriOther: 1 });
  });

  it('a 2,048-byte address written with an escape for every byte (8,192 bytes) is still read', async () => {
    expectActive(await inspect(withAddress(`(${octal(ofLength(2048))})`)), { uri: 1 });
  });
});

describe('uriOther with openAction and additionalActions (as the counts already behave)', () => {
  it('a URI action run on open counts under openAction as well as uri', async () => {
    expectActive(await inspect(doc({ catalog: '/OpenAction << /S /URI /URI (https://example.invalid/) >>' })), { openAction: 1, uri: 1 });
    expectActive(await inspect(doc({ catalog: '/OpenAction << /S /URI /URI (javascript:alert(1)) >>' })), { openAction: 1, uri: 1, uriOther: 1 });
  });

  it('a URI action run on an event counts under additionalActions as well as uri', async () => {
    const aa = (value: string): Uint8Array => doc({ page: `/AA << /O << /S /URI /URI ${value} >> >>` });
    expectActive(await inspect(aa('(https://example.invalid/)')), { additionalActions: 1, uri: 1 });
    expectActive(await inspect(aa('(file://host/share)')), { additionalActions: 1, uri: 1, uriOther: 1 });
  });

  it('a URI action in the /Next chain of an open action counts under openAction too', async () => {
    const bytes = doc({ catalog: '/OpenAction << /S /GoTo /D [3 0 R /Fit] /Next << /S /URI /URI (data:text/html,x) >> >>' });
    expectActive(await inspect(bytes), { openAction: 1, uri: 1, uriOther: 1 });
  });

  it('a link annotation counts under uri only', async () => {
    expectActive(await inspect(withAddress('(https://example.invalid/)')), { uri: 1 });
  });
});
