// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Hostile and broken files, all made here in code. Every one ends in a result or a PdfToolsError with the
// right code, within bounded time.

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { inspect, PdfToolsError } from '../src/index.ts';
import { appendUpdate, buildPdf, doc, flate, latin1, text } from './support/build.ts';
import { expectActive } from './support/kinds.ts';
import { expectCode } from './support/tools.ts';
import { allowance, sample, slowdown } from './support/pace.ts';

const core = [
  { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
  { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
  { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
];

/**
 * Runs `fn` and expects it to take less than `ms` on the reference machine; a slower machine (see
 * support/pace.ts) gets proportionally more, up to three times `ms`.
 */
async function within<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const before = sample();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(allowance(ms, slowdown([...before, ...sample()]), 3 * ms));
  }
}

/** An object stream of `size` bytes of spaces after one small object, compressed. */
const bombStream = (num: number, size: number) => {
  const head = latin1('9 0 ');
  const body = new Uint8Array(size);
  body.fill(0x20);
  body.set(latin1('<< /S /JavaScript >>'), 0);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const data = new Uint8Array(deflateSync(all, { level: 9 }));
  return { num, dict: `/Type /ObjStm /N 1 /First ${head.length} /Filter /FlateDecode`, stream: data };
};

describe('decompression bombs', () => {
  it('stops an object stream that inflates past maxStreamBytes', async () => {
    const bytes = buildPdf({ objects: [...core, bombStream(20, 60_000_000)] });
    expect(bytes.length).toBeLessThan(200_000);
    const error = await within(5_000, () => expectCode(inspect(bytes), 'LIMIT_EXCEEDED'));
    expect(error.details).toEqual({ limit: 'maxStreamBytes', value: 20_000_000 });
  });

  it('stops object streams that together inflate past maxInflateBytes', async () => {
    const one = bombStream(20, 900_000);
    const objects = [...core, ...Array.from({ length: 12 }, (_, i) => ({ ...one, num: 20 + i }))];
    const error = await within(5_000, () => expectCode(inspect(buildPdf({ objects }), { limits: { maxInflateBytes: 10_000_000 } }), 'LIMIT_EXCEEDED'));
    expect(error.details).toEqual({ limit: 'maxInflateBytes', value: 10_000_000 });
  });

  it('stops a cross-reference stream that inflates past the limit', async () => {
    const huge = new Uint8Array(30_000_000);
    const data = new Uint8Array(deflateSync(huge, { level: 9 }));
    const bytes = buildPdf({
      objects: [...core, { num: 4, dict: '/Type /XRef /Size 5 /W [1 4 2] /Root 1 0 R /Filter /FlateDecode', stream: data }],
      xref: 'none',
    });
    const withStartxref = new Uint8Array([...bytes, ...latin1(`startxref\n${text(bytes).indexOf('4 0 obj')}\n%%EOF\n`)]);
    const error = await within(5_000, () => expectCode(inspect(withStartxref, { limits: { maxStreamBytes: 1_000_000 } }), 'LIMIT_EXCEEDED'));
    expect(error.details.limit).toBe('maxStreamBytes');
  });

  it('stops a bomb behind a chain of filters', async () => {
    const inner = new Uint8Array(deflateSync(new Uint8Array(20_000_000)));
    const outer = new Uint8Array(deflateSync(inner));
    const bytes = buildPdf({ objects: [...core, { num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter [/FlateDecode /FlateDecode]', stream: outer }] });
    await expectCode(inspect(bytes, { limits: { maxStreamBytes: 1_000_000 } }), 'LIMIT_EXCEEDED');
  });
});

describe('nesting', () => {
  it('stops deeply nested arrays', async () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const error = await within(5_000, () => expectCode(inspect(buildPdf({ objects: [...core, { num: 4, body: deep }] })), 'LIMIT_EXCEEDED'));
    expect(error.details).toEqual({ limit: 'maxDepth', value: 64 });
  });

  it('stops deeply nested dictionaries', async () => {
    const deep = '<< /A '.repeat(10_000) + '1' + ' >>'.repeat(10_000);
    await expectCode(inspect(buildPdf({ objects: [...core, { num: 4, body: deep }] })), 'LIMIT_EXCEEDED');
  });

  it('allows exactly maxDepth levels', async () => {
    const ok = '['.repeat(3) + ']'.repeat(3);
    const tooDeep = '['.repeat(4) + ']'.repeat(4);
    // The page objects themselves nest two levels (a dictionary holding an array).
    expect((await inspect(buildPdf({ objects: [...core, { num: 4, body: ok }] }), { limits: { maxDepth: 3 } })).pages).toBe(1);
    await expectCode(inspect(buildPdf({ objects: [...core, { num: 4, body: tooDeep }] }), { limits: { maxDepth: 3 } }), 'LIMIT_EXCEEDED');
  });

  it('stops deep nesting inside an object stream', async () => {
    const deep = '['.repeat(1000) + ']'.repeat(1000);
    await expectCode(inspect(doc({ objectStreams: [{ num: 20, members: [{ num: 9, body: deep }] }] })), 'LIMIT_EXCEEDED');
  });

  it('stops a reference chain longer than maxDepth, and a reference loop', async () => {
    const chain = Array.from({ length: 100 }, (_, i) => ({ num: 10 + i, body: `${11 + i} 0 R` }));
    chain.push({ num: 110, body: '/JavaScript' });
    // A chain longer than the limit cannot be followed: the action counts as unresolved.
    const long = await inspect(doc({ objects: [{ num: 9, body: '<< /S 10 0 R >>' }, ...chain] }));
    expect(long.active.unresolved).toBe(1);
    const loop = await within(2_000, () => inspect(doc({ objects: [{ num: 9, body: '<< /S 10 0 R >>' }, { num: 10, body: '11 0 R' }, { num: 11, body: '10 0 R' }] })));
    expect(loop.pages).toBe(1);
  });

  it('stops a page tree that refers to itself', async () => {
    const bytes = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 2 0 R] /Count 2 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
      ],
    });
    const error = await within(2_000, () => expectCode(inspect(bytes), 'DAMAGED'));
    expect(error.details.reason).toBe('page tree loop');
  });

  it('stops a page tree that doubles at every level', async () => {
    const objects = [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }];
    for (let i = 2; i < 40; i += 1) objects.push({ num: i, body: `<< /Type /Pages /Kids [${i + 1} 0 R ${i + 1} 0 R] /Count 1 >>` });
    objects.push({ num: 40, body: '<< /Type /Page /MediaBox [0 0 10 10] >>' });
    const error = await within(2_000, () => expectCode(inspect(buildPdf({ objects })), 'LIMIT_EXCEEDED'));
    expect(error.details.limit).toBe('maxPages');
  });
});

