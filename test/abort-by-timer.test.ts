// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// An abort sent by a timer while the library works on a long input ends the call with ABORTED, for every operation that
// runs through the work driver: open and inspect, reading a page image, merge (also with PDF/A inputs), the merger's
// add and finish, stamp, and imageToPdf of a JPEG; and for imageToPdf of a PNG, which reads in steps of its own. These
// tests run on the real clock and look only at how the call ends, never at how often a signal was read or how long the
// call took, so the speed of the machine cannot turn them red.
//
// Each call below, left alone, would end later with another error that is certain to come: a limit set a little under
// what the input needs, or, for the images, a fault the reader meets only near the end of the input (the checked
// counts and the place of the fault do not depend on speed). So a call that ends with ABORTED was stopped by the timer
// while it worked, which needs the work to give the event loop a turn in the middle: for the calls through the work
// driver, the driver's turn after each slice, so a driver that never gave one would let them run on to their error;
// for the PNG, its own steps or the turns its decompression takes; the second PNG below has no compressed data to
// decode at all, only a very long run of empty chunks, so only the PNG reader's own turn after each slice can stop it.
// The merger's finish has no later error of its own and is checked only for its outcome.

import { crc32 } from 'node:zlib';
import { createMerger, imageToPdf, inspect, merge, open, readPageImage, stamp } from '../src/index.ts';
import { bigRgbaPng } from './support/images.ts';
import { letter } from './support/letters.ts';
import { pdfaInvoice } from './support/pdfa.ts';
import { LETTER } from './support/shop.ts';
import { expectCode } from './support/tools.ts';

/** A long input: thousands of pages, so that its reading and copying take far longer than the 8 ms a slice of work lasts. */
const PAGES = 8000;
const LONG = letter({ title: 'Statement', pages: PAGES });
const LONG_PDFA = pdfaInvoice({ title: 'Invoice 9001', pages: PAGES });
const OWN = { maxPages: 20_000 };

/** A JPEG of three million comment segments and nothing after them: the reading ends with an error at the very end. */
const MARKERS = (() => {
  const segments = 3_000_000;
  const out = new Uint8Array(2 + segments * 6);
  out.set([0xff, 0xd8]);
  for (let i = 0; i < segments; i += 1) out.set([0xff, 0xfe, 0, 4, 1, 2], 2 + i * 6);
  return out;
})();

/** A PNG whose compressed data is damaged near its end, with the chunk's checksum made right: it is found when the data is decoded. */
const BAD_PNG = (() => {
  const png = bigRgbaPng(1500, 1500);
  const at = 8 + 25; // the first (and only) IDAT chunk: after the signature and the 25 bytes of IHDR
  const length = new DataView(png.buffer, png.byteOffset + at).getUint32(0);
  png[at + 8 + Math.floor(length * 0.99)] ^= 0xff;
  new DataView(png.buffer, png.byteOffset).setUint32(at + 8 + length, crc32(png.subarray(at + 4, at + 8 + length)));
  return png;
})();

/** A PNG of a valid header, then a million empty private chunks with right checksums, and no end chunk: it ends with an error at the very end. */
const CHUNKS_PNG = (() => {
  const chunks = 1_000_000;
  const ihdr = new Uint8Array(25);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, 13);
  ihdr.set([0x49, 0x48, 0x44, 0x52], 4); // IHDR
  view.setUint32(8, 1); // width
  view.setUint32(12, 1); // height
  ihdr.set([8, 0, 0, 0, 0], 16); // 8 bits, grey, no interlace
  view.setUint32(21, crc32(ihdr.subarray(4, 21)));
  const empty = new Uint8Array(12);
  empty.set([0x70, 0x72, 0x56, 0x74], 4); // prVt: ancillary and private, so it is skipped
  new DataView(empty.buffer).setUint32(8, crc32(empty.subarray(4, 8)));
  const out = new Uint8Array(8 + ihdr.length + chunks * 12);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  out.set(ihdr, 8);
  for (let i = 0; i < chunks; i += 1) out.set(empty, 33 + i * 12);
  return out;
})();

/** An abort that a timer sends 1 ms after the call starts. */
function byTimer(): { signal: AbortSignal; stop: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1);
  return { signal: controller.signal, stop: () => clearTimeout(timer) };
}

/** Expects `call` to end with ABORTED when a timer aborts it, and with `limit` when nothing does. */
async function expectStoppedByTimer(call: (signal?: AbortSignal) => Promise<unknown>, limit: string): Promise<void> {
  const alone = await expectCode(call(), 'LIMIT_EXCEEDED');
  expect(alone.details).toMatchObject({ limit });
  await expectAborted(call);
}

/** Expects `call` to end with ABORTED when a timer aborts it 1 ms after it starts. */
async function expectAborted(call: (signal?: AbortSignal) => Promise<unknown>): Promise<void> {
  const timer = byTimer();
  try {
    await expectCode(call(timer.signal), 'ABORTED');
  } finally {
    timer.stop();
  }
}

describe('an abort sent by a timer while a long input is worked on', () => {
  it('open ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => open(LONG, { signal, limits: { ...OWN, maxValues: 90_000 } }), 'maxValues');
  });

  it('inspect ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => inspect(LONG, { signal, limits: { ...OWN, maxValues: 90_000 } }), 'maxValues');
  });

  it('readPageImage ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => readPageImage(LONG, { signal, limits: { ...OWN, maxValues: 90_000 } }), 'maxValues');
  });

  it('merge ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => merge([LONG, LETTER], { signal, limits: { ...OWN, maxMergedObjects: 14_000 } }), 'maxMergedObjects');
  });

  it('merge of PDF/A inputs ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => merge([LONG_PDFA, LETTER], { signal, limits: { ...OWN, maxMergedObjects: 14_000 } }), 'maxMergedObjects');
  });

  it('a merger add ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => createMerger({ limits: { ...OWN, maxMergedObjects: 14_000 } }).add(LONG, { signal }), 'maxMergedObjects');
  });

  it('stamp ends with ABORTED, not with the limit it would reach', async () => {
    await expectStoppedByTimer((signal) => stamp(LONG, { text: 'x', signal, limits: { ...OWN, maxValues: 90_000 } }), 'maxValues');
  });

  it('imageToPdf of a JPEG ends with ABORTED, not with the error it would reach', async () => {
    const alone = await expectCode(imageToPdf(MARKERS), 'IMAGE_INVALID');
    expect(alone.message).toContain('jpeg-markers');
    await expectAborted((signal) => imageToPdf(MARKERS, { signal }));
  });

  it('imageToPdf of a PNG ends with ABORTED, not with the error it would reach', async () => {
    const alone = await expectCode(imageToPdf(BAD_PNG), 'IMAGE_INVALID');
    expect(alone.message).toContain('png-data');
    await expectAborted((signal) => imageToPdf(BAD_PNG, { signal }));
  });

  it('imageToPdf of a PNG of empty chunks ends with ABORTED, not with the error it would reach', async () => {
    const alone = await expectCode(imageToPdf(CHUNKS_PNG), 'IMAGE_INVALID');
    expect(alone.message).toContain('png-chunks');
    await expectAborted((signal) => imageToPdf(CHUNKS_PNG, { signal }));
  });

  it('a merger finish ends with ABORTED and no data, and the merger can finish again', async () => {
    const m = createMerger({ limits: OWN });
    await m.add(LONG);
    const timer = byTimer();
    try {
      await expectCode(m.finish({ signal: timer.signal }), 'ABORTED');
    } finally {
      timer.stop();
    }
    expect((await m.finish()).bytes.length).toBeGreaterThan(0);
  });
});
