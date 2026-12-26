// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// A page's /Rotate in force (its own, or the nearest node's above it) must be absent or an integer, written in
// digits, that is a multiple of 90. Readers read any other value each in its own way: poppler reads a real such as
// `90.0` as no rotation where pdf.js and MuPDF turn the page, and a value that is not a multiple of 90 is taken as 0
// by some and rounded by others. The stamp is placed for one rotation, so on such a page it would land on another
// side of the page for some reader: the page is refused. An indirect /Rotate counts as the value it leads to, which
// must be an object written as such an integer. The integer must lie within the signed 32-bit range, where readers
// agree. A /Rotate key that is present must say a rotation: null, or a reference to nothing, as the nearest /Rotate on
// the page or above it is refused too; a /Rotate absent from the page and every node above it is no rotation.

import { stamp } from '../src/index.ts';
import { PAGE_TREE_REASONS } from '../src/stamp-page.ts';
import { buildPdf, text, type PdfObject } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-25';

/** Two pages (3 and 5) under node 2; `node`, `first` and `second` go into the node and the pages. */
function twoPages(node: string, first: string, second = '', objects: PdfObject[] = []): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 /MediaBox [0 0 200 300] ${node} >>` },
      { num: 3, body: `<< /Type /Page /Parent 2 0 R ${first} /Contents 4 0 R >>` },
      { num: 4, dict: '', stream: '0 0 1 rg 30 200 40 40 re f\n' },
      { num: 5, body: `<< /Type /Page /Parent 2 0 R ${second} /Contents 4 0 R >>` },
      ...objects,
    ],
  });
}

const refused = async (input: Uint8Array, page: number, name: string): Promise<void> => {
  const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
  expect(e.details, name).toEqual({ reason: PAGE_TREE_REASONS.rotate, page });
  expect(e.message, name).toBe(`the file is damaged: ${PAGE_TREE_REASONS.rotate} (page ${page})`);
};

const stamped = async (input: Uint8Array, name: string): Promise<string> => {
  const { bytes, report } = await stamp(input, { text: T });
  expect(report.pages, name).toBe(2);
  return text(bytes.subarray(input.length));
};

describe('a page whose /Rotate is not an integer multiple of 90 is DAMAGED', () => {
  it('a real, on the page or inherited, whole or not', async () => {
    for (const r of ['90.0', '90.', '-90.0', '450.0', '0.0', '.0', '45.5']) {
      await refused(twoPages('', '', `/Rotate ${r}`), 2, `page ${r}`);
      await refused(twoPages(`/Rotate ${r}`, ''), 1, `node ${r}`);
    }
  });

  it('an integer that is not a multiple of 90, on the page or inherited', async () => {
    for (const r of ['45', '1', '-30', '100', '359', '+45']) {
      await refused(twoPages('', `/Rotate ${r}`), 1, `page ${r}`);
      await refused(twoPages(`/Rotate ${r}`, ''), 1, `node ${r}`);
    }
  });

  it('a value that is not a number', async () => {
    for (const r of ['/R90', '(90)', '[90]', '<< /R 90 >>', 'true']) await refused(twoPages('', '', `/Rotate ${r}`), 2, r);
  });

  it('a number with an exponent, or too long to be read alike, is refused as syntax readers read differently', async () => {
    for (const r of ['9e1', '1E2', `${'9'.repeat(30)}0`]) {
      for (const [input, page] of [[twoPages('', '', `/Rotate ${r}`), 2], [twoPages(`/Rotate ${r}`, ''), 1]] as const) {
        const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
        expect(e.details, r).toEqual({ reason: PAGE_TREE_REASONS.irregular, page });
      }
    }
  });

  it('an integer multiple of 90 beyond the signed 32-bit range, of either sign, on the page or inherited', async () => {
    for (const r of ['2147483700', '-2147483700', '4294967296', '-4294967296', '90000000000', '-90000000000']) {
      await refused(twoPages('', '', `/Rotate ${r}`), 2, `page ${r}`);
      await refused(twoPages(`/Rotate ${r}`, ''), 1, `node ${r}`);
      await refused(twoPages('', '/Rotate 9 0 R', '', [{ num: 9, body: r }]), 1, `indirect ${r}`);
    }
  });

  it('null, or a reference to nothing, as the nearest /Rotate on the page or above it', async () => {
    for (const r of ['null', '99 0 R', '9 0 R']) {
      const objects = [{ num: 9, body: 'null' }];
      await refused(twoPages('', '', `/Rotate ${r}`, objects), 2, `page ${r}`);
      await refused(twoPages(`/Rotate ${r}`, '', '', objects), 1, `node ${r}`);
      await refused(twoPages('/Rotate 90', `/Rotate ${r}`, '', objects), 1, `page ${r} over 90`);
    }
  });

  it('on the page, over a usable /Rotate above it', async () => {
    await refused(twoPages('/Rotate 90', '/Rotate 45'), 1, '45 over 90');
    await refused(twoPages('/Rotate 90', '/Rotate 90.0'), 1, '90.0 over 90');
  });

  it('an indirect /Rotate that leads to a real or to an integer not a multiple of 90', async () => {
    for (const body of ['90.0', '45', '/R90']) {
      await refused(twoPages('', '/Rotate 9 0 R', '', [{ num: 9, body }]), 1, `page ${body}`);
      await refused(twoPages('/Rotate 9 0 R', '', '', [{ num: 9, body }]), 1, `node ${body}`);
    }
  });

  it('an indirect /Rotate held in an object stream that leads to a real', async () => {
    const input = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 300] >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /Rotate 9 0 R /Contents 4 0 R >>' },
        { num: 4, dict: '', stream: '0 0 1 rg 30 200 40 40 re f\n' },
      ],
      objectStreams: [{ num: 10, members: [{ num: 9, body: '90.0' }] }],
      xref: 'stream',
    });
    const e = await expectCode(stamp(input, { text: T }), 'DAMAGED');
    expect(e.details).toEqual({ reason: PAGE_TREE_REASONS.rotate, page: 1 });
  });
});

describe('a /Rotate that is absent or an integer multiple of 90 is stamped', () => {
  it('direct, on the page or inherited, and its integer form kept', async () => {
    for (const r of ['0', '90', '-90', '180', '270', '360', '450', '-0', '+90', '000090', '2147483610', '-2147483610']) {
      const update = await stamped(twoPages('', `/Rotate ${r}`, `/Rotate ${r}`), `page ${r}`);
      if (['90', '180', '270'].includes(r)) expect(update, r).toContain(`/Rotate ${r}`);
      expect(update, r).not.toMatch(/\/Rotate [-+]?\d*\./);
      await stamped(twoPages(`/Rotate ${r}`, ''), `node ${r}`);
    }
  });

  it('indirect, leading to an integer object, on the page, inherited, or in an object stream', async () => {
    await stamped(twoPages('', '/Rotate 9 0 R', '/Rotate 9 0 R', [{ num: 9, body: '90' }]), 'page');
    await stamped(twoPages('/Rotate 9 0 R', '', '', [{ num: 9, body: '270' }]), 'node');
    const inStream = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 /MediaBox [0 0 200 300] >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /Rotate 9 0 R /Contents 4 0 R >>' },
        { num: 4, dict: '', stream: '0 0 1 rg 30 200 40 40 re f\n' },
        { num: 5, body: '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>' },
      ],
      objectStreams: [{ num: 10, members: [{ num: 9, body: '180' }] }],
      xref: 'stream',
    });
    await stamped(inStream, 'object stream');
  });

  it('absent from the page and every node above it', async () => {
    await stamped(twoPages('', ''), 'absent');
  });

  it('a value of the wrong form that a usable /Rotate on the page overrides', async () => {
    await stamped(twoPages('/Rotate 90.0', '/Rotate 90', '/Rotate 0'), '90 over 90.0');
    await stamped(twoPages('/Rotate null', '/Rotate 90', '/Rotate 0'), '90 over null');
    await stamped(twoPages('/Rotate 99 0 R', '/Rotate 90', '/Rotate 0'), '90 over a reference to nothing');
    await stamped(twoPages('/Rotate 2147483700', '/Rotate 90', '/Rotate 0'), '90 over one beyond 32 bits');
  });
});

test('the reason is the documented text', () => {
  expect(PAGE_TREE_REASONS.rotate).toBe('a page whose /Rotate is not an integer multiple of 90');
});
