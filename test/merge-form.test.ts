// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The form a merge accepts: every row of the key tables, and each kind of content the form names, refused with its
// code and reason, kept as written, or left out and reported. Each input under test is merged between two business
// letters, so that `details.input` is 1.

import { createMerger, merge, type MergeOptions } from '../src/index.ts';
import { CATALOG_KEYS, PAGE_KEYS } from '../src/mergeable.ts';
import { PdfDict, PdfName, PdfRef, type PdfValue } from '../src/values.ts';
import { appendUpdate, buildPdf, text, type PdfObject } from './support/build.ts';
import { attachmentDoc } from './support/attachments.ts';
import { readBack } from './support/letters.ts';
import { LETTER, pageNum, shop } from './support/shop.ts';
import { expectCode, hasTool, runOn } from './support/tools.ts';

const between = (input: Uint8Array, options?: MergeOptions) => merge([LETTER, input, LETTER], options);

/** Expects the input to be refused with `code`, and these details. */
async function refused(input: Uint8Array, code: 'NOT_MERGEABLE' | 'DAMAGED' | 'ENCRYPTED', details: Record<string, unknown>): Promise<void> {
  const e = await expectCode(between(input), code);
  expect(e.details).toEqual({ input: 1, ...details });
}

/** What is left out of the input, when it merges. */
async function dropped(input: Uint8Array): Promise<unknown[]> {
  return (await between(input)).report.inputs[1].dropped;
}

const refOf = (v: PdfValue | undefined): PdfRef => {
  expect(v).toBeInstanceOf(PdfRef);
  return v as PdfRef;
};

/** The merged file's page `i`, as read back. */
async function pageOf(bytes: Uint8Array, i: number): Promise<{ page: PdfDict; back: Awaited<ReturnType<typeof readBack>> }> {
  const back = await readBack(bytes);
  return { page: back.pages[i].node, back };
}

/** A value for each catalog key the table drops or refuses, with the objects it needs. */
const CATALOG_VALUES: Record<string, { value: string; objects?: PdfObject[] }> = {
  Version: { value: '/1.7' },
  Extensions: { value: '<< /ADBE << /BaseVersion /1.7 /ExtensionLevel 3 >> >>' },
  PageLabels: { value: '<< /Nums [0 << /S /D >>] >>' },
  Dests: { value: `<< /summary [${pageNum(0)} 0 R /Fit] >>` },
  Outlines: { value: '<< /Type /Outlines /Count 0 >>' },
  Threads: { value: '[]' },
  ViewerPreferences: { value: '<< /DisplayDocTitle true >>' },
  PageLayout: { value: '/OneColumn' },
  PageMode: { value: '/UseOutlines' },
  PieceInfo: { value: '<< /ExampleShop << /LastModified (D:20260101000000Z) /Private 1 >> >>' },
  AF: { value: '[]' },
  StructTreeRoot: { value: '<< /Type /StructTreeRoot >>' },
  MarkInfo: { value: '<< /Marked true >>' },
  Metadata: { value: '10 0 R', objects: [{ num: 10, dict: '/Type /Metadata /Subtype /XML', stream: '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"/><?xpacket end="w"?>' }] },
  OutputIntents: { value: '[]' },
  Lang: { value: '(en-GB)' },
  NeedsRendering: { value: 'true' },
  AA: { value: '<< >>' },
  OCProperties: { value: '<< /OCGs [] /D << >> >>' },
  Perms: { value: '<< >>' },
  DSS: { value: '<< >>' },
  Legal: { value: '<< >>' },
  URI: { value: '<< /Base (https://shop.example/) >>' },
  Collection: { value: '<< /Type /Collection >>' },
  Requirements: { value: '[]' },
  DPartRoot: { value: '<< >>' },
  SpiderInfo: { value: '<< >>' },
};

/** A value for each page key, with the objects it needs. */
const PAGE_VALUES: Record<string, string> = {
  LastModified: '(D:20260101000000Z)',
  CropBox: '[10 10 585 831]',
  Rotate: '90',
  BleedBox: '[0 0 595.28 841.89]',
  TrimBox: '[0 0 595.28 841.89]',
  ArtBox: '[0 0 595.28 841.89]',
  BoxColorInfo: '<< >>',
  Group: '<< /S /Transparency /CS /DeviceRGB >>',
  Annots: '[]',
  Tabs: '/S',
  UserUnit: '1',
  VP: '[]',
  Dur: '5',
  Trans: '<< /S /R >>',
  ID: '<0102>',
  PZ: '1',
  TemplateInstantiated: '/OrderForm',
  Thumb: '<< >>',
  B: '[]',
  PieceInfo: '<< >>',
  Metadata: '<< >>',
  AF: '[]',
  StructParents: '0',
  AA: '<< >>',
  SeparationInfo: '<< >>',
  PresSteps: '<< >>',
  OutputIntents: '[]',
  DPart: '<< >>',
};

