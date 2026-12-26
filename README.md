# @inkvero/pdf-tools

A Node library that opens a PDF under strict limits and reports what it contains: pages, version, encryption,
declared PDF/A conformance, how the file is put together, and **active content** such as JavaScript, embedded
files, launch actions, forms that submit data and XFA forms.

It is made for checking untrusted uploads. It reads parsed objects, never raw bytes, so a compressed stream that
happens to contain the bytes `/JavaScript` is not reported, while a script hidden in an object stream, behind an
escaped name, in an encrypted file or in an earlier revision of the file is.

```ts
import { inspect, PdfToolsError } from '@inkvero/pdf-tools';

try {
  const report = await inspect(bytes); // a Uint8Array or a Buffer
  const active = Object.entries(report.active).filter(([, n]) => n > 0);
  if (active.length > 0) refuse(`active content: ${active.map(([kind]) => kind).join(', ')}`);
  else accept(report.pages);
} catch (error) {
  // Not a PDF, damaged, encrypted, over a limit, too slow: refuse the file.
  if (error instanceof PdfToolsError) refuse(error.code);
  else throw error;
}
```

It also merges whole documents into one file to print (see [Merging documents](#merging-documents)), stamps a short
text on every page of a file ([Stamping pages](#stamping-pages)), and turns a JPEG or PNG image into a one-page PDF
([An image as a page](#an-image-as-a-page)). Page operations and removing metadata or active content are planned
for later versions.

## Install

```sh
npm install @inkvero/pdf-tools
```

Node 22 or later. ES modules only. No runtime dependencies.

## What you get

`inspect(bytes, options?)` resolves to an `Inspection`:

```ts
{
  version: '1.7',
  pages: 2,
  pageSizes: [{ w: 595.28, h: 841.89, rotate: 0 }, { w: 612, h: 792, rotate: 90 }],
  encrypted: null,                         // or { revision: 6, userPassword: true }
  pdfa: { part: 2, conformance: 'B' },     // what the XMP metadata declares; not validated
  structure: {
    revisions: 1, xrefStreams: true, objectStreams: true, linearized: false,
    shadowedObjects: 0, hiddenObjects: 0, repaired: false, truncated: false,
  },
  metadata: { infoFields: ['Title', 'Producer'], customInfoFields: 0, xmp: true },
  active: {
    javascript: 0, launch: 0, uri: 0, uriOther: 0, submitForm: 0, importData: 0, embeddedFile: 0, xfa: 0,
    richMedia: 0, openAction: 0, additionalActions: 0, goToRemote: 0, goToEmbedded: 0, media: 0, threeD: 0,
  },
}
```

The inspection holds **counts and flags only**. It never contains a script, a URI, a file name, a metadata value or
any other text from the file, and neither do error messages. The text of the metadata is available separately, and
only on request, from `open(...)` then `doc.readMetadata()`.

`open(bytes, options?)` resolves to a `PdfDoc` with `pageCount`, `inspect()`, `readMetadata()` and
`readEmbeddedFiles()` (see [Embedded files](#embedded-files)). All the reading happens in `open`, under the limits;
the methods only return copies of what was read.

The full API is in [docs/api.md](docs/api.md).

## A page that is one scanned image

`readPageImage(bytes, options?)` answers one question about a page: is it exactly one JPEG picture laid over the
whole page, and nothing else but at most one stencil mask? If so, it resolves to the picture's description and its stored bytes, without decoding
anything; if not, to `{ ok: false, reason }`, with a fixed word for why.

```ts
import { readPageImage } from '@inkvero/pdf-tools';

const page = await readPageImage(bytes, { pageIndex: 0 });
if (page.ok) {
  const { width, height, components, colorSpace, data } = page.image; // data: the JPEG file, as stored
} else {
  console.log(page.reason, page.detail); // for example 'OTHER_CONTENT', 'text'
}
```

The form is narrow on purpose: one revision, no encryption, content made only of `q`, `Q`, `cm`, clips, `ri`, `g`
and `Do`, one 8-bit `/DCTDecode` image in `/DeviceGray`, `/DeviceRGB` or an ICC colour space of one or three
components (its alternate, if any, the device space; no `/ColorSpace` in the page's resources), placed to within 1 pt of what a reader shows of the page (the crop box, which must lie in the media box,
else the media box), and at most one stencil mask. Of a mask this is all that is checked: its dictionary and the size its data says, that it is the only one and is painted after
the image, that no clip cuts it (the image's clip rule; a clip with an out-of-range number is refused even when it holds the image or the mask),
that it lies inside the crop box (what a reader shows: the crop box, else the media box), and that the matrix it is painted under is only a scale and a move: every `cm` on the way has only a scale and a move, each number within ±100,000, and leaves a
scale from 1/100,000 to 100,000 and a move within ±100,000. A mask turned other than by a half turn, or skewed, is refused, also when a later `cm` undoes the turn; a `cm` that a `Q`
closes before the mask is painted is not counted.
Nothing else is: its place and painted size inside the page, what its data paints, its fill colour and its orientation (mirrored, or turned by a half turn) are neither checked nor reported,
and each of these reads like a full upright black mask, so do not rebuild the page from the JPEG plus the mask. `ok` is also given for files that carry scripts or embedded files: the function reads one page
image and judges nothing else. Every number is held to a range that pdf.js and poppler read alike
(page boxes within ±14,400 pt and sides of 3 to 14,400 pt, `/Rotate` a multiple of 90 within ±360, `cm` only a scale and
a move within the bounds given above). When a page has this form, `readPageImage` returns its image, and the form is checked against pdf.js 6.5.438
and poppler 26.11.0 by a differential that reads every generated accepted file with both; no other program is
claimed. Everything else is refused with a reason, and the file is never "repaired" into the form.
[docs/api.md](docs/api.md) lists every reason and `detail` in the order the checks run.

## Merging documents

`merge(inputs, options?)` appends whole documents, in order, into one new file: for printing a day's letters as one
job, for example. Objects that several inputs hold alike (a shop's logo, a font) are kept once, and with
`padToEven` each input with an odd number of pages gets a blank A4 page after it, so that every input starts on a
new sheet when printed on both sides.

```ts
import { merge } from '@inkvero/pdf-tools';

const { bytes, pdfa, report } = await merge([letter, invoice, terms], { padToEven: true, timeoutMs: 30_000 });
for (const [i, input] of report.inputs.entries()) {
  console.log(i, input.pages, input.padded, input.dropped); // for example [{ kind: 'outline', reason: 'document-level', count: 1 }]
}
console.log(pdfa ?? `no PDF/A claim: ${report.pdfaReason} (input ${report.pdfaInput})`); // { part: 2, conformance: 'B' }
```

Each input is read as `open` reads it, under its own limits, and checked against the form a merge accepts:
encrypted, signed, damaged or ambiguous files, forms with fields, active content, optional content and actions
other than links to the web or within the document are refused with `PdfToolsError` (`NOT_MERGEABLE`, `DAMAGED`,
`ENCRYPTED`; `details.input` names the input). What a print file does not need, such as outlines, page labels,
named destinations, attachments, viewer settings, metadata and the logical structure, is left out, and the report
says what was left out of each input, and the names of its attachments. Nothing is repaired. One input alone is
checked the same way, then given back byte for byte. When every input claims PDF/A-2 (level A, B or U) with the same
output intent, the merged file claims PDF/A-2b, with an XMP packet and that output intent of its own; the claim is
carried, not validated. Otherwise it claims nothing, and `report.pdfaReason` says why and `report.pdfaInput` which
input decided it. The limits of the merged file (`maxInputs`, `maxMergedPages`, `maxMergedObjects`,
`maxMergedBytes`), the PDF/A rule and the whole accepted form are in
[docs/api.md](docs/api.md#mergeinputs-options-promisemergeresult).

`createMerger(options?)` does the same merge one input at a time: each input is copied when it is added and its
buffer let go, `size` is the exact length of the file after every step, and an input can be taken out again, after
which the file is byte for byte the one it would have been without it:

```ts
import { createMerger } from '@inkvero/pdf-tools';

const m = createMerger({ padToEven: true });
for (const letter of letters) {
  const { id } = await m.add(letter);
  if (m.size > 50_000_000) {
    m.remove(id); // its pages, and what no other letter uses, are gone
    break;
  }
}
const { bytes, report } = await m.finish();
```

Unlike `merge`, a merger with one input writes it as a merged file; see
[docs/api.md](docs/api.md#createmergeroptions-merger).

## Stamping pages

`stamp(bytes, options)` draws a short text on every page, for example a date and a number on each receipt filed,
and returns the file with an incremental update after its own bytes:

```ts
import { stamp } from '@inkvero/pdf-tools';

const { bytes, report } = await stamp(pdf, { text: 'Received 2026-12-22 · No. 4711', position: 'bottom-right' });
console.log(report.pages, report.lines, report.signed, report.activeContent); // 3 1 false []
```

The text is drawn in a font that ships with the package (a subset of Inter, under the SIL Open Font License),
embedded with the glyphs used, so it can be selected and extracted; a character the font lacks is refused with
`MISSING_GLYPH`, or drawn as `?` with `missingGlyph: 'replace'`. A long text is broken at spaces into up to three
lines, 1.2 times the font size apart, that grow away from the edge; when it still does not fit, the size goes down
to 4 points, then words are broken, and only when even that does not fit is the text cut with `…`. Each page's own content is wrapped so that nothing it leaves
behind changes the stamp, and the stamp reads upright for every page rotation. Encrypted files (those that open
without a password) are stamped too, and so are damaged files where every PDF reader would still read the stamped
file alike; a file that readers repair each in its own way is refused. A signed file keeps its signed revision untouched, but readers will
say that it was changed after signing: `report.signed` and `report.certifiedNoChanges` tell you before you keep the
result. A file with a grey or CMYK PDF/A output intent gets the stamp in that colour space, and a file that claims
PDF/A without a PDF/A output intent gets it in an ICC-based space of its own (as does a page whose default colour
space would change the stamp's colour). A page tree that readers read differently in a way no single stamped page
could serve is refused as `DAMAGED`. Options, limits
and the exact placement are in [docs/api.md](docs/api.md#stampbytes-options-promisestampresult).

The stamp is a visible note of who received or opened the copy, not a security control: whoever holds the file can
also crop the page or photograph it. Real files are checked to show it in pdf.js, poppler, MuPDF, and PDFium as
Chromium's built-in viewer uses it. A file built to make readers disagree may show it differently, or not at all, in
one of them; [docs/api.md](docs/api.md#stampbytes-options-promisestampresult) lists the kinds known today.

## An image as a page

`imageToPdf(bytes, options?)` lays a JPEG or PNG image on one page (A4 portrait by default), upright as its EXIF
orientation says, at one point per pixel, scaled down to fit inside 36-point margins (never up), centred across the
page and at its top (twice the margin must be less than the page's width and height):

```ts
import { imageToPdf, stamp } from '@inkvero/pdf-tools';

const pdf = await imageToPdf(photo, { page: 'A4', margin: 36 });
const { bytes } = await stamp(pdf, { text: 'Received 2026-12-22' });
```

A JPEG is checked and stored as it is, never decoded. A PNG is checked chunk by chunk and stored as it is where a PDF
reader can decode it the same way, and decoded under limits otherwise (alpha, a palette with transparency,
interlacing). Anything outside the accepted kinds, or broken, is refused with `IMAGE_INVALID` and a reason; the
image's size is bounded by `ImageLimits` (50 MB, 100 megapixels, 20 000 pixels a side, 400 MB of decoded PNG data,
30 s). See [docs/api.md](docs/api.md#imagetopdfbytes-options-promiseuint8array).

## Active content

Each count is the number of dictionaries of that kind found in the file:

| Kind | What is counted |
| --- | --- |
| `javascript` | an action with `/S /JavaScript`, or any dictionary with a `/JS` entry |
| `launch` | `/S /Launch` actions (start a program or open a file) |
| `uri` | `/S /URI` actions (open a web address), every one, ordinary links included |
| `uriOther` | the `/S /URI` actions among `uri` whose address is not an ordinary web or mail link (`http://`, `https://` or `mailto:`; the exact rules are in [docs/api.md](docs/api.md#link-addresses)): `javascript:`, `file:`, `data:`, an address without a scheme, and anything else |
| `submitForm` | `/S /SubmitForm` actions (send form data somewhere) |
| `importData` | `/S /ImportData` actions (load form data from a file) |
| `embeddedFile` | embedded files: `/Type /EmbeddedFile` streams and the files `/EF` entries refer to, each file once |
| `xfa` | dictionaries with an `/XFA` entry (XFA forms, which can carry their own scripts) |
| `richMedia` | `/Subtype /RichMedia` annotations and `/S /RichMediaExecute` actions (Flash and other media) |
| `openAction` | an `/OpenAction` whose action, or an action in its `/Next` chain, is active (see the table below) |
| `additionalActions` | an `/AA` dictionary (actions run on events: opening a page, focusing a field, closing the document...) holding an active action |
| `goToRemote` | `/S /GoToR` actions (open another PDF file) |
| `goToEmbedded` | `/S /GoToE` actions (open a PDF embedded in this one) |
| `media` | `/S /Sound`, `/S /Movie` and `/S /Rendition` actions, and `/Sound`, `/Movie` and `/Screen` annotations |
| `threeD` | 3D annotations and artwork (`/Subtype /3D`, `/U3D`, `/PRC`), `/S /GoTo3DView` actions, and `/OnInstantiate` scripts |
| `unresolved` | a reference in an action position that could not be followed: to an object defined nowhere, to one that cannot be parsed, through a loop or a chain longer than `maxDepth`. Treat it as active |

Which action types are active:

| Action type (`/S`) | Counted under | Why |
| --- | --- | --- |
| `JavaScript` (or any `/JS` entry) | `javascript` | runs a script |
| `Launch` | `launch` | starts a program or opens a file |
| `URI` | `uri`, and `uriOther` when the address is not an ordinary link | opens a web address |
| `SubmitForm`, `ImportData` | `submitForm`, `importData` | sends form data out, loads it from a file |
| `GoToR`, `GoToE` | `goToRemote`, `goToEmbedded` | opens another PDF, or one embedded in this one |
| `Sound`, `Movie`, `Rendition` | `media` | plays media |
| `RichMediaExecute`, `GoTo3DView` | `richMedia`, `threeD` | drives rich media or 3D content, which can carry scripts |
| `GoTo`, `Named`, `Thread`, `SetOCGState`, `Hide`, `Trans`, `ResetForm` | not counted | move within the document, change what it shows, or clear a form |
| any other type | not counted | readers do nothing with it |

An `/OpenAction` or an `/AA` entry counts under `openAction` or `additionalActions` only when its action is active
(by any definition of the objects involved) or its `/Next` chain holds an active one. Opening at a page (a
destination, or `/S /GoTo`) is not active content and is very common. A URI action that runs on opening the
document or on an event therefore counts twice: under `openAction` or `additionalActions`, and under `uri` (and
`uriOther` when its address is not an ordinary link).

Where a reference leads nowhere:

- to an object defined nowhere in the file: it is null, as ISO 32000 says (§7.3.10), and the file is read; in an
  action position (`/S`, `/A`, `/AA` and its entries, `/OpenAction`, `/Next`, `/JS`, the `/Subtype` of an annotation,
  `/EF`, a file specification's `/F` and `/FS`, `/XFA`, the `/JavaScript` and `/EmbeddedFiles` name trees and their
  nodes, `/AcroForm`, `/RichMediaContent`, `/3DA`, and the structural values of a stream) it counts as `unresolved`;
- an object that pdf.js gives up on (cut off by the end of the file, a stray `)`, a stream without `endstream`...)
  counts as `unresolved` whether or not anything refers to it: a more tolerant reader may read it, and reach it
  through its own rebuilt table. What could be read of it is inspected too. The one exception is an object header
  followed by nothing at all, which holds nothing to read;
- in a trailer, a `/Root`, `/Encrypt`, `/Prev` or `/XRefStm` that leads nowhere, loops, or leads to an object that
  cannot be read counts as `unresolved` (a missing `/Info` does not: it holds only metadata text). A file whose
  `/Encrypt` names an object defined nowhere is read as not encrypted, as pdf.js reads it;
- a stream after a nested dictionary (not an object's top-level value) counts as `unresolved` always, and is read
  every way readers read it. A `/Root` that
  names an object that cannot be read is never replaced by another catalog; without a usable catalog the file is
  `DAMAGED`.

What counts as found:

- **every object in every revision**: an incremental update that replaces an object does not hide the earlier
  version; `structure.shadowedObjects` says how many replaced versions there are;
- **every object in every object stream**, including streams that lack `/Type /ObjStm` but are used as one;
- **every object definition anywhere in the file**, also one placed inside another object's stream data or a string,
  or reachable only through a cross-reference offset (`structure.hiddenObjects`); object headers are read as the
  union of what pdf.js, qpdf, Poppler and Ghostscript accept (`5 0obj`, `+4+0 obj`, numbers of any length, comments
  between the tokens; see [docs/syntax.md](docs/syntax.md#object-headers)); every number a header may define
  (a digit inside a comment between its tokens included) gets the value after its `obj`; a header with more than
  one reading or with a comment among its tokens, any other `obj` keyword that some reading of the bytes before it
  (whitespace, and comments starting at any `%`) puts after a number, and an in-use cross-reference entry whose
  object is found nowhere, count as `unresolved`. The cost: a document whose visible
  text contains an object header spelled out, stored uncompressed, is reported as unresolved;
- **every reading**: where pdf.js and qpdf read the syntax of an object differently in a way that changes what a
  dictionary holds (a key that is not a name, a key without a value, a vertical tab), both readings are inspected;
- **every candidate**: where readers can disagree about which definition an object number means (by cross-reference
  offset, by the number in an object header, by position in an object stream, by file order, by revision), all
  candidates are considered, and a kind counts if any of them makes it active. A member of an object stream whose
  header gives another number than its cross-reference entry is filed under both, and each such copy counts against
  `maxObjects`; an entry that leads to another object files that object under the entry's number too;
- **references are followed** through every candidate definition of the object referred to, so `/S 12 0 R` with
  object 12 being `/JavaScript` counts;
- **escaped names** (`/J#61vaScript`, `/#4aS`, in upper or lower case hex) are decoded before they are compared;
- when a dictionary repeats a key, every value of it is looked at.

Strings and stream data are never searched: `(/JavaScript)` in a string, or the words in a content stream, are not
active content.

A count says that something is there, not that it is harmful: `uri` counts ordinary links too. A strict upload
check refuses a file when any count is above zero; a looser one can allow `uri`.

## Embedded files

`inspect()` counts embedded files. To decide about them one by one, `open(...)` then `doc.readEmbeddedFiles()`
describes each embedded file of the document:

- `name`: the file name its file specification gives;
- `mediaType` and `relationship`: what the file declares (`/Subtype`, `/AFRelationship`);
- `size`: its size after decoding (it is decoded to be measured, never kept);
- `inNameTree` and `inAssociatedFiles`: whether the document's list of attachments (the `/EmbeddedFiles` name
  tree) and its associated files (the catalog's `/AF`) list it;
- `xml`: for a file declared as XML (`text/xml`, `application/xml` or `+xml`), whether it is a well-formed XML 1.0
  document without a DOCTYPE, and the name and namespace of its root element.

Names and media types are text from the file: treat them as untrusted input.

```ts
const pdf = await open(bytes);
const { files, complete } = pdf.readEmbeddedFiles();

// Accept attachments of a few known kinds only, and nothing this report cannot vouch for.
const allowed = new Set(['text/xml', 'application/xml', 'application/pdf', 'image/png']);
const ok =
  complete &&
  files.length === pdf.inspect().active.embeddedFile &&
  files.every((f) => f.size !== null && allowed.has(f.mediaType ?? '') && (f.xml === null || f.xml.wellFormed));
```

**What `complete` promises.** Detection counts what *any* reading of the file holds; a description can follow only
one reading, the document in force. `complete` is `true` only for a plain file written in one form, which every
reader following its structure reads the same way. First the profile: the file is not encrypted, starts with
`%PDF-` at byte 0, ends exactly with `startxref`, its offset, `%%EOF` and at most one end of line, and stores each
embedded file uncompressed or as one whole `/FlateDecode` stream without parameters. Then one form for the whole
file, read or not: no hidden object, no repair, nothing `unresolved`, and every object header, string, name,
number, stream, cross-reference section and trailer written in the one form every reader reads alike. Then one
reading of everything used: the files described are exactly the files counted, the trailers agree on the catalog,
and every object, key, name and stream read on the way has one reading only.
[docs/api.md](docs/api.md#embeddedfiles) lists every rule. The promise is one-directional: no reader shows an
embedded file, a file name or file bytes that the report lacks or reports differently. It does not promise that
every reader lists every file or opens the file without a warning: on an unusual file a reader may show fewer files or none, fail to open the file, or warn: pdf.js on a cross-reference subsection that starts with a free entry other than object 0, readers that do not read an object stream given a generation other than 0, and pypdf on keys that Python's GBK and the browsers' GBK decode differently are known cases. It does not say that pages, the page tree, the outline, forms, page labels, destinations or
other name trees, annotations other than file attachments, actions, fonts, page content, unrelated stream data or
linearization data are valid or load without a warning in any reader. Every file attachment annotation in the file
must give a file the name tree lists, so a reader that shows one shows no file the list lacks. When it is `false`,
another reader may see other files or other values: do not rely on `files`. `complete` was compared with pdf.js,
qpdf, MuPDF and pypdf on generated, mutated and real files: no reader showed a file, name or bytes the report lacked
or reported differently (the test suite runs pdf.js and qpdf; the comparison with all four was run outside it); it
is not a proof about every reader.

**What it does not promise.** It says nothing about what the files contain, beyond the XML check. It is
conservative. These fine files report `complete: false`: **encrypted files** (their files are still listed,
decrypted; PDF/A forbids encryption), files with bytes before `%PDF-` or after the final `%%EOF` and its end of
line, files with syntax outside the one form anywhere (also in objects the description does not read), attachments
stored with a filter other than Flate, **signed or incrementally updated files whose update rewrites the `/Names` dictionary, a file
specification or anything else the description reads** (an update that only adds `/Names` and `/AF` to a catalog
that had neither, and may change its `/Metadata`, is allowed: see
[docs/api.md](docs/api.md#embeddedfiles) for the exact form), files that needed repair, and files that embed an
uncompressed PDF (its own objects are found in the stream data, as a rebuilding reader would find them).

Each stream is decoded and checked once, however many file specifications give it, under `maxStreamBytes` and
`maxInflateBytes`. A file that cannot be decoded within them, or is damaged, has `size: null` (and the report is not
complete); it never makes `open` fail. After one such file, no further file is decoded. The work this adds to
`open` is bounded by `maxInflateBytes` of decompressed data plus the uncompressed data in the file, each read once
and, for XML, checked once: up to about 95 MB of XML from a file of a few hundred kB (five XML files in 369 kB took
about 2 s on the machine of the measurements, and 2.8 to 3.5 s with other heavy work running). A caller with a time limit tighter than that may see `TIMEOUT` on such a file where 0.1 did not.

The XML check is strict and reads no DTD: a document with a DOCTYPE is never well-formed (`doctype: true`), so no
entity is expanded and nothing is fetched. It is this library's own reading of a stated subset of XML 1.0: UTF-8 only, names
in ASCII, namespaces checked on every element, and limits on sizes and nesting ([docs/api.md](docs/api.md) states
it in full). A document outside the subset (UTF-16, a name with a character outside ASCII, a document past a limit)
is reported as not well-formed, though parsers may read it; a parser with limits of its own or a stricter grammar
may refuse a document the check accepts. No schema is applied. A malformed document is reported as such, never as an error. `complete` does not depend on it.

### E-invoices

`readMetadata().eInvoice` is what the XMP metadata declares about an embedded e-invoice in the Factur-X or ZUGFeRD
extension schema (XRechnung included, in the Factur-X schema); like `pdfa`, it is declared, not validated. Both are
read from the structure of the packet: a claim is read only from packets of the usual XMP form; any other packet gives
`null` ([docs/api.md](docs/api.md#the-pdfa-claim) states the form).

### Example: accepting an e-invoice

One way to accept a PDF/A-3 e-invoice that carries its invoice XML and nothing else:

```ts
const pdf = await open(bytes);
const report = pdf.inspect();
const { files, complete } = pdf.readEmbeddedFiles();
const invoice = pdf.readMetadata().eInvoice;

const [file] = files;
const ok =
  report.active.embeddedFile === 1 &&
  complete &&
  files.length === 1 &&
  invoice !== null &&
  file.name === invoice.documentFileName &&
  // Both text/xml and application/xml occur in real invoices.
  ['text/xml', 'application/xml'].includes(file.mediaType ?? '') &&
  ['Data', 'Source', 'Alternative'].includes(file.relationship ?? '') &&
  file.inNameTree &&
  file.inAssociatedFiles &&
  file.xml?.wellFormed === true &&
  // A Factur-X or ZUGFeRD 2.x invoice is a UN/CEFACT Cross Industry Invoice. An XRechnung in UBL syntax has
  // another root (Invoice or CreditNote in the UBL namespaces).
  file.xml.root?.name === 'CrossIndustryInvoice' &&
  file.xml.root.namespace === 'urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100' &&
  report.pdfa?.part === 3;
```

## Limits

Every call is bounded. Past a limit it rejects with `PdfToolsError('LIMIT_EXCEEDED')` (`TIMEOUT` for the time),
`details.limit` naming the limit and `details.value` its value. The defaults suit untrusted uploads of up to 20 MB:

| Limit | Default | Bounds |
| --- | --- | --- |
| `maxBytes` | 20 000 000 | the size of the input, checked before anything is parsed |
| `maxPages` | 2 000 | pages in the page tree |
| `maxObjects` | 250 000 | object definitions read (every revision, every object stream, hidden ones, and each copy of an object-stream member filed under another number); separately, cross-reference entries in all sections together; separately, `obj` keywords looked at while scanning for object headers; separately, ends of stream data the scan keeps (`endstream`, and `endsteam` or `endstrea` before whitespace, in one count); so that what the scan does and keeps for them is bounded |
| `maxValues` | 2 000 000 | values parsed (numbers, names, strings, arrays, dictionaries), all objects together |
| `maxObjectValues` | 100 000 | values in one object |
| `maxSections` | 10 000 | cross-reference sections (tables and streams), one per revision in an ordinary file; separately, each of the keywords `xref`, `trailer` and `startxref` the scan keeps, in a count of its own |
| `maxInflateBytes` | 100 000 000 | bytes produced by decompression, all streams together |
| `maxStreamBytes` | 20 000 000 | bytes one decompressed stream may have |
| `maxDepth` | 64 | nesting of arrays and dictionaries, and the length of a chain of references |
| `timeoutMs` | 10 000 | time for the whole call |

```ts
await inspect(bytes, { limits: { maxPages: 50, timeoutMs: 2_000 }, signal: AbortSignal.timeout(5_000) });
```

Data after the last `%%EOF` is ignored, as pdf.js ignores it; qpdf rebuilds a file with more than about 1 KB of
trailing data, so the two may then read such a file differently (nothing in the inspection depends on it; such a
file is never `complete` in `readEmbeddedFiles()`).

Only the streams the library must read are decompressed: object streams, cross-reference streams, the XMP
metadata stream, and embedded files (to measure them and check XML). The one exception is `readPageImage`, which decompresses a page's content streams (Flate only, at most 65,536 bytes of output, 262,144 stored bytes and 16 streams) to check what the page paints; image data, fonts and every other page stream are never decoded. Nothing is allocated from a count the file
declares (`/Size`, `/Index`, `/N`, `/Count`); what the data holds is counted instead.

The work runs in short steps and gives the event loop a turn every few milliseconds; the time limit is checked
inside steps too. The decoders of the general-purpose filters do the same in every decoder loop: at least every few milliseconds of work they check the time limit and the abort signal and give the event loop a turn. The event loop gets one more turn before a call resolves. A few single steps run to their end between two turns (the first reading of the input, zlib's native inflation, the scan of a long string, name or number); `SECURITY.md` lists them with their measured lengths. After `abort()` runs, the call rejects with `ABORTED` and never resolves with data; an abort sent by a timer or an event during the call takes effect within one step of being due. `timeoutMs` bounds the library's work: a call whose work ended within it does not fail with `TIMEOUT` because of that last turn. With the default limits the longest step measured
on the hostile test files was 131 ms (scanning a 19 MB string), the slowest file took 1.27 s (1.54 s with about 95 MB
of embedded XML to measure and check), and an abort took effect at most 4 ms after `abort()` ran (the numbers are in
[SECURITY.md](SECURITY.md#measured-worst-cases)). On ordinary files, opening takes about 11 to 19 % longer than in
0.1.0 without embedded files (median and total over the published files without any; files of 10 000 to 40 000
generated objects take 20 to 28 % longer) and about 30 to 40 % longer for a published e-invoice (median and total; a tenth of them take 50 to 70 % longer or more), for the checks behind `complete` and the measuring and checking of the files. On a server, run `inspect` in a child process with its own heap
limit, as shown in [docs/server.md](docs/server.md); a worker thread keeps the main thread free but does not
reliably contain memory exhaustion.

## Encrypted files

Files protected with the standard security handler (revisions 2 to 6: RC4 40 to 128 bit, AES-128, AES-256) are
read with a password. Without one, only the empty password is tried, which opens files that have an owner password
only (restrictions on printing or copying); `encrypted.userPassword` is then `false`.

- a password is needed and none was given: `ENCRYPTED`
- the password does not fit: `WRONG_PASSWORD`
- certificate (public-key) security, or an unknown revision or method: `UNSUPPORTED_SECURITY`

With the right password, everything inside is inspected, object streams included.

## Errors

Every failure is a `PdfToolsError` with a `code` and bounded `details` (numbers and fixed words only):

| Code | Meaning |
| --- | --- |
| `NOT_PDF` | no `%PDF-x.y` header in the first 1024 bytes |
| `DAMAGED` | the file cannot be read where something could hide: an object stream or cross-reference stream that cannot be decoded, a compressed-object entry that leads to nothing, an object header that is not a valid object number, an object found only by the header scan that cannot be parsed, no catalog; for `stamp` also page contents the wrapping cannot hold and page trees readers read differently (see [docs/api.md](docs/api.md#errors-of-stamp)). `details.truncated: true` when the file does not end with `%%EOF` (it was likely cut off: a hint, not a proof) |
| `ENCRYPTED`, `WRONG_PASSWORD`, `UNSUPPORTED_SECURITY` | see above |
| `LIMIT_EXCEEDED`, `TIMEOUT`, `ABORTED` | a limit, the time limit or the abort signal |
| `INVALID_ARGUMENT` | the input is not a `Uint8Array`, or an option is wrong (`details.path` names it) |
| `NOT_MERGEABLE` | an input of `merge` or of a merger's `add` holds something outside the form a merge accepts (`details.reason` says what) |
| `MISSING_GLYPH` | a character of a stamp's text has no glyph in the stamp's font (`details.codePoint`) |
| `IMAGE_INVALID` | the input of `imageToPdf` is not a JPEG or PNG of the accepted kinds, or is broken (`details.reason`) |
| `INTERNAL` | a defect in this library: please report it |

The library **fails closed** where something could hide, and reads damaged files where nothing can. Nothing
reachable is skipped silently:

- a reference that leads nowhere in an action position, or to an object that cannot be parsed, counts as
  `unresolved` (see above);
- a compressed-object entry whose object stream or index cannot be read, an object header that is not a valid
  object number, an object found only by the header scan that cannot be parsed, an object stream or
  cross-reference stream that cannot be decoded, and a file without a catalog are `DAMAGED`;
- a stream whose role is ambiguous (an object stream typed `/XRef`, a cross-reference stream without `/Type`, a
  `/Length` given by reference) is read in every role it could have.

Damage that PDF readers tolerate is tolerated and reported as `structure.repaired`: a wrong `startxref`, offsets
shifted by inserted bytes, cross-reference entries that lead to nothing or to another object, a mail header before
the file, garbage after it, junk between objects, a wrong stream `/Length`, a missing `endobj`, a cut-off last
object, a cross-reference chain that loops, a compressed-object entry whose object stream is not listed as a stream
in use holding it, for example redefined or freed by an incremental update (the object is still read from the
object stream that holds it). Where the cross-reference data cannot be followed, the file is read from what the
scan for object headers and the sequence of objects find, which is every object a reader could reach.

Trailers that disagree on `/Encrypt`, or on the file identifier of an encrypted file, are reported as
`structure.repaired` too. Nothing is read differently for that: each trailer key is taken from the newest trailer
that has it, so a file whose last trailer drops `/Encrypt` is still read, and reported, as encrypted.

A file that does not end with `%%EOF` (then only white space, within its last 1,024 bytes) is reported as
`structure.truncated`, and when it is refused as `DAMAGED`, with `details.truncated: true`: it was likely cut off
and can be asked for again. This is a hint, not a proof: bytes after `%%EOF` also set it for a whole file, and a
file cut right after an earlier revision's `%%EOF` reads as that older file without it. See
[docs/api.md](docs/api.md#inspect).

## What it does not do

- **It does not render.** It reads page contents only in `readPageImage` and `stamp`, within fixed caps, and it never
  decodes the images or fonts of a PDF file, so it does not find malformed images or fonts made to attack a viewer's
  decoders. (`imageToPdf` decodes the PNG images given to it where it must, under its own limits.)
- **It does not validate PDF/A.** `pdfa` is what the file claims in its XMP metadata (a claim is read only from
  packets of the usual XMP form; any other packet gives `null`). Use veraPDF to validate.
- **It does not check signatures** (planned).
- **It looks inside embedded files only to measure them and check XML.** An embedded file is counted, described and
  decoded to measure its size; an XML file is checked for well-formedness. Nothing else inside an embedded file is
  inspected.
- **It does not run or analyse scripts.** A script is counted, whatever it does.
- **It changes a file only by adding to it.** `stamp` appends an update and leaves the original bytes as they are;
  `merge` writes a new file from the inputs' pages and leaves the inputs as they are; removing active content from
  a file comes in a later version.

## How a file is read

Everything is this library's own code: the parser for values (numbers, strings, names, arrays, dictionaries, the
extent of each stream), which reads odd syntax the way pdf.js reads it and, where pdf.js and qpdf differ in a way
that changes what a dictionary holds, both ways ([docs/syntax.md](docs/syntax.md) lists every case); the reading of
the file structure, which collects object definitions from the sequence of objects, from every cross-reference
offset, from every object header anywhere in the file and from every object stream; decompression and decryption;
and the detection. Everything runs under the limits, with time checkpoints and abort, and keeps no state between
files. [SECURITY.md](SECURITY.md) describes the threat model and what the tests compare against other readers (qpdf,
Poppler and pdf.js).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in
[SECURITY.md](SECURITY.md).

## Licence

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for the dependency's licence.