describe('counts', () => {
  it('stops at maxObjects', async () => {
    const objects = [...core, ...Array.from({ length: 1000 }, (_, i) => ({ num: 10 + i, body: 'null' }))];
    await expectCode(inspect(buildPdf({ objects }), { limits: { maxObjects: 500 } }), 'LIMIT_EXCEEDED');
    expect((await inspect(buildPdf({ objects }), { limits: { maxObjects: 2000 } })).pages).toBe(1);
  });

  it('stops a file of more than 500 000 objects with the default limits, in bounded time', async () => {
    const parts: string[] = ['%PDF-1.7\n'];
    for (const o of core) parts.push(`${o.num} 0 obj\n${o.body}\nendobj\n`);
    for (let i = 10; i < 520_010; i += 1) parts.push(`${i} 0 obj\nnull\nendobj\n`);
    parts.push('trailer\n<< /Root 1 0 R >>\n%%EOF\n');
    const bytes = latin1(parts.join(''));
    expect(bytes.length).toBeLessThan(20_000_000);
    const error = await within(15_000, () => expectCode(inspect(bytes), 'LIMIT_EXCEEDED'));
    expect(error.details.limit).toBe('maxObjects');
  });

  it('stops an object stream that claims too many objects, before reading them', async () => {
    const objects = [...core, { num: 20, dict: '/Type /ObjStm /N 100000000 /First 4 /Filter /FlateDecode', stream: flate('9 0 null') }];
    const error = await within(2_000, () => expectCode(inspect(buildPdf({ objects })), 'LIMIT_EXCEEDED'));
    expect(error.details.limit).toBe('maxObjects');
  });

  it('stops at maxValues', async () => {
    const big = `[${'0 '.repeat(5000)}]`;
    await expectCode(inspect(buildPdf({ objects: [...core, { num: 4, body: big }] }), { limits: { maxValues: 1000 } }), 'LIMIT_EXCEEDED');
  });

  it('stops at maxPages', async () => {
    const kids = Array.from({ length: 30 }, (_, i) => `${10 + i} 0 R`).join(' ');
    const objects = [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [${kids}] /Count 30 >>` },
      ...Array.from({ length: 30 }, (_, i) => ({ num: 10 + i, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >>' })),
    ];
    const error = await expectCode(inspect(buildPdf({ objects }), { limits: { maxPages: 10 } }), 'LIMIT_EXCEEDED');
    expect(error.details).toEqual({ limit: 'maxPages', value: 10 });
  });

  it('stops at maxBytes before parsing', async () => {
    const bytes = doc();
    const error = await expectCode(inspect(bytes, { limits: { maxBytes: bytes.length - 1 } }), 'LIMIT_EXCEEDED');
    expect(error.details).toEqual({ limit: 'maxBytes', value: bytes.length - 1 });
    const big = new Uint8Array(20_000_001);
    big.set(latin1('%PDF-1.7\n'));
    await expectCode(inspect(big), 'LIMIT_EXCEEDED');
  });
});

describe('cross-reference trouble', () => {
  it('survives a /Prev that points at itself', async () => {
    const base = doc();
    const at = base.length;
    const loop = latin1(`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 4 /Root 1 0 R /Prev ${at} >>\nstartxref\n${at}\n%%EOF\n`);
    const bytes = new Uint8Array([...base, ...loop]);
    const result = await within(2_000, () => inspect(bytes));
    expect(result.pages).toBe(1);
    expect(result.structure.repaired).toBe(true);
  });

  it('survives two sections that point at each other', async () => {
    // The first trailer has a /Prev placeholder of fixed width, filled in with the offset of the second
    // section once that is written, so no offset moves.
    const placeholder = '/Prev 0000000000';
    const t = text(appendUpdate(doc({ trailer: placeholder }), { objects: [{ num: 4, body: 'null' }] }));
    const second = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(t)![1]);
    const i = t.indexOf(placeholder);
    const bytes = latin1(t.slice(0, i) + `/Prev ${String(second).padStart(10, '0')}` + t.slice(i + placeholder.length));
    const result = await within(2_000, () => inspect(bytes));
    expect(result.pages).toBe(1);
  });

  it('reads a file with a startxref that points past its end, from what the scan finds', async () => {
    const t = text(doc());
    const result = await inspect(latin1(t.replace(/startxref\s+\d+/, 'startxref\n999999')));
    expect(result.pages).toBe(1);
    expect(result.structure.repaired).toBe(true);
  });

  it('reads a file without any cross-reference section', async () => {
    const result = await inspect(buildPdf({ objects: core, xref: 'none' }));
    expect(result.pages).toBe(1);
    expect(result.structure.repaired).toBe(true);
  });

  it('reads a file with several %%EOF markers', async () => {
    const bytes = latin1(text(doc()) + '%%EOF\n%%EOF\n\n%%EOF');
    expect((await inspect(bytes)).pages).toBe(1);
  });

  it('reports DAMAGED when there is no catalog at all', async () => {
    await expectCode(inspect(buildPdf({ objects: [{ num: 1, body: '<< /Type /Pages /Kids [] /Count 0 >>' }] })), 'DAMAGED');
  });

  it('stops a cross-reference stream with absurd field widths', async () => {
    const bytes = buildPdf({
      objects: [...core, { num: 4, dict: '/Type /XRef /Size 5 /W [1 400000000 2] /Root 1 0 R', stream: new Uint8Array(30) }],
      xref: 'none',
    });
    await expectCode(inspect(latin1(text(bytes) + `startxref\n${text(bytes).indexOf('4 0 obj')}\n%%EOF\n`)), 'DAMAGED');
  });
});

describe('broken files', () => {
  it('truncated anywhere: a result or DAMAGED, never anything else', async () => {
    const full = doc({ catalog: '/OpenAction 9 0 R', objects: [{ num: 9, body: '<< /S /JavaScript /JS {{x}} >>' }] });
    for (let cut = 0; cut < full.length; cut += 7) {
      try {
        const result = await inspect(full.subarray(0, cut));
        // A cut after the action's object still counts it; a cut after the catalog, before or inside the
        // action, leaves an open action that cannot be followed: never a clean report.
        const t = text(full);
        if (cut > t.indexOf('endobj', t.indexOf('9 0 obj'))) expect(result.active.javascript).toBe(1);
        else if (cut > t.indexOf('endobj', t.indexOf('1 0 obj'))) expect(result.active.javascript + result.active.unresolved).toBeGreaterThan(0);
      } catch (error) {
        expect(error).toBeInstanceOf(PdfToolsError);
        expect(['DAMAGED', 'NOT_PDF']).toContain((error as PdfToolsError).code);
      }
    }
  });

  it('reads a file whose last object is cut off; a reference to that object counts as unresolved', async () => {
    const unreferenced = text(doc({ objects: [{ num: 9, body: '<< /S /JavaScript /JS {{x}} >>' }] }));
    const r1 = await inspect(latin1(unreferenced.slice(0, unreferenced.indexOf('/JS'))));
    expect(r1.structure.repaired).toBe(true);
    const referenced = text(doc({ catalog: '/Outlines 9 0 R', objects: [{ num: 9, body: '<< /S /JavaScript /JS {{x}} >>' }] }));
    const r2 = await inspect(latin1(referenced.slice(0, referenced.indexOf('/JS'))));
    expect(r2.active.unresolved).toBe(1);
  });

  it('reads streams with a wrong /Length', async () => {
    for (const length of [1, 10_000_000, -5, '99 0 R']) {
      const bytes = doc({
        objects: [
          { num: 8, dict: '', stream: 'some stream data that is longer than one byte', length },
          { num: 9, body: '<< /S /JavaScript /JS {{x}} >>' },
        ],
      });
      const result = await inspect(bytes);
      // A /Length given by a reference to nothing is a structural value that cannot be followed.
      expectActive(result, typeof length === 'number' ? { javascript: 1 } : { javascript: 1, unresolved: 1 });
      if (typeof length === 'number') expect(result.structure.repaired).toBe(true);
    }
  });

  it('reads a file with garbage before %PDF- (within 1024 bytes)', async () => {
    const result = await inspect(doc({ prefix: 'x'.repeat(500) + '\n' }));
    expect(result.pages).toBe(1);
    await expectCode(inspect(doc({ prefix: 'x'.repeat(2000) + '\n' })), 'NOT_PDF');
  });

  it('reports NOT_PDF for other files', async () => {
    await expectCode(inspect(new Uint8Array(0)), 'NOT_PDF');
    await expectCode(inspect(latin1('hello world')), 'NOT_PDF');
    await expectCode(inspect(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'NOT_PDF');
    await expectCode(inspect(latin1('%PDF')), 'NOT_PDF');
  });

  it('reads junk between objects and marks the file repaired', async () => {
    const result = await inspect(buildPdf({ objects: core, junk: 'garbage that is not an object ))) >> ]]' }));
    expect(result.pages).toBe(1);
    expect(result.structure.repaired).toBe(true);
  });

  it('reports DAMAGED for an object stream it cannot decompress', async () => {
    const bytes = doc({ objects: [{ num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', stream: 'not deflate data at all' }] });
    await expectCode(inspect(bytes), 'DAMAGED');
  });

  it('reports DAMAGED for an object stream with a filter it does not read', async () => {
    const bytes = doc({ objects: [{ num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter /DCTDecode', stream: 'x' }] });
    await expectCode(inspect(bytes), 'DAMAGED');
  });

  it('reads object streams written with the other general filters', async () => {
    const body = '9 0 << /S /JavaScript /JS (x) >>';
    const hex = Buffer.from(body).toString('hex') + '>';
    const objects = [{ num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter /ASCIIHexDecode', stream: hex }];
    expectActive(await inspect(doc({ objects })), { javascript: 1 });
    const ascii85 = toAscii85(latin1(body)) + '~>';
    expectActive(await inspect(doc({ objects: [{ num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter [/ASCII85Decode]', stream: ascii85 }] })), { javascript: 1 });
    const runLength = new Uint8Array([body.length - 1, ...latin1(body), 128]);
    expectActive(await inspect(doc({ objects: [{ num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter /RunLengthDecode', stream: runLength }] })), { javascript: 1 });
    expectActive(await inspect(doc({ objects: [{ num: 20, dict: '/Type /ObjStm /N 1 /First 4 /Filter /LZWDecode', stream: lzw(latin1(body)) }] })), { javascript: 1 });
  });
});

describe('memory', () => {
  // pdf-lib keeps every name and reference it parses in global pools that only grow. The parser here does
  // not use them, so files full of distinct names leave nothing behind. Measured in a separate Node process
  // with --expose-gc, which runs the TypeScript source directly (Node with type stripping).
  const strips = Boolean((process.features as { typescript?: unknown }).typescript);
  it.skipIf(!strips)('keeps nothing from one file to the next', async () => {
    const root = join(import.meta.dirname, '..');
    const cache = join(root, 'node_modules', '.cache', 'pdf-tools-test');
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, 'memory-'));
    try {
      const script = join(dir, 'memory.mjs');
      writeFileSync(script, `
import { inspect } from ${JSON.stringify(join(root, 'src', 'index.ts'))};
const head = '%PDF-1.7\\n1 0 obj\\n<< /Type /Catalog /Pages 2 0 R >>\\nendobj\\n2 0 obj\\n<< /Type /Pages /Kids [] /Count 0 >>\\nendobj\\n';
const file = (k) => new Uint8Array(Buffer.from(head + '3 0 obj\\n[' + Array.from({ length: 45000 }, (_, i) => '/n' + k + '_' + i + ' ' + (k * 1000000 + i) + ' 0 R').join(' ') + ']\\nendobj\\n', 'latin1'));
await inspect(file(0));
global.gc();
const before = process.memoryUsage().heapUsed;
for (let k = 1; k <= 8; k += 1) await inspect(file(k));
global.gc();
console.log(process.memoryUsage().heapUsed - before);
`);
      const out = await new Promise<string>((resolve, reject) => {
        execFile(process.execPath, ['--expose-gc', script], { cwd: root }, (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout)));
      });
      // Eight files of 45 000 distinct names and references each: pooled, they would keep tens of megabytes.
      expect(Number(out.trim())).toBeLessThan(5_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('time and abort', () => {
  it('stops at the time limit', async () => {
    const objects = [...core, ...Array.from({ length: 200_000 }, (_, i) => ({ num: 10 + i, body: '[1 2 3 4 5 6 7 8 9 10]' }))];
    const bytes = buildPdf({ objects });
    const error = await within(3_000, () => expectCode(inspect(bytes, { limits: { timeoutMs: 50 } }), 'TIMEOUT'));
    expect(error.details).toEqual({ limit: 'timeoutMs', value: 50 });
  });

  it('stops when the signal is aborted, part way through', async () => {
    const objects = [...core, ...Array.from({ length: 200_000 }, (_, i) => ({ num: 10 + i, body: '[1 2 3 4 5 6 7 8 9 10]' }))];
    const bytes = buildPdf({ objects });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await within(3_000, () => expectCode(inspect(bytes, { signal: controller.signal }), 'ABORTED'));
  });

  it('stops at once when the signal is already aborted', async () => {
    await expectCode(inspect(doc(), { signal: AbortSignal.abort() }), 'ABORTED');
  });
});

// ---- encoders for the filter test ----

function toAscii85(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i += 4) {
    const chunk = data.subarray(i, i + 4);
    const padded = new Uint8Array(4);
    padded.set(chunk);
    let n = ((padded[0] << 24) | (padded[1] << 16) | (padded[2] << 8) | padded[3]) >>> 0;
    const digits: string[] = [];
    for (let k = 0; k < 5; k += 1) {
      digits.unshift(String.fromCharCode((n % 85) + 33));
      n = Math.floor(n / 85);
    }
    out += digits.slice(0, chunk.length + 1).join('');
  }
  return out;
}

/** LZW as PDF writes it: 9 to 12-bit codes, clear (256) first, EOD (257) last, early change. */
function lzw(data: Uint8Array): Uint8Array {
  const dict = new Map<string, number>();
  for (let i = 0; i < 256; i += 1) dict.set(String.fromCharCode(i), i);
  let next = 258;
  let width = 9;
  const codes: [number, number][] = [[256, 9]];
  let w = '';
  for (const byte of data) {
    const c = String.fromCharCode(byte);
    if (dict.has(w + c)) {
      w += c;
      continue;
    }
    codes.push([dict.get(w)!, width]);
    dict.set(w + c, next);
    next += 1;
    if (next + 1 > 1 << width && width < 12) width += 1;
    w = c;
  }
  if (w) codes.push([dict.get(w)!, width]);
  codes.push([257, width]);
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const [code, size] of codes) {
    acc = (acc << size) | code;
    bits += size;
    while (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return new Uint8Array(out);
}
