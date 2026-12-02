// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The four cases an upload check needs first: bytes that only look like JavaScript are not counted; a real
// JavaScript action, an embedded file and an XFA form are.

import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { inspect } from '../src/index.ts';
import { doc, latin1, text } from './support/build.ts';
import { expectActive } from './support/kinds.ts';

describe('what an upload check needs', () => {
  it('does not count /JS and /JavaScript that are only bytes inside a compressed stream', async () => {
    // A stored (level 0) deflate block keeps its input as it is, so the raw file contains the bytes
    // "/JavaScript" and "/JS" although no object in it is JavaScript.
    const content = latin1('BT /F1 12 Tf 72 712 Td (/S /JavaScript /JS \\(app.alert\\(1\\)\\)) Tj ET\n<< /S /JavaScript /JS (x) >>');
    const stored = new Uint8Array(deflateSync(content, { level: 0 }));
    const bytes = doc({
      page: '/Contents 4 0 R',
      objects: [
        { num: 4, dict: '/Filter /FlateDecode', stream: stored },
        { num: 5, dict: '/Type /XObject /Subtype /Image /Width 4 /Height 4 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /FlateDecode', stream: new Uint8Array(deflateSync(latin1('/JavaScript/JS/AA/OpenAction'), { level: 0 })) },
      ],
    });
    expect(text(bytes)).toContain('/JavaScript');
    expect(text(bytes)).toContain('/JS');
    const result = await inspect(bytes);
    expectActive(result, {});
    expect(result.pages).toBe(1);
  });

  it('counts a JavaScript action in the names tree (pdf-lib, object streams)', async () => {
    const d = await PDFDocument.create();
    d.addPage();
    d.addJavaScript('main', 'app.alert("SECRET-SCRIPT")');
    const bytes = await d.save();
    const result = await inspect(bytes);
    expect(result.active.javascript).toBe(1);
    expect(result.structure.objectStreams).toBe(true);
    expect(result.structure.xrefStreams).toBe(true);
  });

  it('counts an embedded file (pdf-lib)', async () => {
    const d = await PDFDocument.create();
    d.addPage();
    await d.attach(latin1('SECRET-FILE-CONTENT'), 'SECRET-file.txt', { mimeType: 'text/plain' });
    for (const useObjectStreams of [true, false]) {
      const result = await inspect(await d.save({ useObjectStreams }));
      expectActive(result, { embeddedFile: 1 });
    }
  });

  it('counts an XFA form', async () => {
    const d = await PDFDocument.create();
    d.addPage();
    d.getForm().createTextField('name').addToPage(d.getPage(0), { x: 10, y: 10, width: 100, height: 20 });
    const xfa = d.context.flateStream('<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"><template/></xdp:xdp>');
    d.catalog.getOrCreateAcroForm().dict.set(PDFName.of('XFA'), d.context.register(xfa));
    d.setTitle('SECRET-TITLE');
    d.catalog.set(PDFName.of('Lang'), PDFString.of('en'));
    // pdf-lib drops XFA whenever it reads the form, which saving does unless appearances are left alone.
    const result = await inspect(await d.save({ updateFieldAppearances: false }));
    expectActive(result, { xfa: 1 });
  });
});
