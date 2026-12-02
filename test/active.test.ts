// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// Each kind of active content, in each place it can live.

import { inspect } from '../src/index.ts';
import { appendUpdate, buildPdf, doc, escapeName } from './support/build.ts';
import { CASES, caseParts, escaped, expectActive, plain } from './support/kinds.ts';

describe('each kind, in each place', () => {
  for (const c of CASES) {
    describe(c.kind, () => {
      it('as a plain object', async () => {
        expectActive(await inspect(doc(caseParts(c))), c.counts);
      });

      it('inside an object stream', async () => {
        const result = await inspect(doc(caseParts(c, plain, 'objectStream')));
        expect(result.structure.objectStreams).toBe(true);
        expectActive(result, c.counts);
      });

      it('in an earlier revision, replaced by a later one', async () => {
        const base = doc(caseParts(c));
        // The update replaces object 9 with an empty dictionary (and, for the second catalog, with a plain one).
        const body = c.kind === 'openAction' ? '<< /Type /Catalog /Pages 2 0 R >>' : '<< >>';
        const updated = appendUpdate(base, { objects: [{ num: 9, body }], trailer: c.kind === 'openAction' ? '/Root 9 0 R' : '' });
        const result = await inspect(updated);
        expect(result.structure.revisions).toBe(2);
        expect(result.structure.shadowedObjects).toBeGreaterThanOrEqual(1);
        expectActive(result, c.counts);
      });

      it('in an earlier revision inside an object stream, replaced by a later cross-reference stream', async () => {
        const base = doc(caseParts(c, plain, 'objectStream'));
        const body = c.kind === 'openAction' ? '<< /Type /Catalog /Pages 2 0 R >>' : '<< >>';
        const updated = appendUpdate(base, { objects: [{ num: 9, body }], xref: 'stream', trailer: c.kind === 'openAction' ? '/Root 9 0 R' : '' });
        const result = await inspect(updated);
        expect(result.structure.revisions).toBe(2);
        expectActive(result, c.counts);
      });

      it('with escaped names (#xx, lowercase hex)', async () => {
        expectActive(await inspect(doc(caseParts(c, escaped))), c.counts);
      });

      it('in an encrypted file, inside an object stream', async () => {
        const parts = caseParts(c, plain, 'objectStream');
        const bytes = doc({ ...parts, encrypt: { user: 'open sesame', owner: 'owner' } });
        const result = await inspect(bytes, { password: 'open sesame' });
        expect(result.encrypted).toEqual({ revision: 6, userPassword: true });
        expectActive(result, c.counts);
      });

      if (c.typeKey && c.typeName) {
        it(`with /${c.typeKey} behind a chain of indirect references`, async () => {
          const parts = caseParts(c);
          const nine = parts.objects!.find((o) => o.num === 9)!;
          const pattern = new RegExp(`/${c.typeKey}\\s*/${c.typeName}\\b`);
          expect(nine.body).toMatch(pattern);
          nine.body = nine.body!.replace(pattern, `/${c.typeKey} 11 0 R`);
          parts.objects!.push({ num: 11, body: '12 0 R' }, { num: 12, body: '13 0 R' }, { num: 13, body: `/${c.typeName}` });
          expectActive(await inspect(doc(parts)), c.counts);
        });
      }
    });
  }
});