describe('the catalog keys', () => {
  for (const [key, rule] of CATALOG_KEYS) {
    if (rule.do === 'keep') {
      it(`keeps /${key} (the merged file has a catalog of its own)`, async () => {
        const { back } = await pageOf((await between(shop())).bytes, 0);
        expect(back.catalog.has(key)).toBe(true);
      });
      continue;
    }
    if (rule.do === 'look') continue;
    const { value, objects } = CATALOG_VALUES[key]!;
    const input = shop({ catalog: `/${key} ${value}`, objects });
    if (rule.do === 'drop') {
      it(`leaves out /${key} and reports it as ${rule.kind} (${rule.reason})`, async () => {
        const result = await between(input);
        expect(result.report.inputs[1].dropped).toEqual([{ kind: rule.kind, reason: rule.reason, count: 1 }]);
        expect((await readBack(result.bytes)).catalog.has(key)).toBe(false);
      });
    } else {
      it(`refuses /${key}: NOT_MERGEABLE, ${rule.reason}`, async () => {
        await refused(input, 'NOT_MERGEABLE', { reason: rule.reason, key });
      });
    }
  }

  it('refuses a key in no table, without naming it', async () => {
    await refused(shop({ catalog: '/ShopSettings << /Theme /Blue >>' }), 'NOT_MERGEABLE', { reason: 'catalog-key' });
  });

  it('has a value for every key it tests', () => {
    for (const [key, rule] of CATALOG_KEYS) if (rule.do === 'drop' || rule.do === 'refuse') expect(CATALOG_VALUES[key], key).toBeDefined();
  });
});

describe('the page keys', () => {
  for (const [key, rule] of PAGE_KEYS) {
    const value = PAGE_VALUES[key];
    if (value === undefined) {
      // Every page has them: /Type, /Parent, /Resources, /MediaBox and /Contents.
      it(`keeps /${key}`, async () => {
        const { page } = await pageOf((await between(shop())).bytes, 1);
        expect(page.has(key)).toBe(true);
      });
      continue;
    }
    const input = shop({ page: `/${key} ${value}` });
    if (rule.do === 'keep') {
      it(`keeps /${key} as it is`, async () => {
        const result = await between(input);
        expect(result.report.inputs[1].dropped).toEqual([]);
        const { page } = await pageOf(result.bytes, 1);
        expect(page.has(key)).toBe(true);
      });
    } else if (rule.do === 'drop') {
      it(`leaves out /${key} and reports it as ${rule.kind} (${rule.reason})`, async () => {
        const result = await between(input);
        expect(result.report.inputs[1].dropped).toEqual([{ kind: rule.kind, reason: rule.reason, count: 1 }]);
        const { page } = await pageOf(result.bytes, 1);
        expect(page.has(key)).toBe(false);
      });
    } else if (rule.do === 'refuse') {
      it(`refuses /${key}: NOT_MERGEABLE, ${rule.reason}`, async () => {
        await refused(input, 'NOT_MERGEABLE', { reason: rule.reason, key });
      });
    }
  }

  it('refuses a key in no table, without naming it', async () => {
    await refused(shop({ page: '/ShopStamp (paid)' }), 'NOT_MERGEABLE', { reason: 'page-key' });
  });

  it('counts a page entry left out once per page', async () => {
    const result = await between(shop({ pages: 3, page: '/StructParents 0 /Thumb << >>' }));
    expect(result.report.inputs[1].dropped).toEqual([
      { kind: 'structure', reason: 'structure', count: 1 },
      { kind: 'thumbnails', reason: 'page-data', count: 1 },
    ]);
  });
});

