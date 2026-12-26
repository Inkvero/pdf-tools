// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The new version of a page holds its resources copied into one dictionary. Resources, or their /Font, that readers
// read differently (a stream where a dictionary belongs, an object of syntax readers read differently) would be
// written as this reading reads them, which some readers never did: the stamp refuses such a page.

import { stamp } from '../src/index.ts';
import { RESOURCES_READ_DIFFERENTLY } from '../src/stamp-page.ts';
import { buildPdf, latin1, text, type PdfObject } from './support/build.ts';
import { expectCode } from './support/tools.ts';

const T = 'Received 2026-12-22';
const IMAGE = '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8';

/** One page with resources `resources` (a body for object 5) and `more` objects; the page draws image /Im0. */
function page(resources: PdfObject, more: PdfObject[] = []): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources 5 0 R /Contents 4 0 R >>' },
      { num: 4, dict: '', stream: 'q 300 0 0 300 0 0 cm /Im0 Do Q' },
      resources,
      { num: 6, dict: IMAGE, stream: '\x80' },
      ...more,
    ],
  });
}

/** `bytes` with `from` replaced by `to` (the same length). */
function patch(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const t = text(bytes);
  if (from.length !== to.length || !t.includes(from)) throw new Error('bad patch');
  return latin1(t.replace(from, to));
}

test('resources that run on into the next object, read as a stream, are DAMAGED', async () => {
  // The resources' closing >> is lost: this reading (as pdf.js) skips the keys that are not names and takes the
  // next object's dictionary and stream as its own; other readers read the resources otherwise or not at all.
  const input = patch(page({ num: 5, body: '<< /XObject << /Im0 6 0 R >> >>' }), '/Im0 6 0 R >> >>\nendobj', '/Im0 6 0 R >> \xc5>\nendobj');
  const error = await expectCode(stamp(input, { text: T }), 'DAMAGED');
  expect(error.details).toMatchObject({ reason: RESOURCES_READ_DIFFERENTLY });
});

test('resources of syntax readers read differently are DAMAGED', async () => {
  // A byte above 127 before a key: a keyword of its own to this reading (skipped), the end of the object to MuPDF.
  const input = patch(page({ num: 5, body: '<< /XObject << /Im0 6 0 R >> >>' }), '/XObject << /Im0', '/XObject <<\xa2/Im0');
  const error = await expectCode(stamp(input, { text: T }), 'DAMAGED');
  expect(error.details).toMatchObject({ reason: RESOURCES_READ_DIFFERENTLY });
});

test('a /Font that is a stream, or of syntax readers read differently, is DAMAGED', async () => {
  const fontStream = page({ num: 5, body: '<< /XObject << /Im0 6 0 R >> /Font 7 0 R >>' }, [{ num: 7, dict: '/F1 8 0 R', stream: 'x' }, { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' }]);
  expect((await expectCode(stamp(fontStream, { text: T }), 'DAMAGED')).details).toMatchObject({ reason: RESOURCES_READ_DIFFERENTLY });
  const fontOdd = patch(page({ num: 5, body: '<< /XObject << /Im0 6 0 R >> /Font 7 0 R >>' }, [{ num: 7, body: '<< /F1 8 0 R >>' }, { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' }]), '<< /F1 8 0 R >>', '<<\xa2/F1 8 0 R >>');
  expect((await expectCode(stamp(fontOdd, { text: T }), 'DAMAGED')).details).toMatchObject({ reason: RESOURCES_READ_DIFFERENTLY });
});

test('resources every reader reads alike are stamped', async () => {
  const input = page({ num: 5, body: '<< /XObject << /Im0 6 0 R >> /Font 7 0 R >>' }, [{ num: 7, body: '<< /F1 8 0 R >>' }, { num: 8, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' }]);
  const { bytes } = await stamp(input, { text: T });
  expect(bytes.length).toBeGreaterThan(input.length);
});

test('the reason is the documented text', () => {
  expect(RESOURCES_READ_DIFFERENTLY).toBe('page resources that readers read differently');
});