describe('JavaScript in each place it can run from', () => {
  const js = '<< /S /JavaScript /JS {{app.alert(1)}} >>';

  it('the document open action', async () => {
    expectActive(await inspect(doc({ catalog: '/OpenAction 9 0 R', objects: [{ num: 9, body: js }] })), { javascript: 1, openAction: 1 });
  });

  it('a direct open action dictionary', async () => {
    expectActive(await inspect(doc({ catalog: `/OpenAction ${js}` })), { javascript: 1, openAction: 1 });
  });

  it('a document-level additional action (/AA /WC)', async () => {
    expectActive(await inspect(doc({ catalog: `/AA << /WC ${js} >>` })), { javascript: 1, additionalActions: 1 });
  });

  it('a page additional action (/AA /O)', async () => {
    expectActive(await inspect(doc({ page: '/AA << /O 9 0 R >>', objects: [{ num: 9, body: js }] })), { javascript: 1, additionalActions: 1 });
  });

  it('a widget annotation additional action', async () => {
    const annot = `<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /AA << /K ${js} >> >>`;
    expectActive(await inspect(doc({ page: `/Annots [${annot}]` })), { javascript: 1, additionalActions: 1 });
  });

  it('a form field additional action (calculate)', async () => {
    const field = `<< /FT /Tx /T {{total}} /Kids [] /AA << /C 9 0 R >> >>`;
    const bytes = doc({ catalog: '/AcroForm << /Fields [10 0 R] >>', objects: [{ num: 9, body: js }, { num: 10, body: field }] });
    expectActive(await inspect(bytes), { javascript: 1, additionalActions: 1 });
  });

  it('the JavaScript names tree', async () => {
    const bytes = doc({ catalog: '/Names << /JavaScript 10 0 R >>', objects: [{ num: 9, body: js }, { num: 10, body: '<< /Names [{{init}} 9 0 R] >>' }] });
    expectActive(await inspect(bytes), { javascript: 1 });
  });

  it('a names tree with intermediate nodes', async () => {
    const bytes = doc({
      catalog: '/Names << /JavaScript 10 0 R >>',
      objects: [
        { num: 9, body: js },
        { num: 10, body: '<< /Kids [11 0 R] >>' },
        { num: 11, body: '<< /Limits [{{a}} {{z}}] /Names [{{init}} 9 0 R] >>' },
      ],
    });
    expectActive(await inspect(bytes), { javascript: 1 });
  });

  it('a link annotation action', async () => {
    expectActive(await inspect(doc({ page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A ${js} >>]` })), { javascript: 1 });
  });

  it('the /Next of another action', async () => {
    const goTo = `<< /S /GoTo /D [3 0 R /Fit] /Next [${js}] >>`;
    expectActive(await inspect(doc({ page: `/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A ${goTo} >>]` })), { javascript: 1 });
  });

  it('an outline item', async () => {
    const bytes = doc({
      catalog: '/Outlines 10 0 R',
      objects: [
        { num: 10, body: '<< /Type /Outlines /First 11 0 R /Last 11 0 R /Count 1 >>' },
        { num: 11, body: `<< /Title {{Start}} /Parent 10 0 R /A ${js} >>` },
      ],
    });
    expectActive(await inspect(bytes), { javascript: 1 });
  });

  it('an object nothing refers to', async () => {
    expectActive(await inspect(doc({ objects: [{ num: 9, body: js }] })), { javascript: 1 });
  });

  it('with the script as a hex string', async () => {
    const hex = Buffer.from('app.alert(1)').toString('hex');
    expectActive(await inspect(doc({ objects: [{ num: 9, body: `<< /S /JavaScript /JS <${hex}> >>` }] })), { javascript: 1 });
  });

  it('with the script in a stream', async () => {
    const bytes = doc({ objects: [{ num: 9, body: '<< /S /JavaScript /JS 10 0 R >>' }, { num: 10, dict: '', stream: 'app.alert(1)' }] });
    expectActive(await inspect(bytes), { javascript: 1 });
  });

  it('with /JS but no /S', async () => {
    expectActive(await inspect(doc({ objects: [{ num: 9, body: '<< /JS {{app.alert(1)}} >>' }] })), { javascript: 1 });
  });

  it('with /S /JavaScript but no /JS', async () => {
    expectActive(await inspect(doc({ objects: [{ num: 9, body: '<< /S /JavaScript >>' }] })), { javascript: 1 });
  });

  it('with a repeated /S key (either value counts)', async () => {
    expectActive(await inspect(doc({ objects: [{ num: 9, body: '<< /S /JavaScript /S /GoTo /D [3 0 R /Fit] >>' }] })), { javascript: 1 });
    expectActive(await inspect(doc({ objects: [{ num: 9, body: '<< /S /GoTo /S /JavaScript /D [3 0 R /Fit] >>' }] })), { javascript: 1 });
  });

  it('with every character of the name escaped', async () => {
    const all = '/' + [...'JavaScript'].map((ch) => `#${ch.charCodeAt(0).toString(16)}`).join('');
    expectActive(await inspect(doc({ objects: [{ num: 9, body: `<< /S ${all} >>` }] })), { javascript: 1 });
    expectActive(await inspect(doc({ objects: [{ num: 9, body: `<< ${escapeName('JS', 0)} (x) >>` }] })), { javascript: 1 });
  });

  it('a rendition action with a script counts as both', async () => {
    expectActive(await inspect(doc({ objects: [{ num: 9, body: '<< /S /Rendition /OP 0 /JS {{x}} >>' }] })), { javascript: 1, media: 1 });
  });

  it('inside an object stream inside an encrypted file opened with the owner password', async () => {
    const bytes = doc({ catalog: '/OpenAction 9 0 R', objectStreams: [{ num: 20, members: [{ num: 9, body: js }] }], encrypt: { user: 'u', owner: 'the owner' } });
    const result = await inspect(bytes, { password: 'the owner' });
    expectActive(result, { javascript: 1, openAction: 1 });
  });

  it('inside an object stream without /Type /ObjStm, which the cross-reference stream points into', async () => {
    const bytes = doc({ catalog: '/OpenAction 9 0 R', objectStreams: [{ num: 20, untyped: true, members: [{ num: 9, body: js }] }] });
    expectActive(await inspect(bytes), { javascript: 1, openAction: 1 });
  });

  it('inside a stream that has /N and /First but no type, which nothing points into', async () => {
    const bytes = doc({ objectStreams: [{ num: 20, untyped: true, members: [{ num: 9, body: js }] }], xref: 'table' });
    expectActive(await inspect(bytes), { javascript: 1 });
  });

  it('in an object hidden inside the data of a stream', async () => {
    // Object 9 sits inside the data of stream 8, whose /Length covers it. A reader that rebuilds a broken
    // cross-reference by scanning the file for object headers finds it there; the sequence of objects does not.
    const hidden = '\n9 0 obj\n<< /S /JavaScript /JS (x) >>\nendobj\n';
    const base = buildPdf({
      objects: [
        { num: 1, body: '<< /Type /Catalog /Pages 2 0 R /OpenAction 9 0 R >>' },
        { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>' },
        { num: 8, dict: '', stream: `padding${hidden}padding` },
      ],
    });
    const result = await inspect(base);
    expectActive(result, { javascript: 1, openAction: 1 });
    expect(result.structure.hiddenObjects).toBeGreaterThanOrEqual(1);
  });
});

describe('media annotations', () => {
  for (const subtype of ['Movie', 'Sound', 'Screen']) {
    it(`counts a /${subtype} annotation without any action`, async () => {
      const annot = `<< /Type /Annot /Subtype /${subtype} /Rect [0 0 10 10] >>`;
      expectActive(await inspect(doc({ page: `/Annots [${annot}]` })), { media: 1 });
    });
  }
  it('counts a screen annotation with a rendition action once for each', async () => {
    const annot = '<< /Type /Annot /Subtype /Screen /Rect [0 0 10 10] /A << /S /Rendition /OP 0 >> >>';
    expectActive(await inspect(doc({ page: `/Annots [${annot}]` })), { media: 2 });
  });
});

describe('what is not counted', () => {
  it('an open action that is a destination', async () => {
    expectActive(await inspect(doc({ catalog: '/OpenAction [3 0 R /Fit]' })), {});
  });

  it('a go-to action, a named action and an outline', async () => {
    const bytes = doc({
      page: '/Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /GoTo /D [3 0 R /Fit] >> >> << /Type /Annot /Subtype /Link /Rect [0 0 1 1] /A << /S /Named /N /NextPage >> >>]',
    });
    expectActive(await inspect(bytes), {});
  });

  it('the words in strings and stream data', async () => {
    const bytes = doc({ objects: [{ num: 9, body: '<< /Title (/S /JavaScript /JS /AA /OpenAction /XFA /EmbeddedFile) /Note <2f4a53> >>' }, { num: 10, dict: '', stream: '/S /JavaScript /JS (x) /Launch /URI' }] });
    expectActive(await inspect(bytes), {});
  });

  it('a name that only starts like a kind', async () => {
    expectActive(await inspect(doc({ objects: [{ num: 9, body: '<< /S /JavaScriptX /JSX 1 /AAA 1 /XFAX 1 >>' }] })), {});
  });
});