describe('the names, the open action and the form of the catalog', () => {
  it('leaves out an empty name tree without a report entry', async () => {
    expect(await dropped(shop({ catalog: '/Names << /Dests << /Names [] >> /EmbeddedFiles << >> >>' }))).toEqual([]);
  });

  it('leaves out named destinations and other name trees, and reports them', async () => {
    const input = shop({ catalog: `/Names << /Dests << /Names [(summary) [${pageNum(0)} 0 R /Fit]] >> /AP << /Names [(stamp) 10 0 R] >> >>`, objects: [{ num: 10, dict: '/Type /XObject /Subtype /Form /BBox [0 0 10 10]', stream: '' }] });
    expect(await dropped(input)).toEqual([
      { kind: 'named-destinations', reason: 'document-level', count: 1 },
      { kind: 'name-trees', reason: 'document-level', count: 1 },
    ]);
  });

  it('leaves out attachments and names them', async () => {
    const invoice = attachmentDoc({ attachments: [{ name: 'invoice-1001.xml' }, { name: 'terms.txt', mediaType: 'text/plain', content: 'Terms of Example Shop' }] });
    const result = await between(invoice);
    const report = result.report.inputs[1];
    expect(report.dropped).toEqual([{ kind: 'attachments', reason: 'document-level', count: 2 }]);
    expect(report.attachments).toEqual(['invoice-1001.xml', 'terms.txt']);
    expect(text(result.bytes)).not.toContain('EmbeddedFile');
  });

  it('refuses a script in the names', async () => {
    await refused(shop({ catalog: '/Names << /JavaScript << /Names [(init) 10 0 R] >> >>', objects: [{ num: 10, body: '<< /S /JavaScript /JS (app.alert\\(1\\)) >>' }] }), 'NOT_MERGEABLE', { reason: 'active-content' });
  });

  it('leaves out an open action that is a destination or a go-to action, and refuses any other', async () => {
    for (const action of [`[${pageNum(0)} 0 R /Fit]`, `<< /S /GoTo /D [${pageNum(0)} 0 R /Fit] >>`, '(summary)']) {
      expect(await dropped(shop({ catalog: `/OpenAction ${action}` }))).toEqual([{ kind: 'open-action', reason: 'document-level', count: 1 }]);
    }
    await refused(shop({ catalog: '/OpenAction << /S /Named /N /Print >>' }), 'NOT_MERGEABLE', { reason: 'action' });
    await refused(shop({ catalog: `/OpenAction << /S /GoTo /D [${pageNum(0)} 0 R /Fit] /Next << /S /Named /N /Print >> >>` }), 'NOT_MERGEABLE', { reason: 'action' });
    await refused(shop({ catalog: '/OpenAction << /S /JavaScript /JS (print\\(\\)) >>' }), 'NOT_MERGEABLE', { reason: 'active-content' });
  });

  it('leaves out a form without fields without a report entry, and refuses a form with fields', async () => {
    expect(await dropped(shop({ catalog: '/AcroForm << /Fields [] /DA (/Helv 0 Tf 0 g) >>' }))).toEqual([]);
    const field = { num: 10, body: '<< /FT /Tx /T (customer) /V (Example Customer) >>' };
    await refused(shop({ catalog: '/AcroForm << /Fields [10 0 R] >>', objects: [field] }), 'NOT_MERGEABLE', { reason: 'form' });
  });

  it('leaves out the Info dictionary and reports it', async () => {
    const input = shop({ trailer: '/Info 10 0 R', objects: [{ num: 10, body: '<< /Title (Invoice 1001) /Producer (Example Shop) >>' }] });
    const result = await between(input);
    expect(result.report.inputs[1].dropped).toEqual([{ kind: 'document-info', reason: 'document-level', count: 1 }]);
    expect(text(result.bytes)).not.toContain('Invoice 1001');
  });
});

describe('what the pages reach', () => {
  const linked = (annotation: string, objects: PdfObject[] = []): Uint8Array =>
    shop({ pages: 2, page: '/Annots [10 0 R]', objects: [{ num: 10, body: `<< /Type /Annot /Subtype /Link /Rect [72 600 300 620] ${annotation} >>` }, ...objects] });

  it('keeps links to a page of the same input, with the page reference rewritten, and links to the web', async () => {
    for (const link of [`/Dest [${pageNum(1)} 0 R /Fit]`, `/A << /S /GoTo /D [${pageNum(1)} 0 R /XYZ 0 800 0] >>`]) {
      const result = await between(linked(link));
      expect(result.report.inputs[1].dropped).toEqual([]);
      const { page, back } = await pageOf(result.bytes, 1);
      const annotation = back.reader.resolve((page.get('Annots') as PdfValue[])[0]) as PdfDict;
      const dest = (annotation.get('Dest') ?? (back.reader.resolve(annotation.get('A')) as PdfDict).get('D')) as PdfValue[];
      expect(refOf(dest[0]).num).toBe(refOf(back.pages[2].via).num);
    }
    const web = await between(linked('/A << /S /URI /URI (https://shop.example/orders/1001) >>'));
    expect(web.report.inputs[1].dropped).toEqual([]);
    expect(text(web.bytes)).toContain('/URI');
    // A link whose address is not an ordinary web link (counted under uriOther) is accepted as before.
    const other = await between(linked('/A << /S /URI /URI (file://host/share/terms.pdf) >>'));
    expect(other.report.inputs[1].dropped).toEqual([]);
  });

  it('leaves out a link to a named destination, and reports it', async () => {
    for (const link of ['/Dest (summary)', '/Dest /summary', '/A << /S /GoTo /D (summary) >>']) {
      const result = await between(linked(link));
      expect(result.report.inputs[1].dropped).toEqual([{ kind: 'link-destinations', reason: 'named-destination', count: 1 }]);
      const { page, back } = await pageOf(result.bytes, 1);
      const annotation = back.reader.resolve((page.get('Annots') as PdfValue[])[0]) as PdfDict;
      expect(annotation.has('Dest') || annotation.has('A')).toBe(false);
      expect(annotation.has('Rect')).toBe(true);
    }
  });

  it('refuses links to other files, to programs, and other actions', async () => {
    await refused(linked('/A << /S /GoToR /F (terms.pdf) /D [0 /Fit] >>'), 'NOT_MERGEABLE', { reason: 'active-content' });
    await refused(linked('/A << /S /Launch /F (setup.exe) >>'), 'NOT_MERGEABLE', { reason: 'active-content' });
    await refused(linked('/A << /S /Named /N /NextPage >>'), 'NOT_MERGEABLE', { reason: 'action' });
    await refused(linked('/A << /S /URI /URI (https://shop.example/) /Next << /S /Named /N /Print >> >>'), 'NOT_MERGEABLE', { reason: 'action' });
    // A destination that is not a page of the input.
    await refused(linked('/Dest [3 0 R /Fit]'), 'NOT_MERGEABLE', { reason: 'action' });
    await refused(linked('/Dest [0 /Fit]'), 'NOT_MERGEABLE', { reason: 'action' });
  });

  it('keeps other annotations without actions, with /P rewritten and the popup kept', async () => {
    const input = shop({
      page: '/Annots [10 0 R 11 0 R]',
      objects: [
        { num: 10, body: `<< /Type /Annot /Subtype /Square /Rect [72 500 300 560] /C [1 0 0] /P ${pageNum(0)} 0 R /Contents (Checked by the shop) /Popup 11 0 R >>` },
        { num: 11, body: '<< /Type /Annot /Subtype /Popup /Rect [300 500 400 560] /Parent 10 0 R >>' },
      ],
    });
    const result = await between(input);
    expect(result.report.inputs[1].dropped).toEqual([]);
    const { page, back } = await pageOf(result.bytes, 1);
    const [square, popup] = (page.get('Annots') as PdfValue[]).map((a) => back.reader.resolve(a) as PdfDict);
    expect(refOf(square.get('P')).num).toBe(refOf(back.pages[1].via).num);
    expect(refOf(square.get('Popup')).num).toBe(refOf((page.get('Annots') as PdfValue[])[1]).num);
    expect(refOf(popup.get('Parent')).num).toBe(refOf((page.get('Annots') as PdfValue[])[0]).num);
  });

  it('refuses an annotation with an action, a widget, a file attachment and additional actions', async () => {
    await refused(shop({ page: '/Annots [10 0 R]', objects: [{ num: 10, body: '<< /Type /Annot /Subtype /Text /Rect [0 0 20 20] /A << /S /URI /URI (https://shop.example/) >> >>' }] }), 'NOT_MERGEABLE', { reason: 'action' });
    await refused(shop({ page: '/Annots [10 0 R]', objects: [{ num: 10, body: '<< /Type /Annot /Subtype /Widget /Rect [0 0 20 20] >>' }] }), 'NOT_MERGEABLE', { reason: 'form' });
    await refused(attachmentDoc({ attachments: [{ name: 'receipt.txt', mediaType: 'text/plain', content: 'Paid', onAnnotation: true }] }), 'NOT_MERGEABLE', { reason: 'attachment' });
    await refused(shop({ page: '/Annots [10 0 R]', objects: [{ num: 10, body: `<< /Type /Annot /Subtype /Square /Rect [0 0 20 20] /AA << /E << /S /GoTo /D [${pageNum(0)} 0 R /Fit] >> >> >>` }] }), 'NOT_MERGEABLE', { reason: 'action' });
  });

  it('refuses optional content, in a page resource or as a property list', async () => {
    const group = { num: 11, body: '<< /Type /OCG /Name (Prices) >>' };
    await refused(shop({ resources: '/XObject << /Stamp 10 0 R >>', objects: [{ num: 10, dict: '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /OC 11 0 R', stream: '' }, group] }), 'NOT_MERGEABLE', { reason: 'optional-content' });
    await refused(shop({ resources: '/Properties << /MC0 11 0 R >>', objects: [group] }), 'NOT_MERGEABLE', { reason: 'optional-content' });
  });

  it('refuses a signature anywhere in the file, before anything else', async () => {
    const signature = { num: 10, body: '<< /Type /Sig /Filter /Adobe.PPKLite /ByteRange [0 10 20 10] /Contents <00> >>' };
    await refused(shop({ objects: [signature] }), 'NOT_MERGEABLE', { reason: 'signature' });
    const field = { num: 11, body: '<< /FT /Sig /T (Approved) /V 10 0 R >>' };
    await refused(shop({ catalog: '/AcroForm << /Fields [11 0 R] /SigFlags 3 >>', objects: [signature, field] }), 'NOT_MERGEABLE', { reason: 'signature' });
  });

  it('refuses active content anywhere in the file', async () => {
    await refused(shop({ objects: [{ num: 10, body: '<< /S /JavaScript /JS (app.alert\\(1\\)) >>' }] }), 'NOT_MERGEABLE', { reason: 'active-content' });
  });

  it('refuses an encrypted file, also one with an empty user password', async () => {
    await refused(shop({ encrypt: { user: '', owner: 'Example Shop' } }), 'ENCRYPTED', { revision: 6 });
  });

  it('leaves out associated files of an object the pages reach, and names the files', async () => {
    // A form the page draws, with the invoice data associated with it.
    const input = shop({ resources: '/XObject << /Logo 40 0 R >>', objects: [{ num: 40, dict: '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /AF [20 0 R]', stream: '' }, ...embedded()] });
    const result = await between(input);
    expect(result.report.inputs[1].dropped).toEqual([{ kind: 'attachments', reason: 'page-data', count: 1 }]);
    expect(result.report.inputs[1].attachments).toEqual(['invoice-1001.xml']);
    expect(text(result.bytes)).not.toContain('invoice-1001');
  });

  it('leaves out the logical structure and keeps the marked content in the page', async () => {
    const content = 'BT /P <</MCID 0>> BDC /F1 12 Tf 72 760 Td (Invoice 1001) Tj EMC ET\n';
    const input = shop({
      content,
      catalog: '/StructTreeRoot 10 0 R /MarkInfo << /Marked true >>',
      page: '/StructParents 0',
      objects: [
        { num: 10, body: '<< /Type /StructTreeRoot /K 11 0 R /ParentTree << /Nums [0 [11 0 R]] >> >>' },
        { num: 11, body: `<< /Type /StructElem /S /P /P 10 0 R /Pg ${pageNum(0)} 0 R /K 0 >>` },
      ],
    });
    const result = await between(input);
    expect(result.report.inputs[1].dropped).toEqual([{ kind: 'structure', reason: 'structure', count: 3 }]);
    const { page, back } = await pageOf(result.bytes, 1);
    expect(text((back.reader.resolve(page.get('Contents')) as PdfDict).stream!.data)).toBe(content);
    expect(text(result.bytes)).not.toContain('StructElem');
  });
});

/** An embedded file (stream 21) and its file specification (20). */
function embedded(): PdfObject[] {
  return [
    { num: 20, body: '<< /Type /Filespec /F (invoice-1001.xml) /UF (invoice-1001.xml) /AFRelationship /Data /EF << /F 21 0 R /UF 21 0 R >> >>' },
    { num: 21, dict: '/Type /EmbeddedFile /Subtype /text#2Fxml', stream: '<Invoice/>' },
  ];
}

describe('damage, updates and object streams', () => {
  const property = (body: string): Uint8Array => shop({ resources: '/Properties << /MC0 10 0 R >>', objects: [{ num: 10, body }] });
  const contentWith = (o: Partial<PdfObject>, objects: PdfObject[] = []): Uint8Array =>
    shop({ contentObject: { num: 0, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Example Shop) Tj ET\n', ...o }, objects });

  it('refuses a file that had to be repaired, hidden objects, an object that cannot be decoded and an irregular page tree', async () => {
    await refused(contentWith({ length: 5 }), 'DAMAGED', { reason: 'repaired file' });
    await refused(shop({ resources: '/Properties << /MC0 10 0 R >>', objects: [{ num: 10, dict: '', stream: '9 0 obj\n<< /Note (x) >>\nendobj\n' }] }), 'DAMAGED', { reason: 'hidden objects' });
    await refused(property('<< /Inner << /Length 3 >>\nstream\nabc\nendstream\n>>'), 'DAMAGED', { reason: 'undecodable object' });
    await refused(shop({ tree: '/Count 2' }), 'DAMAGED', { reason: 'irregular page tree' });
  });

  it('refuses an object the pages reach that readers read differently', async () => {
    await refused(property('<< /Note (Example Shop\\q) >>'), 'DAMAGED', { reason: 'irregular syntax' });
    await refused(property('<< /Note 3 0R >>'), 'DAMAGED', { reason: 'irregular syntax' });
    // A stream whose /Length, given by reference, ends before `endstream`.
    await refused(contentWith({ length: '11 0 R' }, [{ num: 11, body: '30' }]), 'DAMAGED', { reason: 'more than one reading' });
    // A /Length that is no number.
    await refused(contentWith({ length: '11 0 R' }, [{ num: 11, body: '/Long' }]), 'DAMAGED', { reason: 'stream length' });
  });

  it('refuses a reference under another generation than the object in force, and merges the same file with matching ones', async () => {
    const font = (ref: string, tree: string): Uint8Array =>
      buildPdf({
        objects: [
          { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { num: 2, body: `<< /Type /Pages /Kids [${tree}] /Count 1 >>` },
          { num: 3, gen: 1, body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 ${ref} >> >> /Contents 4 0 R >>` },
          { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Example Shop) Tj ET\n' },
          { num: 5, gen: 2, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
        ],
      });
    // An object the page reaches, and the page itself in the page tree.
    await refused(font('5 0 R', '3 1 R'), 'DAMAGED', { reason: 'wrong generation' });
    await refused(font('5 2 R', '3 0 R'), 'DAMAGED', { reason: 'wrong generation' });
    // A stream's /Length given by reference.
    await refused(contentWith({ length: '11 0 R' }, [{ num: 11, gen: 1, body: '44' }]), 'DAMAGED', { reason: 'wrong generation' });
    const result = await between(font('5 2 R', '3 1 R'));
    expect(result.report.inputs[1].dropped).toEqual([]);
    const { page, back } = await pageOf(result.bytes, 1);
    const f1 = ((back.reader.resolve(page.get('Resources')) as PdfDict).get('Font') as PdfDict).get('F1');
    expect((back.reader.resolve(f1) as PdfDict).get('BaseFont')).toEqual(new PdfName('Helvetica'));
    // A real where a page's rotation is wanted is read as 90 by some readers and as 0 by others.
    await refused(shop({ page: '/Rotate 90.0' }), 'DAMAGED', { reason: 'page attribute' });
  });

  it('copies the data a /Length given by reference gives, without the end of line before endstream', async () => {
    const data = 'BT /F1 12 Tf 72 760 Td (Example Shop) Tj ET\n';
    const result = await between(contentWith({ length: '11 0 R' }, [{ num: 11, body: String(data.length) }]));
    const { page, back } = await pageOf(result.bytes, 1);
    expect(text((back.reader.resolve(page.get('Contents')) as PdfDict).stream!.data)).toBe(data);
  });

  it('keeps an updated file: only the objects in force, with the definitions left behind counted', async () => {
    const first = shop({ content: 'BT /F1 12 Tf 72 760 Td (Draft invoice) Tj ET\n' });
    const updated = appendUpdate(first, { objects: [{ num: pageNum(0) + 1, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Final invoice) Tj ET\n' }] });
    const result = await between(updated);
    expect(result.report.inputs[1]).toMatchObject({ dropped: [], replacedDefinitions: 1 });
    expect(text(result.bytes)).toContain('Final invoice');
    expect(text(result.bytes)).not.toContain('Draft invoice');
  });

  it('reads object streams and cross-reference streams, and writes plain objects', async () => {
    const input = shop({ objectStreams: [{ num: 50, members: [{ num: 60, body: '<< /Note /InAnObjectStream >>' }] }], resources: '/Properties << /MC0 60 0 R >>' });
    const result = await between(input);
    expect(text(result.bytes)).toContain('/InAnObjectStream');
    expect(text(result.bytes)).not.toMatch(/ObjStm|XRef/);
  });
});

describe('the further rules', () => {
  it('takes numbers of many digits as they are read (D1)', async () => {
    // (An integer past 2^53 is syntax readers read differently, refused as damage by the reader's own rule.)
    const result = await between(shop({ resources: '/Properties << /MC0 << /Ratio 0.12345678901234567890123 /Long 123456789012.123456789 >> >>' }));
    expect(result.report.inputs[1].dropped).toEqual([]);
    const { page, back } = await pageOf(result.bytes, 1);
    const list = ((back.reader.resolve(page.get('Resources')) as PdfDict).get('Properties') as PdfDict).get('MC0') as PdfDict;
    expect(list.get('Ratio')).toBe(Number('0.12345678901234567890123'));
    expect(list.get('Long')).toBe(Number('123456789012.123456789'));
  });

  it('refuses a reference to the catalog or a page tree node from what the pages reach (D2)', async () => {
    await refused(shop({ resources: '/Properties << /MC0 << /Back 1 0 R >> >>' }), 'NOT_MERGEABLE', { reason: 'page-tree-reference' });
    await refused(shop({ resources: '/Properties << /MC0 << /Up 2 0 R >> >>' }), 'NOT_MERGEABLE', { reason: 'page-tree-reference' });
  });

  it('refuses a page without a media box, and writes empty resources for a page without any (D3)', async () => {
    await refused(shop({ mediaBox: '' }), 'DAMAGED', { reason: 'no media box' });
    await refused(shop({ mediaBox: '/MediaBox [0 0 612]' }), 'DAMAGED', { reason: 'no media box' });
    // A media box on the page tree is the page's.
    expect(await dropped(shop({ mediaBox: '', tree: '/MediaBox [0 0 612 792]' }))).toEqual([]);
    const result = await between(shop({ ownResources: '', content: '' }));
    expect(result.report.inputs[1].dropped).toEqual([]);
    const { page, back } = await pageOf(result.bytes, 1);
    expect((back.reader.resolve(page.get('Resources')) as PdfDict).entries).toEqual([]);
  });

  it('takes an attribute given as null from the node above (D3)', async () => {
    const result = await between(shop({ ownResources: '/Resources null', tree: '/Resources << /Font << /F1 3 0 R >> >>' }));
    const { page, back } = await pageOf(result.bytes, 1);
    expect((back.reader.resolve(page.get('Resources')) as PdfDict).has('Font')).toBe(true);
  });

  it('gives a merged file that qpdf and Poppler read without a warning', async () => {
    const input = shop({
      pages: 3,
      page: `/Annots [10 0 R] /StructParents 0`,
      catalog: '/PageMode /UseOutlines /Lang (en-GB)',
      objects: [{ num: 10, body: `<< /Type /Annot /Subtype /Link /Rect [72 600 300 620] /Dest [${pageNum(2)} 0 R /Fit] >>` }],
    });
    const { bytes } = await between(input, { padToEven: true });
    if (hasTool('qpdf')) {
      const out = runOn('qpdf', (f) => ['--check', f], bytes);
      expect(out).toContain('No syntax or stream encoding errors found');
      expect(out).not.toMatch(/WARNING/i);
    }
    if (hasTool('pdfinfo')) expect(runOn('pdfinfo', (f) => [f], bytes)).toMatch(/Pages:\s+8\n/);
  });
});

/**
 * A one-page registration form whose page sits under a node of the page tree below the root: `root`, `node` and
 * `page` are further entries of each (the root holds the media box and the resources). Numbers 10 to 19 are free
 * for a test's own objects.
 */
function tiered(o: { root?: string; node?: string; page?: string; objects?: PdfObject[] }): Uint8Array {
  return buildPdf({
    objects: [
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: `<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> ${o.root ?? ''} >>` },
      { num: 3, body: `<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count 1 ${o.node ?? ''} >>` },
      { num: 4, body: `<< /Type /Page /Parent 3 0 R /Contents 6 0 R ${o.page ?? ''} >>` },
      { num: 5, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
      { num: 6, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Registration form) Tj ET\n' },
      ...(o.objects ?? []),
    ],
  });
}

describe('the attributes a page has or inherits, and the pages', () => {
  it('refuses resources, a crop box or a rotation of the wrong form, on the page, on a node above it, or by a reference', async () => {
    const attribute = { reason: 'page attribute' };
    const cases: Parameters<typeof tiered>[0][] = [
      // Resources that are no dictionary: a number, an array, a stream.
      { page: '/Resources 12' },
      { node: '/Resources 12' },
      { page: '/Resources [/Font]' },
      { node: '/Resources 10 0 R', objects: [{ num: 10, body: '12' }] },
      { page: '/Resources 10 0 R', objects: [{ num: 10, dict: '/Font << /F1 5 0 R >>', stream: 'q Q' }] },
      // A crop box that is not four numbers.
      { page: '/CropBox [0 0 300]' },
      { node: '/CropBox [0 0 300 400 500]' },
      { root: '/CropBox (A4)' },
      { page: '/CropBox 10 0 R', objects: [{ num: 10, body: '[0 0 300 /Wide]' }] },
      // A rotation that is not a whole multiple of 90 written in digits.
      { page: '/Rotate /Portrait' },
      { node: '/Rotate 45' },
      { root: '/Rotate 90.0' },
      { page: '/Rotate true' },
      { page: '/Rotate 10 0 R', objects: [{ num: 10, body: '90.0' }] },
      { node: '/Rotate 10 0 R', objects: [{ num: 10, body: '45' }] },
      // The nearest one given decides, even when one further up would do.
      { page: '/Rotate /Portrait', root: '/Rotate 90' },
      { page: '/Resources 12', node: '/Resources << /Font << /F1 5 0 R >> >>' },
    ];
    for (const c of cases) await refused(tiered(c), 'DAMAGED', attribute);
  });

  it('takes an attribute given as null or as a reference to nothing from the node above, with the same bytes as without it', async () => {
    const pairs: [Parameters<typeof tiered>[0], Parameters<typeof tiered>[0]][] = [
      [{ page: '/Rotate null', root: '/Rotate 90' }, { root: '/Rotate 90' }],
      [{ page: '/Rotate 10 0 R', root: '/Rotate 90' }, { root: '/Rotate 90' }],
      [{ page: '/CropBox null', node: '/CropBox [10 10 500 700]' }, { node: '/CropBox [10 10 500 700]' }],
      [{ page: '/Resources null' }, {}],
      [{ node: '/Rotate null /Resources 10 0 R' }, {}],
    ];
    for (const [given, without] of pairs) {
      const a = await between(tiered(given));
      const b = await between(tiered(without));
      expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes)), JSON.stringify(given)).toBe(true);
    }
    const { page } = await pageOf((await between(tiered({ page: '/Rotate null', root: '/Rotate 90' }))).bytes, 1);
    expect(page.get('Rotate')).toBe(90);
  });

  it('takes resources, crop boxes and rotations of the accepted form, directly or by a reference', async () => {
    for (const c of [
      { page: '/Rotate 270', root: '/Rotate /Portrait' },
      { page: '/Rotate -90' },
      { node: '/Rotate 450' },
      { page: '/Rotate 10 0 R', objects: [{ num: 10, body: '180' }] },
      { node: '/Rotate 10 0 R', objects: [{ num: 10, body: '-180' }] },
      { node: '/CropBox [10 10 500.5 700]' },
      { page: '/CropBox 10 0 R', objects: [{ num: 10, body: '[10 10 500 11 0 R]' }, { num: 11, body: '700' }] },
      { page: '/Resources 10 0 R', objects: [{ num: 10, body: '<< /Font << /F1 5 0 R >> >>' }] },
      { node: '/Resources null /CropBox null /Rotate null' },
    ]) {
      expect(await dropped(tiered(c)), JSON.stringify(c)).toEqual([]);
    }
  });

  it('refuses an input without pages, with merge, alone, and in a merger, which stays as it was', async () => {
    const zero = buildPdf({ objects: [{ num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' }, { num: 2, body: '<< /Type /Pages /Kids [] /Count 0 >>' }] });
    expect((await expectCode(merge([zero, LETTER]), 'NOT_MERGEABLE')).details).toEqual({ input: 0, reason: 'no-pages' });
    expect((await expectCode(merge([LETTER, zero]), 'NOT_MERGEABLE')).details).toEqual({ input: 1, reason: 'no-pages' });
    expect((await expectCode(merge([zero]), 'NOT_MERGEABLE')).details).toEqual({ input: 0, reason: 'no-pages' });
    const m = createMerger();
    await m.add(LETTER);
    const size = m.size;
    expect((await expectCode(m.add(zero), 'NOT_MERGEABLE')).details).toEqual({ reason: 'no-pages' });
    expect(m.size).toBe(size);
    expect(m.pages).toBe(1);
    const alone = createMerger();
    await alone.add(LETTER);
    expect(Buffer.from((await m.finish()).bytes).equals(Buffer.from((await alone.finish()).bytes))).toBe(true);
  });
});
