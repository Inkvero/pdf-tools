# API reference

```ts
import {
  open, inspect, readPageImage, merge, createMerger, stamp, imageToPdf, defaultLimits, defaultMergeLimits, defaultStampLimits,
  defaultImageLimits, PdfToolsError,
} from '@inkvero/pdf-tools';
import type {
  PdfDoc, Inspection, Metadata, EInvoiceClaim, EmbeddedFiles, EmbeddedFile, XmlCheck, OpenOptions, Limits,
  ActiveKind, ActiveCounts, PageSize, InfoField, PdfToolsErrorCode, PdfToolsErrorDetails,
  PageImage, PageImageOptions, PageImageRefusal, PageImageDetail, PageImageMaskFilter,
  MergeOptions, MergeResult, MergeReport, MergeInputReport, MergeDrop, MergeDropKind, MergeDropReason, MergeClaim,
  MergePdfaReason, MergeLimits, Merger, StampOptions, StampResult, StampReport, StampLimits, StampPosition, ImageLimits,
  ImageToPdfOptions,
} from '@inkvero/pdf-tools';
```

## `open(bytes, options?): Promise<PdfDoc>`

Reads the whole file under the limits and resolves to a `PdfDoc`. Rejects with a `PdfToolsError` for every
problem.

- `bytes`: a `Uint8Array` (a Node `Buffer` is one). It is copied first, so changing it while the call runs changes
  nothing. Anything else is `INVALID_ARGUMENT` with `details.path` `'bytes'`.
- `options` (`OpenOptions`, optional, a plain object; an unknown key is `INVALID_ARGUMENT`):
  - `limits?: Partial<Limits>`: changes to the default limits.
  - `signal?: AbortSignal`: stops the call with `ABORTED`. An already aborted signal rejects at once. After `abort()`
    runs, the call rejects with `ABORTED` and never resolves with data. The library gives the event loop a turn at
    least every few milliseconds of work and once more before it resolves. A few single steps run to their end between
    two turns (the first reading of the input, zlib's native inflation, the scan of a long string, name or number); `SECURITY.md`
    lists them with their measured lengths. An abort sent by a timer or an event during
    the call takes effect within one step of being due; an abort sent after that last turn comes after the call has
    resolved. Not promised: honouring an abort the host meant earlier by its own clock but whose `abort()` has not run.
  - `password?: string`: the user or owner password of an encrypted file. Without one, only the empty password is
    tried. A password that does not fit is `WRONG_PASSWORD`, unless the file opens without one.

## `inspect(bytes, options?): Promise<Inspection>`

`open(bytes, options)`, then `doc.inspect()`.

## `readPageImage(bytes, options?): Promise<PageImage>`

Describes the one image a page consists of, and returns that image's stored bytes, when the page is exactly that:
a single picture, stored as a JPEG, laid over the whole page, and nothing else but at most one stencil mask. This is the form of a scanned page.
Any other page is not an error: the call resolves to `{ ok: false, reason }`. The image is never decoded.

**The promise.** `readPageImage` returns a page's image when the page has the accepted form below, and that form is
checked against two readers: pdf.js 6.5.438 and poppler 26.11.0. Before a release, every generated file the call
accepts (every fixture, and every accepted mutation of two seeds of 10,000) is read by both, and the call's answer
(which image, its size, the page box, the rotation, that nothing else is painted) must agree with both, and the
two with each other, within 1 pt. This says nothing about any other program that reads PDF files, and nothing about
a file outside the form: such a file is refused.

- `bytes`: as for `open`. It is copied first.
- `options` (`PageImageOptions`, optional, a plain object; an unknown key, `password` included, is
  `INVALID_ARGUMENT`):
  - `pageIndex?: number`: the page, counted from 0; default 0. A value that is not a whole number of at least 0 is
    `INVALID_ARGUMENT` with `details.path` `'options.pageIndex'`. A whole number the file has no page for is the
    refusal `NO_PAGE`.
  - `limits?: Partial<Limits>` and `signal?: AbortSignal`: as for `open`. Damage, limits, the time limit and an
    abort reject with `PdfToolsError`, with the same codes as `open`. A content stream of the page whose
    compressed data is damaged (cut off, not Flate data, or not exactly one whole zlib stream followed by at most
    one end of line, for example followed by any other bytes) is damage like any other: the call rejects with
    `DAMAGED`.

An encrypted file is refused (`ENCRYPTED`), not opened; there is no password option.

### The result

```ts
{
  ok: true,
  pageIndex: 0,
  rotate: 0,                    // 0, 90, 180 or 270: the page's /Rotate, reported, not applied to the image
  image: {
    width: 2480, height: 3508,  // pixels, as the image dictionary says
    components: 3,              // 1 or 3
    colorSpace: 'DeviceRGB',    // 'DeviceGray' | 'DeviceRGB' | 'ICCBased'
    filter: 'DCTDecode',
    data: Uint8Array,           // the stored stream bytes: a JPEG file
  },
  mask: null,                   // or { width, height, filter }: see below
}
```

`data` is a view of the library's own copy of the input, never of your buffer, so changing your buffer afterwards
does not change it. The view keeps that whole copy alive (`data.buffer`) while you hold it; copy `data`
(`data.slice()`) to free the input early. Bytes after the JPEG's end marker that lie inside the stream's `/Length`
are returned as stored. `data` ends where the stream's `/Length` says. A reader that rebuilds a file's
cross-reference table instead of using it reads a stream up to `endstream`, not to `/Length`: poppler does so for
some files this call accepts (one with bytes before `%PDF-`, for instance) and then hands out the same image one
end of line longer than `data`. Of the image data only the markers before the scan are read, and nothing is decoded: the
data must begin as a JPEG and reach its scan header within 64 segments and its first 65,536 bytes (under the
call's time limit and abort), with exactly one frame header on the way, of a baseline or a progressive frame, that
says 8-bit samples and the same width, height and number of components as the image dictionary. Everything after
that is not read: `ok: true` says the page has this form and where the image's bytes are, not that they are a JPEG
a decoder accepts. A scan that is cut off or holds other bytes is returned as it is; check it when you decode it.

`mask` is `null`, or describes a stencil mask the page paints over the image: `{ width, height, filter }`, with
`filter` one of the nine filter names of check 16 or `null` for none. The mask is described, not applied, and its data is
not returned. A mask's data can say a size of its own, and readers differ on which size they paint, so where the
data says one it must be the `/Width` and `/Height` reported here: the `/Columns` and `/Rows` of a `/CCITTFaxDecode`
mask, the page information segment a `/JBIG2Decode` mask begins with (its later segments are not read), the frame
header of a `/DCTDecode` mask. The header of a `/JPXDecode` mask is not read. Nor is a mask's data decoded, so
data that does not match the dictionary is not detected: a `/CCITTFaxDecode` mask of `/Height 90` whose data ends
after 45 rows is described as 90 rows all the same, and readers paint the missing rows differently; nor is data
checked against `/K` (one-dimensional or mixed coding when `/K` is 0 or more). As for the image, check the data
when you decode it.

Of a mask this is all that is checked: its dictionary and the size its data says (check 16 below), that it is the only one and is painted after the image,
that no clip cuts it (check 15 below, the image's rule; a clip whose rectangle has an out-of-range number is refused even
when it holds the image or the mask), that it lies inside the crop box (what a reader shows: the crop box, else the media
box), and that the matrix it is painted under is only a scale and a move within the bounds of check 15, so a mask
turned other than by a half turn, or skewed, is refused, also when a later `cm` undoes the turn (a `cm` that a `Q` closes before the mask is painted is not counted). Nothing else is: its place and painted size inside the page, what its data paints, its fill colour
and its orientation (mirrored, or turned by a half turn, upside down) are neither checked nor reported, and each of these
reads like a full upright black mask (a white mask, a mask in a corner, a mirrored or upside-down mask).
So do not rebuild the page from the JPEG plus the mask.

`ok: true` is also given for files that carry scripts or embedded files. The function reads one page image and
judges nothing else.

A page that is not of this form gives `{ ok: false, pageIndex, reason, detail? }`. `reason` is one of the words
below; `detail` is present only where the reason has more to say. Both are fixed words, never text from the file.

### The checks and their order

The checks run in this fixed order and the first that fails gives the answer, so a file always answers the same.

| Order | Check | `reason` | `detail` |
| --- | --- | --- | --- |
| 1 | `pageIndex` is not a whole number of at least 0 | rejects: `INVALID_ARGUMENT` | |
| 2 | the file cannot be read under the limits | rejects with the codes of `open` | |
| 3 | `/Encrypt` in a trailer | `ENCRYPTED` | |
| 4 | the file is linearized | `NOT_SINGLE_READING` | `'linearized'` (linearized files are refused in this version) |
| 4 | the file has more than one revision | `NOT_SINGLE_READING` | `'revisions'` |
| 4 | the file needed repair, or has an object defined twice or hidden (`inspect().structure.repaired`, `.shadowedObjects` and `.hiddenObjects`), or an action reference that cannot be followed (`inspect().active.unresolved`) | `NOT_SINGLE_READING` | |
| 4 | the page tree is not strict: a node with kids whose `/Count` is not written as a whole number equal to the pages below it, a node reached twice, a page not typed `/Page` or with `/Kids`, a node with kids not typed `/Pages`, or a kid that is not a reference to a dictionary | `NOT_SINGLE_READING` | |
| 5 | the file has no page `pageIndex` | `NO_PAGE` | |
| 6 | an object read on the way (the page and what it inherits from, `/Resources`, its `/XObject` dictionary, each content stream, each XObject the content names, an ICC stream) has not exactly one definition, repeats a key, or has a `/Length` that is neither its data nor its data plus one end of line; a node on the page's way below the root whose `/Parent` is not a reference to the node above it, or a root that has a `/Parent`; `/Resources` or its `/XObject` present but not a dictionary; a name in the content that `/Resources` does not define; a reference that leads nowhere | `NOT_SINGLE_READING` | |
| 7 | a page dictionary key outside the accepted ones; `/Rotate` that is not a whole number written in digits, a multiple of 90, from -360 to 360; `/UserUnit` not 1; no usable `/MediaBox`: not four numbers, a number beyond ±14,400, or a width or height under 3 or over 14,400 points | `OTHER_CONTENT` | `'page-keys'` |
| 7 | `/Annots` that is not an empty array | `OTHER_CONTENT` | `'annotations'` |
| 8 | `/CropBox` that is not four numbers within ±14,400, that lies outside the media box on any edge (even by a hair), that is more than 1 pt inside it on an edge, or whose width or height is under 3 points | `NOT_WHOLE_PAGE` | `'crop-box'` |
| 9 | `/Contents` absent, empty or without a stream | `NO_IMAGE` | |
| 9 | a content stream with a filter other than none or one `/FlateDecode`, or with decode parameters | `OTHER_CONTENT` | `'content-filter'` |
| 9 | more than 16 content streams, 262,144 stored bytes or 65,536 decoded bytes | `OTHER_CONTENT` | `'content-limits'` |
| 10 | the content holds, at its first token outside the accepted form: a text operator | `OTHER_CONTENT` | `'text'` |
| | an inline image | `OTHER_CONTENT` | `'images'` |
| | a path or shading painted | `OTHER_CONTENT` | `'paint'` |
| | `Do` of a form XObject, or any other operator, operand or syntax; `Q` without `q`; a content stream other than the last (in the order `/Contents` lists them) that ends inside a comment, with no end of line after it in that stream (a comment that ends within its stream, or is left open in the last stream, is accepted) | `OTHER_CONTENT` | `'operators'` |
| | a number over 32 or a name over 127 characters | `OTHER_CONTENT` | `'operators'` |
| | more than 64 operators, or `q` nested deeper than 8 | `OTHER_CONTENT` | `'content-limits'` |
| 11 | a second image, or a second stencil mask, painted | `MORE_THAN_ONE_IMAGE` | |
| 12 | the image's filter is not exactly `/DCTDecode` | `UNSUPPORTED_FILTER` | `'JBIG2Decode'`, `'JPXDecode'`, `'CCITTFaxDecode'`, `'FlateDecode'`, `'LZWDecode'`, `'RunLengthDecode'`, `'other'`; `'filter-chain'` when `/DCTDecode` is in a chain |
| 13 | the image dictionary has a key outside the accepted ones, decode parameters, a bit depth other than 8, a colour space other than `/DeviceGray`, `/DeviceRGB` or `/ICCBased` with `/N` 1 or 3; an ICC profile whose stream dictionary has a key other than `/N`, `/Length`, `/Filter` and `/Alternate`, a `/Filter` other than the name `/FlateDecode`, or an `/Alternate` other than the name `/DeviceGray` with `/N 1` or `/DeviceRGB` with `/N 3` (pdf.js can paint with the alternate where poppler paints with the profile); a `/ColorSpace` entry in the page's `/Resources`, whatever it holds (a `/DefaultGray`, `/DefaultRGB` or `/DefaultCMYK` there replaces the device colour space of the image, and of the grey a mask is filled with, in poppler and not in pdf.js; the form names its colour space in the image dictionary only); or a width or height that is not a direct integer | `UNSUPPORTED_IMAGE` | |
| 14 | a side outside 1 to 20,000 pixels, or more than 40,000,000 pixels | `TOO_LARGE` | |
| 14 | the image data does not begin as a JPEG whose scan header comes within 64 segments and 65,536 bytes; it has no frame header before the scan, more than one, or one that is not of a baseline or progressive frame; or the frame header does not say 8-bit samples and the width, height and number of components of the image dictionary | `UNSUPPORTED_IMAGE` | |
| 15 | the image is not placed axis-aligned and unflipped, or is not within 1 pt, on every edge, of what a reader shows (the crop box where the page has one, else the media box); or a `cm` on the way is not only a scale and a move, or has a number beyond ±100,000, or leaves a scale outside 1/100,000 to 100,000 or a move beyond ±100,000 | `NOT_WHOLE_PAGE` | `'placement'` |
| 15 | a clip in force does not contain the image rectangle, or was set under such a `cm`, or by a `re` with a number beyond ±100,000; the same for the stencil mask: a mask painted under a clip that cuts any of it, or under a turned clip, is refused here as the image is (a clip that contains the whole mask is fine); this is checked when the mask is painted, after the checks of check 16 on its dictionary and data and before those on its place | `NOT_WHOLE_PAGE` | `'clip'` |
| 16 | the stencil mask is painted before the image, is not a 1-bit `/ImageMask` with the accepted keys, has a `/Decode`, has a filter that is not one of `/ASCIIHexDecode`, `/ASCII85Decode`, `/LZWDecode`, `/FlateDecode`, `/RunLengthDecode`, `/CCITTFaxDecode`, `/JBIG2Decode`, `/DCTDecode` or `/JPXDecode` (alone or in an array of one; `/Crypt` is refused), has a width or height that is not a direct whole number from 1 to 20,000 or more than 40,000,000 pixels, has `/DecodeParms` other than none or an empty dictionary (with `/CCITTFaxDecode`: direct whole numbers `/K` from -1 to 20,000, `/Columns` from 1 and `/Rows` from 0, each to 20,000, and the switches `/BlackIs1`, `/EndOfLine`, `/EncodedByteAlign`, `/EndOfBlock` as `true` or `false`; with `/JBIG2Decode`: only `/JBIG2Globals` as a reference), is a `/CCITTFaxDecode` mask whose `/Columns` (1,728 when absent, also when there is no `/DecodeParms`) is not its `/Width`, whose `/Rows` is present and not its `/Height`, or that has `/EndOfLine true` or `/EndOfBlock false`, is a `/JBIG2Decode` mask whose data does not begin with a page information segment (type 48, no referred segments, page 1, 19 bytes) of its `/Width` and `/Height`, is a JPEG whose frame header does not say its width and height and one component (read as for the image), or is painted under a `cm` that is not only a scale and a move within the bounds of check 15 (also when a later `cm` undoes the turn, but not when a `Q` closes it before the mask: a mask turned other than by a half turn, or skewed, is refused; a mirrored one or one turned by a half turn is not), or not inside the crop box (what a reader shows: the crop box where the page has one, else the media box) | `OTHER_CONTENT` | `'images'` |
| 17 | the content ends and no image was painted | `NO_IMAGE` | |

The accepted content is made of `q`, `Q`, `cm`, `re` followed by `W n` (a clip), `ri`, `g` (with a value from 0
to 1) and `Do`. Operands are plain numbers and names, and a name is made of letters, digits, `.`, `_` and `-`.
The page dictionary may hold `/Type`, `/Parent`, `/Resources`, `/Contents`, `/MediaBox`, `/CropBox`, `/Rotate`,
`/Thumb`, the other page boxes, `/Group`, `/StructParents`, `/Tabs`, `/Metadata`, `/PieceInfo`, `/LastModified`,
`/ID`, `/PZ`, `/B`, `/Dur`, `/Trans`, `/Annots` (empty) and `/UserUnit` (1).

The refusal of a file that needed repair (check 4) follows the file's structure and the objects of its pages:
the call does not read the document's metadata, so a file whose only damage is there (an XMP metadata stream that
cannot be decoded, which `inspect()` reports as `repaired`) is not refused for it.

Pages, resources and lengths may be in object streams, and the cross-reference may be a stream: the file is read
as `open` reads it, and the same rules apply to what is found there.

Numbers, as the checks above state them, are bounded by what both pdf.js and poppler read the same way: the
boxes' numbers (±14,400) and sides (3 to 14,400 points; ISO 32000-1:2008, Annex C.2 recommends sides of 3 to
14,400 units, a recommendation, not a rule of the file format), `/Rotate` (a multiple of 90 within ±360), the
operands of `cm` (only scale and move: `a 0 0 d e f`, each within ±100,000, and every `cm` leaving the matrix in force a scale from 1/100,000 to 100,000 and a move within ±100,000) and of `re` (within ±100,000), the mask's sides and pixels (as the image's), and the
mask's `/DecodeParms`, whose `/Columns` and `/Rows` are the mask's own size. A file with a number outside these is refused with the reason of the check it belongs to; it
is not repaired into the form.

`'text'` says only that the first thing outside the accepted form was a text operator: the call does not look at
whether the text is visible. The caps (16 content streams, 262,144 and 65,536 bytes, 64 operators, nesting 8, 20,000
pixels a side, 40,000,000 pixels) are fixed; no option changes them. Each loop over the content checks the time
limit and the abort signal.

## `merge(inputs, options?): Promise<MergeResult>`

Appends whole documents, in order, into one new file: for printing many letters as one job, for example. Each
input is read as `open` reads it, checked against the form a merge accepts (below), and its pages are copied with
everything they reach. What the merged file carries of each input, and what it leaves out, is in `report`.
Rejects with a `PdfToolsError` for every problem; an input outside the accepted form is refused, never changed into
it.

```ts
const { bytes, report } = await merge([letter, invoice, terms], { padToEven: true });
```

- `inputs`: an array of at least one `Uint8Array` (a `Buffer` is one). Fewer is `INVALID_ARGUMENT` with
  `details.path` `'inputs'`; an element of another kind is `INVALID_ARGUMENT` at `'inputs[i]'`; more than
  `maxInputs` is `LIMIT_EXCEEDED` before any input is read. The inputs are read one after another, each copied when
  its turn comes: change none of them until the call has settled.
- `options` (`MergeOptions`, optional, a plain object; an unknown key is `INVALID_ARGUMENT`). They are checked
  before the inputs.
  - `padToEven?: boolean`: add a blank A4 portrait page (595.28 by 841.89 points, no content) after each input
    with an odd number of pages, so that each input starts on a new sheet when printed on both sides. Default
    `false`.
  - `pdfa?: 'keep' | 'drop'`: default `'keep'`: the result claims PDF/A-2b when every input allows it (see
    [PDF/A](#pdfa)); `'drop'`: the result claims no PDF/A level, whatever the inputs claim. Any other value is
    `INVALID_ARGUMENT`.
  - `limits?: Partial<Limits & MergeLimits>`: the fields of `Limits` apply to each input on its own, as `open` applies
    them (`maxBytes` to each input, `timeoutMs` to the reading and copying of each input and to the writing of the
    result); the fields of `MergeLimits` to the merged file.
  - `signal?: AbortSignal`: stops the whole call, as for `open`.
  - `timeoutMs?: number`: time for the whole call, in milliseconds, a whole number of at least 1. Without it, the
    call is bounded only by `limits.timeoutMs` for each input and for the writing.

**The merged file.** A `%PDF-1.7` file with a classic cross-reference table and plain objects (no object streams):
a catalog, one page tree with every page in order, and the objects the pages reach. An object that several inputs
hold alike (a logo, a font) is kept once. The attributes a page inherits from its page tree (`/Resources`,
`/MediaBox`, `/CropBox`, `/Rotate`) are given on each page: the boxes and the rotation written on it, the resources
referred to from it. A resource dictionary that a node of the page tree holds itself is written once, as an object
of its own, and each page below that node refers to it, so that it is not written again for every page. A page
without resources anywhere gets empty ones, which readers take as the default. Boxes and a rotation that a node of
the page tree holds are therefore written again on each page below it; every other value of an input is written
once. The catalog holds the page tree; `/Lang` when every input has the same one; and,
when the result claims PDF/A-2b, its XMP metadata and output intent ([PDF/A](#pdfa)). There is no Info dictionary
and no date, and `/ID` is made from the file's own bytes, so the same inputs and options give the same bytes.

**One input** is checked as every input is, then given back byte for byte: no padding, nothing left out (earlier
revisions of an updated file included), with `report.inputs[0].unchanged` set, `pdfa` `null` and
`report.pdfaReason` `'unchanged'` (the file keeps whatever claim it makes itself). Its copy is made to check it,
under the limits of the merged file as a merged file of that input alone, and `maxMergedBytes` is checked against the
input itself too. That copy can be larger than the input (its strings are written as hex strings), so with a
`maxMergedBytes` between the two lengths the input is refused with `LIMIT_EXCEEDED`, although the file it would give
back is within the limit. The default limits (inputs of at most 20 MB, a merged file of 500 MB) cannot reach this.

**Time.** Each input is read and copied in short steps, with the event loop given a turn at least every few
milliseconds, but for the single steps `SECURITY.md` lists (zlib's inflation of one stream, such as a PDF/A profile,
among them) and for taking in an input once it is copied, which runs at once after the add's last check (at most
38 ms at the default limits); each loop over an input's objects and over the merged file checks the time limit
and the abort signal. An input that fails or is stopped part way leaves nothing behind. After `abort()` runs, the call
rejects with `ABORTED` and never resolves with data.

### The accepted form

Everything not listed here is refused. The checks run in a fixed order, so an input outside the form in several
ways is always refused for the same one: encryption, damage, signatures, active content, the catalog, each page,
then each object the pages reach.

| An input has | What `merge` does | Why |
| --- | --- | --- |
| Encryption of any kind, also with an empty user password | refused, `ENCRYPTED` | decrypting would remove a protection the sender set |
| A signature anywhere (a signature value with `/ByteRange`, a signature field, `/Perms`, `/DSS`, `/Legal`) | refused, `signature` | a merge breaks a signature |
| Damage: a file that needed repair to be read, hidden objects, an object that cannot be decoded, an irregular page tree, a page tree node or an object the pages reach that readers read differently (irregular syntax, a key written twice, a further reading of its syntax, a stream whose `/Length` does not give its data, a reference under another generation than the object in force for its number) | refused, `DAMAGED` | the copy would be one reading of a file other readers read otherwise |
| Incremental updates | kept: only the definitions in force are copied; `replacedDefinitions` counts those left behind | earlier revisions do not reach the result |
| Object streams and cross-reference streams | kept: read, and written as plain objects | |
| Active content counted by `inspect()` in any revision: every kind but `uri`, `uriOther`, `embeddedFile` and `openAction` (scripts, launch, submit and import actions, XFA, rich media, 3D, media, embedded go-to, active additional actions, and `unresolved`) | refused, `active-content` | |
| A form with fields, a form field or a widget annotation the pages reach, an XFA form to render | refused, `form` | fields merge by name, and leaving out widgets loses what they show |
| A form without fields | left out, without a report entry | nothing is lost |
| Links to the web (a URI action), or to a page of the same input (a destination array, or a go-to action with one) | kept, the page reference leading to the copied page | |
| A link to a named destination (a name or a string, as `/Dest` or as a go-to action's `/D`) | the destination left out, the link kept; reported as `link-destinations` | names are not carried |
| Any other link action, a link to a destination that is not a page of the input, an action with a next action | refused, `action` (links to other files and to programs are active content first) | |
| Additional actions (`/AA`) anywhere the pages reach, and on the catalog | refused, `action` | |
| An open action that is a destination or a go-to action | left out, reported | |
| Any other open action | refused, `action` | |
| Optional content (`/OCProperties`, `/OC` on anything the pages reach, an optional content group) | refused, `optional-content` | leaving it out changes what is shown |
| An embedded file the pages reach (a file attachment annotation, a file specification with embedded files) | refused, `attachment` | attachments are not carried into the result |
| Associated files (`/AF`) of the catalog, a page, or an object the pages reach | left out, the files named in `attachments` | |
| The logical structure (`/StructTreeRoot`, `/MarkInfo`, pages' `/StructParents`) | left out, reported; the marked content in the pages stays | the result is not a tagged file |
| Other annotations without actions | kept as they are, `/P` leading to the copied page, a popup kept with its parent | |
| A reference from what the pages reach to the catalog or to a page tree node | refused, `page-tree-reference` | |
| A page without a usable media box (four numbers) on itself or above it | refused, `DAMAGED`, `no media box` | |
| A page attribute of the wrong form, as the page has it or else the nearest node above it that gives it (null, or a reference to nothing, does not give it): `/Resources` that is not a dictionary, `/CropBox` that is not four numbers, `/Rotate` that is not a whole multiple of 90 written in digits (`90.0` is not) | refused, `DAMAGED`, `page attribute` | readers skip such a value and take one from further up the page tree, or none, each in its own way; the merged page has nothing above it |
| No pages | refused, `no-pages` | readers refuse a file without pages |
| Pages of any size and rotation | kept as they are; padding is A4 portrait | |

The catalog's keys:

| Key | What `merge` does |
| --- | --- |
| `/Type`, `/Pages` | kept: the merged file's own catalog and page tree take their place |
| `/Version`, `/Extensions` | left out, reported as `version`: the merged file has its own |
| `/PageLabels`, `/Dests`, `/Outlines`, `/Threads`, `/ViewerPreferences`, `/PageLayout`, `/PageMode`, `/PieceInfo` | left out, reported: document-level navigation, settings and application data |
| `/Names` | each name tree left out and reported (`named-destinations`, `attachments` with the files named, or `name-trees`); an empty tree without an entry; a script in it is active content |
| `/OpenAction` | a destination or a go-to action left out and reported; any other refused, `action` |
| `/AF` | left out, the files named |
| `/StructTreeRoot`, `/MarkInfo` | left out, reported as `structure` |
| `/Metadata` | left out, reported as `metadata`: a merged file that claims PDF/A has XMP metadata of its own |
| `/OutputIntents` | when the result claims PDF/A, the first input's output intent is carried (and each input's equals it), so none is reported; otherwise left out, reported as `output-intents` |
| `/Lang` | carried when every input has the same one (the same bytes), and then not reported; otherwise left out, reported as `language` |
| `/AcroForm` | a form without fields left out; any other refused, `form` |
| `/NeedsRendering` | refused, `form` |
| `/AA` | refused, `action` |
| `/OCProperties` | refused, `optional-content` |
| `/Perms`, `/DSS`, `/Legal` | refused, `signature` |
| `/URI` (the base of relative links: without it, links kept would lead elsewhere), `/Collection`, `/Requirements`, `/DPartRoot`, `/SpiderInfo` | refused, `catalog-key` |
| any other key | refused, `catalog-key`, without `details.key` |

The trailer's `/Info` dictionary is left out and reported as `document-info`.

A page's keys:

| Key | What `merge` does |
| --- | --- |
| `/Type`, `/Parent` (written anew), `/Resources`, `/MediaBox`, `/CropBox`, `/Rotate` (given on each page, inherited or not, as **The merged file** above says), `/LastModified`, `/BleedBox`, `/TrimBox`, `/ArtBox`, `/BoxColorInfo`, `/Contents`, `/Group`, `/Annots` (each annotation checked), `/Tabs`, `/UserUnit`, `/VP`, `/Dur`, `/Trans`, `/ID`, `/PZ`, `/TemplateInstantiated` | kept |
| `/Thumb`, `/B`, `/PieceInfo`, `/Metadata`, `/AF` | left out, reported as page data (page XMP can hold personal data) |
| `/StructParents` | left out, reported as `structure` |
| `/AA` | refused, `action` |
| `/SeparationInfo`, `/PresSteps`, `/OutputIntents`, `/DPart` | refused, `page-key` |
| any other key | refused, `page-key`, without `details.key` |

### PDF/A

With `pdfa: 'keep'` (the default), the result claims PDF/A-2b when every input allows it:

- its XMP metadata claims PDF/A part 2, conformance A, B or U (as `inspect()` reads the claim: `pdfa.part` 2);
- it is not a PDF 2.0 file (neither its header nor its catalog's `/Version` says 2.0);
- its catalog has exactly one output intent, whose `/S` is `/GTS_PDFA1` and whose ICC profile
  (`/DestOutputProfile`) can be decoded under the input's limits;
- that output intent, and everything it reaches, is within [the accepted form](#the-accepted-form): it is copied
  as the objects the pages reach are, by the same rules. One that is not (it holds something a merge refuses, such
  as optional content or a reference to the page tree, or something damaged, such as a reference under another
  generation than the object in force) does not make the input refused: the input is merged as it would be with
  `pdfa: 'drop'`, and nothing of that output intent is in the result;
- that profile, decoded, and its `/OutputConditionIdentifier` are the same as the first input's (the profiles are
  compared by what they decode to, not by how they are stored).

The result then has the first input's output intent, once, copied as the objects the pages reach are (its profile
kept once, also when the pages use it); a new XMP packet in the catalog's `/Metadata` (an unfiltered UTF-8 stream)
with `pdfaid:part` 2, `pdfaid:conformance` B, `dc:format` `application/pdf` and `pdf:Producer` naming this package
and its version, and nothing else: no date, and nothing of the inputs' own metadata; and `/Lang` when every input
has the same one. A level A or U claim becomes level B: the logical structure is not carried. `result.pdfa` is
`{ part: 2, conformance: 'B' }`.

**The claim is carried, not validated.** The library does not check that the pages conform to PDF/A-2b; it
relies on every input's own claim, and on the document objects it writes itself. Validate with veraPDF where it
matters.

When PDF/A is not kept, the result has no XMP metadata and no output intent (each input's are left out and
reported), `result.pdfa` is `null`, `report.pdfaReason` says why, and `report.pdfaInput` names the input that
decided it: the first input that breaks the rule, and for that input the first of these that applies:

| `pdfaReason` | Why | `pdfaInput` |
| --- | --- | --- |
| `not-requested` | the call passed `pdfa: 'drop'` | `null` |
| `unchanged` | one input, given back as it was; it keeps whatever claim it makes | `0` |
| `no-claim` | the input's XMP metadata claims no PDF/A level, or it has none | the input |
| `other-part` | it claims a PDF/A part other than 2 (PDF/A-3 e-invoices, for example) | the input |
| `other-conformance` | it claims PDF/A-2 with a level other than A, B or U, or without one | the input |
| `pdf-2.0` | its header or its catalog's `/Version` says PDF 2.0 | the input |
| `no-output-intent` | it has no output intent, or one whose `/S` is not `/GTS_PDFA1` | the input |
| `several-output-intents` | it has more than one output intent | the input |
| `no-profile` | its output intent has no ICC profile stream that can be decoded | the input |
| `bad-output-intent` | its output intent, or something it reaches, is outside the accepted form | the input |
| `other-profile` | its ICC profile, decoded, differs from the first input's | the input |
| `other-condition` | its `/OutputConditionIdentifier` differs from the first input's | the input |

**Claims besides PDF/A.** An input's XMP metadata may make other claims, which the result never carries (its own
XMP holds only the PDF/A claim, and it is not a tagged file). `report.inputs[i].claims` names those of input `i`:
`'pdf-ua'` for a PDF/UA part (`pdfuaid:part`, read as the PDF/A claim is), `'e-invoice'` for an e-invoice
declaration as `readMetadata().eInvoice` reads it (its invoice file is an attachment, left out too).

### The result

```ts
interface MergeResult {
  bytes: Uint8Array;                            // the merged file
  pdfa: { part: 2; conformance: 'B' } | null;   // the claim the result carries (see PDF/A), else null
  report: MergeReport;
}
interface MergeReport {
  inputs: MergeInputReport[];                   // one per input, in order
  pdfaReason: MergePdfaReason | null;           // why pdfa is null (see PDF/A); null when it is not
  pdfaInput: number | null;                     // the input pdfaReason is about
}
interface MergeInputReport {
  pages: number;                                // the input's pages, without padding
  padded: boolean;                              // a blank page was added after it
  unchanged: boolean;                           // the only input, given back as it was
  dropped: MergeDrop[];
  attachments: (string | null)[];               // the names of its embedded files, none of which is in the result
  replacedDefinitions: number;                  // definitions an incremental update replaced, left behind
  claims: MergeClaim[];                         // claims besides PDF/A its XMP makes, not carried
}
interface MergeDrop {
  kind: MergeDropKind;                          // a word of the table below
  reason: MergeDropReason;                      // 'document-level' | 'structure' | 'page-data' | 'named-destination'
  count: number;
}
type MergeClaim = 'pdf-ua' | 'e-invoice';
// MergePdfaReason: the words of the table under PDF/A, from 'not-requested' to 'other-condition'.
```

Every type named here is exported. `dropped` lists what was left out of the input, by kind, in the order of the
table below; `count` is the number of entries left out of that kind: one for an entry of the document, one per page
or per link for the others.
`attachments` holds each embedded file's `/UF`, else its `/F`, or `null`: text from the file, so treat it as
untrusted input. `pdfaReason`, `pdfaInput` and `claims` are described under [PDF/A](#pdfa); for one input given back
as it was, `dropped`, `attachments` and `claims` are empty.

| `kind` | What was left out | `reason` |
| --- | --- | --- |
| `outline` | `/Outlines` | `document-level` |
| `page-labels` | `/PageLabels` | `document-level` |
| `named-destinations` | `/Dests`, the `/Dests` name tree | `document-level` |
| `attachments` | the `/EmbeddedFiles` name tree, `/AF` of the catalog; `/AF` of a page or of an object the pages reach | `document-level`; `page-data` |
| `name-trees` | any other name tree | `document-level` |
| `viewer-settings` | `/ViewerPreferences`, `/PageLayout`, `/PageMode` | `document-level` |
| `document-info` | the trailer's `/Info` | `document-level` |
| `open-action` | `/OpenAction` | `document-level` |
| `structure` | `/StructTreeRoot`, `/MarkInfo`, pages' `/StructParents` | `structure` |
| `metadata` | the catalog's `/Metadata` | `document-level` |
| `output-intents` | `/OutputIntents`, when the result claims no PDF/A level | `document-level` |
| `language` | `/Lang`, when the inputs have not all the same one | `document-level` |
| `version` | `/Version`, `/Extensions` | `document-level` |
| `threads` | `/Threads` | `document-level` |
| `application-data` | `/PieceInfo` of the catalog; of a page | `document-level`; `page-data` |
| `thumbnails` | pages' `/Thumb` | `page-data` |
| `page-metadata` | pages' `/Metadata` | `page-data` |
| `beads` | pages' `/B` | `page-data` |
| `link-destinations` | a link's named destination | `named-destination` |

The reasons: `document-level`, data about the whole document that a merged file does not carry; `structure`, the
logical structure is not carried, so the result is not a tagged file; `page-data`, data attached to a page that
is not needed to show or print it; `named-destination`, a link led to a named destination, and names are not
carried.

### `MergeLimits` and `defaultMergeLimits`

| Limit | Default | Checked |
| --- | --- | --- |
| `maxInputs` | 2 000 | inputs of one call of `merge`, before any is read; inputs a merger holds at once, before an add reads its input |
| `maxMergedPages` | 20 000 | pages of the merged file, blank pages included, before an input's pages are copied |
| `maxMergedObjects` | 2 000 000 | objects of the merged file, its catalog and page tree included, as an input's objects are copied and before they are kept |
| `maxMergedBytes` | 500 000 000 | bytes of the merged file, as an input's objects are copied and before they are kept (the length is known exactly then) |

Each is a whole number of at least 0. `defaultMergeLimits` is a frozen object with these values. Past one, the call
rejects with `LIMIT_EXCEEDED`, `details.limit` naming it, `details.value` its value and, for `merge`,
`details.input` the input that would pass it (none for `maxInputs`).

**What `merge` counts.** A later input can take something away from the merged file: the first input's output
intent and the XMP packet once an input breaks the PDF/A rule, `/Lang` once an input has another or none. So after
each input `merge` counts only what no later input can take away: the file without its PDF/A objects and without
`/Lang`. That part only grows from one input to the next, so a merge refused part way would be refused for its
finished file too. When the inputs are all in, the finished file is checked, PDF/A objects and `/Lang` included,
before it is written; a refusal then names no input. So `merge` refuses a merge exactly when its finished file is
over a limit (one input alone is checked through its copy, as [`merge`](#mergeinputs-options-promisemergeresult)
says under "One input").

**What a merger counts.** For `createMerger` the limits count the inputs present and the file as it stands after
each add, PDF/A objects and `/Lang` included, which is what `size` gives: an add is refused when the file with it
would be over a limit, also when a later add would make it smaller again. Taking an input out makes room again.

**As an input is copied.** Each object its pages reach is counted against `maxMergedObjects` and `maxMergedBytes`
as it is kept, before the copy goes on: its bytes as the merged file writes them, without the digits of object
numbers, and its entry in the cross-reference table. That is never more than it adds to the file, so an input
refused part way through its copy is one the exact count would refuse too, and the copy of an input far over a
limit stops early.

### Errors of `merge`

An error about one input (`NOT_PDF`, `DAMAGED`, `ENCRYPTED`, `UNSUPPORTED_SECURITY`, `LIMIT_EXCEEDED`,
`NOT_MERGEABLE`) names it in `details.input`, counted from 0. `TIMEOUT`, `ABORTED`, `INVALID_ARGUMENT` and
`INTERNAL` do not, nor does a `LIMIT_EXCEEDED` for `maxInputs` or for the finished file (see
[`MergeLimits`](#mergelimits-and-defaultmergelimits)). A merger's `add` rejects with the same codes, without
`details.input`: the input is the one it was given.

`NOT_MERGEABLE` means an input holds something outside the accepted form. `details.reason` is one of:
`'signature'`, `'form'`, `'active-content'`, `'action'`, `'optional-content'`, `'attachment'`,
`'page-tree-reference'`, `'catalog-key'`, `'page-key'`, `'no-pages'`. Where a key of the tables above is refused,
`details.key` names it (for example `'OCProperties'`); a key in no table is refused without being named, since
error details never hold text from the file. `DAMAGED` gives its reason in `details.reason` too; among them
`'no media box'` and `'page attribute'` for the pages' attributes (see [the accepted form](#the-accepted-form)).

## `createMerger(options?): Merger`

The merge of `merge`, one input at a time: each input is read and copied when it is added, and its buffer is let go
then, so the caller need not hold every input until the end; the exact length of the file is known after every
step; and an input can be taken out again, leaving no trace of it in the file. For a print job that must stay under
a size, for example:

```ts
const m = createMerger({ padToEven: true });
for (const letter of letters) {
  const { id } = await m.add(letter);
  if (m.size > 50_000_000) {
    m.remove(id); // the file is now the one a merger that never had this letter writes
    break;
  }
}
const { bytes, pdfa, report } = await m.finish();
```

```ts
function createMerger(options?: Omit<MergeOptions, 'signal' | 'timeoutMs'>): Merger;
interface Merger {
  add(bytes: Uint8Array, call?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ id: number; pages: number; padded: boolean }>;
  remove(id: number): void;
  readonly size: number;
  readonly pages: number;
  finish(call?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MergeResult>;
}
```

- `options`: those of `merge` without `signal` and `timeoutMs` (`padToEven`, `pdfa`, `limits`), checked as `merge`
  checks them. An invalid one throws `INVALID_ARGUMENT` at once; `signal` and `timeoutMs` are unknown keys here, since
  each call has its own.
- `add(bytes, call?)`: reads one input as `merge` reads each (under its `Limits`, against the accepted form and the
  limits of the merged file), copies what its pages reach, and resolves to `{ id, pages, padded }`: an id this
  merger never gives again, the input's pages without padding, and whether a blank page follows it. The bytes are
  copied when the call starts; the merger keeps no reference to them and nothing it keeps is a view of them (it keeps
  objects written anew and copies of their stream data). `call.signal` and `call.timeoutMs` bound this call
  (`limits.timeoutMs` when `timeoutMs` is not given). An add that rejects, for any reason (an input refused, a limit,
  the time limit, an abort, a bad argument), leaves the merger as it was: the same `size`, `pages` and file.
- `remove(id)`: takes the input out, at once: its pages, and every object no other input present uses, are not in
  the file. An object it shares with others (a logo) stays, and the file is byte for byte the one a merger that never
  had the input writes, with the PDF/A decision, `/Lang` and the report made from the inputs present (an input that
  kept the file from claiming PDF/A-2b no longer does once it is out). An id the merger does not hold (never given,
  or taken out already) throws `INVALID_ARGUMENT` with `details.path` `'id'`.
- `size`: the exact length in bytes of the file `finish` would give now, after every add and every remove, PDF/A
  objects included as the inputs present decide them; 0 with no input. Each add and remove keeps it up to date, so
  reading it costs nothing.
- `pages`: the pages of the file now, blank pages included.
- `finish(call?)`: writes the file of the inputs present, in the order they were added, and resolves to a
  `MergeResult` as `merge` gives it: `report.inputs` lists the inputs present, in that order, and `pdfaInput` counts
  among them. With no input it rejects with `INVALID_ARGUMENT`, as `merge([])` does, and the merger takes more
  inputs. **One input is written as a merged file** (padding, what is left out, the PDF/A rule): only `merge` gives a
  single input back unchanged. A finish that rejects leaves the merger as it was; after one that resolves the merger
  takes no more calls, and `size` and `pages` keep the values of the file it gave.
- **One call at a time.** A call made while an `add` or a `finish` runs, and any call after a `finish` that resolved,
  is refused with `INVALID_ARGUMENT` and `details.path` `'merger'`: `add` and `finish` reject, `remove` throws. While a
  call runs, `size` and `pages` give the state before it.
- **Limits.** Those of `MergeLimits` count the inputs present: `maxInputs` the inputs the merger holds at once, the
  others the file as it would be with the input being added. Taking an input out makes room again.
- **Time.** Each add and the finish work in short steps, as `merge` does. `remove` runs at once; its work is bounded
  by the objects of the input and of a few others, and a short look at each input present (inputs that have the same
  `/Lang` or output condition hold one string for it, so these compare at once however long they are), not by the
  whole file.

`merge(inputs, options)` with two inputs or more gives the bytes, the claim and the report of a merger given the same
inputs in order and finished.

## `stamp(bytes, options): Promise<StampResult>`

Draws a short text (one to three lines) on every page and returns the file with an incremental update after its own
bytes. The original bytes are kept as they are, so an earlier revision, a signed one included, can still be read
and checked.

**What the stamp is, and is not.** The stamp is a visible note on every page, for example of who received or opened
the copy and when. It is not a security control: whoever holds the file can also crop the page or photograph it, and
the original file can always be taken back from the stamped one, since the stamp only appends. The checks below hold
every page to forms that PDF readers draw alike, and real files are checked to show the stamp, readable and in place,
with nothing else on the page changed, in four readers: pdf.js, poppler, MuPDF, and PDFium as Chromium's built-in
viewer uses it. A file built to make readers disagree may still show the stamp differently in one of them, or not at
all; the kinds known today are listed under **What is not blocked** below.

```ts
import { stamp } from '@inkvero/pdf-tools';

const { bytes, report } = await stamp(pdf, { text: 'Received 2026-12-22 · No. 4711', position: 'bottom-right' });
if (report.signed) console.warn('the file was signed: readers will say it was changed after signing');
```

- `bytes`: as for `open`. It is copied first.
- `options` (`StampOptions`, a plain object; an unknown key is `INVALID_ARGUMENT` with `details.path` naming it):
  - `text: string`: 1 to 500 characters after it is put in NFC and soft hyphens (U+00AD) are removed, and not only
    white space; DŽ (U+01C4) counts as two characters, since it is drawn as D and Ž. Otherwise `INVALID_ARGUMENT`
    with `details.path` `'options.text'`. The text is one line as given: the stamp breaks it at spaces only, and a
    tab, a line break or any other control character has no glyph (`MISSING_GLYPH`, or `?` with `'replace'`).
  - `position?: StampPosition`: `'bottom-left'` (the default), `'bottom-center'`, `'bottom-right'`, `'top-left'`,
    `'top-center'` or `'top-right'`, on the page as a viewer shows it.
  - `size?: number`: the font size in points, 4 to 24; default 7.
  - `color?: [number, number, number]`: RGB, each 0 to 1; default `[0.35, 0.35, 0.35]`.
  - `margin?: number`: points from the edges of the visible page, 0 to 144. Without it the stamp keeps 12 points
    from the top or bottom edge and 24 from the sides; with it, the given margin at every edge.
  - `missingGlyph?: 'refuse' | 'replace'`: what happens to a character the stamp's font has no glyph for.
    `'refuse'` (the default) rejects with `MISSING_GLYPH` and `details.codePoint`; `'replace'` draws `?` in its place
    and lists the character in `report.replaced`.
  - `limits?: Partial<Limits & StampLimits>`, `signal?: AbortSignal`, `timeoutMs?: number`: as for `open`, with the
    defaults of [`defaultStampLimits`](#stamplimits-and-defaultstamplimits).

A value out of range or of the wrong type is `INVALID_ARGUMENT` with `details.path` naming the option, for example
`'options.size'` or `'options.color'`.

**`open` and `stamp`.** `open` reads a file's structure and does not decode page content, so a file that opens can
still be refused by `stamp`, for example a page whose content is written with ASCII85 data outside
[the accepted form](#ascii85-data), or cannot be ended (see below). A caller that must know at intake whether a
file can be stamped calls `stamp`.

**Which files.** The file is read as `open` reads it, under the stamp's limits: repaired files included where an
update can be written that every reader reads alike (see **What is written**), and encrypted files that open without
a password (an owner password only). An encrypted file that needs a password is
`ENCRYPTED`; there is no password option. Every page the page tree holds is stamped, also a page written directly in
its parent's `/Kids` (it is stamped through a new version of that parent, which must itself be an object: otherwise
`DAMAGED`, see below) and a page without a usable media box (it is given the 612 by 792 point box readers use for
it; beside a usable `/CropBox`, where readers do not agree on its size, the page is `DAMAGED`, see below).

**What is written.** For each page, a new version of the page object, with every key it has or inherits kept, except:

- `/Contents` becomes the page's own contents, wrapped in `q` and `Q`, followed by the stamp. A page without
  `/Contents` (absent, or `null`) gets the stamp alone; a page whose `/Contents` is an empty array keeps it and is
  wrapped as any other. A page whose `/Contents`, or an entry of its array, leads to no stream is `DAMAGED` (see the
  reasons below). The wrapping keeps the stamp independent of the state the page's own
  content leaves behind: a page whose content ends with more `Q` than it has `q` before them gets that many more `q`
  before it, and a page whose content leaves `q` open gets that many more `Q` after it, up to 1,024 either way. A
  text object or a marked-content sequence (`BMC`, `BDC`) the content leaves open is ended after it (`ET`, `EMC`), so
  that no optional content group the page left open can hide the stamp. A page that needs more, and a page whose
  content ends inside a string, an array or a dictionary, is `DAMAGED`.
- **A page whose own content streams hold an inline image is `DAMAGED`**, with the reason `'page contents with an
  inline image'` and `details.page`. Readers end an inline image's data by rules of their own (the length its width
  and height give, the filter's end mark, the first `EI` with or without white space after it, a look ahead at what
  follows), so the `q` and `Q` after it can be counted differently and no wrapping is right for all of them. A
  reader starts an inline image only at the word `BI`, and pdf.js reads one inside an array or a dictionary too and
  splits longer words such as `qBI`, so the page is refused wherever its content streams hold the bytes `BI` in a
  word or a name, at any depth of arrays and dictionaries, outside strings, hex strings and comments (a `B` at the end
  of one stream and an `I` at the start of the next count too). `BI` inside a string, a hex string or a comment is
  stamped. An inline image inside a form, a pattern or a Type 3 glyph is refused by the next rule; inside an
  annotation appearance it is stamped.
- **Only contents that every reader reads alike are wrapped.** The wrapping counts the page's `q` and `Q` as readers
  count them, and readers split some contents into operators differently (pdf.js, poppler and MuPDF each have their
  own rules), so a page is stamped only when its contents are of a form they all read alike; any other page is
  `DAMAGED`, with the reason `'page contents that readers read differently'`. The accepted form:
  - each word outside arrays and dictionaries is one word to every reader: a number of the plain form (digits with
    at most one point, after at most one sign; not one with an exponent, such as `1e5`), or a word of at most 128
    bytes that pdf.js does not split. Words are separated by white space as PDF defines it (space, tab, line feed,
    form feed, carriage return, NUL) or by a delimiter; a vertical tab is none of these, so a word with one in it,
    such as `q` vertical tab `Q`, is a word readers split differently. pdf.js
    ends a word where the text so far is an operator and the next byte would make none, so `qq` is `q` and `q` to
    it and one unknown word to the others; a number written against letters (`1q`) is split by pdf.js and poppler
    and not by MuPDF;
  - no `)` outside a string (pdf.js stops reading the page there);
  - no comment, string, hex string or word left open at the end of a content stream that is not the
    last (readers that join the streams read on into the next, readers that put an end of line between them do not);
  - each content stream's `/Length` is the length of its data (pdf.js and MuPDF end the data at `endstream`,
    poppler reads the bytes `/Length` gives, and on into what follows).
- **Forms, patterns and glyphs the page can draw are held to the same rules.** Every form XObject, tiling pattern,
  Type 3 glyph procedure (of a font in `/Font` or set by a graphics state's `/Font`) and soft-mask group reachable
  from the page's resources, at any depth, by the ways readers are known to reach it (two more ways that pdf.js has
  are listed under **What is not blocked**), is read on its own
  and must be of the accepted form above, must never restore more graphics states than it has saved (a reader may
  then undo the page's own save, and the stamp's, at the point where it is drawn), and must not leave a text object
  or a marked-content sequence open; it may leave up to 1,024 saved states open. Otherwise the page is `DAMAGED`
  (`'a form, pattern or glyph that readers draw differently'`). Each such stream is read once in the call, however
  many pages reach it. A page that reaches more than 10,000 of them, or resources nested deeper than 32, is refused
  with `LIMIT_EXCEEDED` (`maxReachedStreams`, `maxResourceDepth`; see
  [`StampLimits`](#stamplimits-and-defaultstamplimits)). Annotation appearances are not read: a reader draws each in
  a state of its own after the page. The readers meant here, and the ones real files are checked in, are four: pdf.js,
  poppler, MuPDF, and PDFium as Chromium's built-in viewer uses it. A real file that loses the stamp in one of them,
  or shows it out of place, is treated as a bug of this library: please report it.
- `/Resources` becomes a new dictionary: the resources in force, copied, with the stamp's font added to `/Font` under
  a name the page does not use (`/IvStamp`, or `/IvStamp1`, `/IvStamp2` … when that is taken); for the stamp's own
  colour space (see **Colour** below) it is added to `/ColorSpace` the same way. Resources, or their `/Font`, that
  readers read differently are `DAMAGED`, with the reason `'page resources that readers read differently'`: a stream
  where a dictionary belongs (for example an object whose dictionary is not closed and runs on into the next object,
  which this reading then takes as a stream), or an object whose syntax readers read differently (a key that is not
  a name, a stray byte). Copied as this reading reads them, such resources would show the page as some readers never
  showed it.
- An inherited `/MediaBox`, `/CropBox` or `/Rotate` is written on the page itself.
- A number that the copied values held written as a real is written as a real again, a whole one with `.0`
  (`/F 2.0` in a direct annotation, `/LC 1.0` in a direct graphics state, the high value of an `/Indexed` colour
  space, a box such as `[0 0 595.0 842]`): some readers read a key that wants an integer as absent when its value is
  a real, and writing `2` for `2.0` would change how they show the page. A `/Rotate` written as a real is refused
  (see the errors below).
- A stream listed among a node's `/Kids` (an image, say) is not a page to any reader: it is left as it is, and gets
  no stamp. `open()` counts it as a page, so it is counted in `report.pages`, in `details.page` and against
  `maxPages` all the same.

Nothing else in the file is changed. The update's cross-reference section is of the kind of the file's last one
(table or stream). The new objects take the first numbers above the highest number the file defines that no object
or trailer of the file refers to, so that a reference to an object the file lacks still leads to none, and the numbers stay near the
file's own (some readers ignore object numbers far above a file's length). The trailer's `/Size` does not move them,
as some producers write it far above the objects; a number that has only a cross-reference entry, with no object and
no reference, may be taken, since the update's entry is the later one. The update's `/Size` is the larger of the old
one and one past the last new number. When the numbers left free would lie more than `maxObjects` above that highest
number, or past 8,388,607, the largest object number readers accept, or when the old `/Size` is above 8,388,608, the
stamp is `LIMIT_EXCEEDED` (`maxObjects`).

Which update a file takes:

- **After a sound last cross-reference section, an ordinary update** with `/Prev`: the last `startxref` and every
  `/Prev` lead exactly to sections that are read as they are written (a section they do not lead to, such as that of a version written over, does not count), every in-use entry leads to the header of its
  object under its generation (and every compressed one to its object stream), and the newest trailer names the
  catalog. This holds also when reading the file repaired something else, such as a stream whose `/Length` is not
  the length of its data, an object that cannot be parsed, or bytes between objects: those are left where they are,
  and each reader reads them as it read the original. Four forms some producers write are read alike by every
  reader and count as sound here, and only these: spaces before the end of line of a table's subsection header
  (`0 437 `); the `xref` keyword after white space on its line (`endobj xref`) where `startxref` or `/Prev` leads to
  it; an in-use entry that leads to one end of line (CR, LF or CR LF, nothing more) directly before the header of its
  own object under its generation, the object the file gives for that number; and an in-use entry that leads to no object header, when its object number has no object in the file and
  nothing in the file refers to it (in a file without object streams, whose every reference the reading has read).
- **Every other file is `DAMAGED`**, `'a file that readers repair differently'`: a file without a sound last section
  (no `startxref`, a section cut off or unreadable, a `/Prev` loop, a broken `/Root`, entries that lead elsewhere or
  give their object another generation, and so on). The file is never written again whole.
  Readers repair such a file each in its own way, and no update would show each of them the page as it showed the
  original.

`report.repaired` says whether reading the file needed repair (its last section was sound all the same). In an encrypted file the new strings and streams are encrypted
with the file's own key and method, and the permissions stay as the file states them. The same input and options give
the same bytes with the same version of the library: no date, producer or random identifier is written.

**The font.** The text is drawn with a subset of Inter Regular (SIL Open Font License 1.1, see `NOTICE`) that ships
with the package and covers these code points: U+0020 to U+007E (Basic Latin without the controls), U+00A0 to U+00FF
except U+00AD (Latin-1; a soft hyphen is removed before drawing), U+0100 to U+017F except U+0149 `ŉ` (Latin
Extended-A), U+01C5 to U+01CC (the digraphs Dž to nj), U+1E9E `ẞ`, and `– — ‘ ’ ‚ “ ” „ … €`. That covers German,
English, Turkish and Bosnian, among others; any other character is `MISSING_GLYPH` (or `?`). Each file gets a subset with the glyphs it uses, embedded with a `ToUnicode` map, so the stamp's text can be
selected, searched and extracted. The text is put in NFC first; DŽ (U+01C4) is drawn as D and Ž. No font is ever read
from the file or from the system.

**Placing the text.** The stamp is placed in the visible area of the page (the crop box, clipped to the media box)
and turned so that it reads upright for every `/Rotate`. Sizes and margins are points as the page is shown, also on
a page with a `/UserUnit`.

- **Lines.** The text is broken at spaces into at most 3 lines, each no wider than the page between the side
  margins. The baselines of two lines are exactly 1.2 × the font size apart. Lines grow away from the edge: at the
  bottom the last line's baseline sits on the margin and further lines go up the page; at the top the first line's
  ascent touches the margin and further lines go down. (With a bottom margin smaller than the descent, under about
  1.7 points at 7 points, the baseline sits at the descent instead, so that nothing reaches below the page.) So a stamp of `n` lines at size `s` takes
  `s × (A + D) + 1.2 × s × (n − 1)` points, where `A` and `D` are the font's ascent and descent per point of size
  (A = 0.969, D = 0.241): a two-line stamp at the default 7 points takes 16.87
  points. At the bottom the last line's descent may reach below the margin, but never below the page.
- **Shrinking.** When the text does not fit in 3 lines at `size`, the size is lowered in steps of 0.25 point from
  `size`, and last to 4 points, to the largest size at which the whole text fits broken at spaces. When it does not
  fit even at 4 points, words are broken too at 4 points. If the text then fits, it is drawn whole: a broken word is
  not a cut, and `report.truncated` stays `false`. Only when even that needs more lines than there is room for is the
  text cut, the last line that fits ending with `…`, and `report.truncated` is then `true`. The size used is not
  reported.
- **Small pages.** A page narrower than its two side margins is used to its full width; a page too short for one
  line at 4 points between its top and bottom margins is used to its full height.
- **Colour.** The colour is given as RGB. When the file has a PDF/A output intent (the first entry of
  `/OutputIntents` whose `/S` is `/GTS_PDFA1`, whether or not the file claims PDF/A) whose profile is grey or CMYK
  (`/N` 1 or 4), the stamp is drawn in that space instead, so that a claim stays true: grey as
  `0.299 R + 0.587 G + 0.114 B`, CMYK with `K = 1 − max(R, G, B)`. The default grey is then `0.35` grey or
  `0 0 0 0.65` CMYK. With an RGB profile (`/N` 3), or a profile whose `/N` is missing or another number, the colour
  is `/DeviceRGB`. A file that claims PDF/A but has no PDF/A output intent may use no device colour, so there the
  stamp is drawn in its own colour space, with the values as given: `/ICCBased` with a grey profile when R, G and B are equal,
  as for the default grey, and with an RGB profile otherwise. The same holds on a page whose resources give a default
  colour space (`/DefaultGray`, `/DefaultRGB` or `/DefaultCMYK`) for the device space the stamp would use, so that
  the page's default does not change the stamp's colour; pages without one keep the device colour. Every other file
  gets the colour in `/DeviceRGB`.
- **The own colour space.** The profiles are written by the library itself, not taken from a file: ICC version 2.1
  display profiles standing for sRGB (D50 white, sRGB's curve sampled at 256 points; the RGB one with sRGB's
  primaries), 860 bytes for grey and 976 bytes for RGB. A file gets one of them at most, as one stream that every
  page drawing in it shares, named on each such page in `/ColorSpace` under a name the page does not use.

**What is not blocked, and is reported or documented instead:**

- **Signed files.** The signed revision is not touched, so its signature still covers what it covered. Readers will
  say that the document was changed after signing. `report.signed` says that the file had a signature.
- **Certified files.** A file certified with "no changes allowed" (`/DocMDP` with `/P 1`) is stamped too;
  `report.certifiedNoChanges` says so. Readers may then say that the certification no longer holds.
- **Active content.** Scripts, forms, links and layers are kept as they are. `report.activeContent` lists the kinds
  found, as `inspect` counts them.
- **No background.** The stamp is drawn without a box behind it, over whatever is at that place on the page, and an
  annotation drawn over that place (a form field, for example) can cover it. Where the page's own text lies under the stamp (a page
  number near the edge, for example), a reader that orders the extracted text by position may interleave the two
  or set part of the stamp on another line.
- **Readers that stop early.** The stamp is drawn after the page's own content. A reader that stops reading a page
  at an error in that content (an image it cannot decode, for example) does not reach the stamp on that page, as it
  does not reach the rest of the page's own content.
- **Files that readers show differently, and files built to make them disagree.** Such a file is stamped. The
  readers may then differ from each other as they did before, and in one of them the stamp may be misplaced, cut
  off, drawn more than once or not drawn at all, or the page may take another size. The kinds known today:
  - page content with an operator some readers stop at: an unknown operator (one that every reader reads as one
    word, see **What is written**), an operator with the wrong number of operands. A reader that stops there does
    not reach the stamp, as above. A number written with an exponent and a vertical tab between words are not on
    this list: they are of a form readers read differently, and refused as such (`DAMAGED`);
  - a page tree of an irregular shape: a kid that is not a dictionary, a page written directly in `/Kids`, a
    `/Count` larger than the pages found, a root of the tree typed `/Page`, a node typed neither `/Pages` nor
    `/Page`, a second page written inside `/Kids`;
  - a box that readers take differently: a `/MediaBox` of the wrong form or `null` on the page over a usable one
    above, a `/CropBox` that is `null` on the page over one above, a `/MediaBox` or `/CropBox` without width, numbers
    beyond 32 bits, a `/MediaBox` or `/CropBox` of more than four numbers (MuPDF uses the first four, the others
    take the box as unusable). The stamp is placed by the box this library reads, and a page without a usable media
    box is given 612 by 792 points, so a reader that sized or cropped the page otherwise may show the page at another
    size after stamping, or the stamp outside what it shows of the page;
  - a Type 0 font whose descendant font is a Type 3 font: pdf.js draws its characters with the glyph procedures and
    resources of the Type 0 font, the other readers do not, and the checks above do not read them. A glyph there that
    restores more graphics states than it saves can change the stamp and the rest of the page in pdf.js;
  - resources on a node above the page: pdf.js adds every entry of the `/Resources` of the nodes above the page to
    the page's own, the other readers use only the nearest `/Resources`. A form that only a node further up names,
    and that the page draws, is not checked, and can change the stamp in pdf.js;
  - a `/Resources` of `null` on a node between the page and a node with resources: pdf.js stops at the `null`, the
    other readers look past it. The stamped page has the resources in force written on it, so pdf.js then draws
    what the page names from them, which it did not draw before;
  - page content that restores more graphics states than it saves (a `Q` with no `q` open): pdf.js and poppler
    ignore such a `Q` and go on in the changed state, MuPDF obeys it and goes on in the state the page started
    with. Stamped, the wrapping's extra `q` gives that `Q` a state to restore, so every reader then draws the page
    as MuPDF does;
  - a file that a reader cannot open, or a page it cannot draw: the stamp does not make it readable. A reader that
    could not open the original cannot open the stamped file either, or opens it and still cannot draw the page; a
    reader that drew nothing of a page (its contents rejected as a whole, for example) draws nothing of it after,
    the stamp included, because the stamp is added to the same contents.

  More kinds may be found on files built for the purpose; they are added to this list, not refused. A file as a
  real producer writes it that loses the stamp, or shows it out of place, in pdf.js, poppler, MuPDF or PDFium is a
  defect of this library: please report it.

### The result

`StampResult` is `{ bytes, report }`. `report` (`StampReport`):

| Field | |
| --- | --- |
| `pages` | the pages, as `open()` counts them (`pageCount`): every page carries the stamp; a page object that the page tree reaches through two `/Kids` counts twice and is stamped once, so it shows the stamp once wherever it is shown; a stream listed among `/Kids` is counted too but is not a page and gets no stamp |
| `lines` | the lines of the stamp, 1 to 3 (the most on any page, when pages of different sizes needed different breaks) |
| `truncated` | whether the text was cut with `…` on some page |
| `replaced` | the characters drawn as `?` (with `missingGlyph: 'replace'`), each once, in the order they first appear |
| `repaired` | whether the file needed repair to be read (which update was written depends on what was repaired: see **What is written**) |
| `encrypted` | whether the file is encrypted (it opened without a password) |
| `signed` | whether the file has a signature: `/Perms`, or a signature field with a value reached from `/AcroForm /Fields` through `/Kids` (within `maxDepth`); a signature dictionary outside the field tree is not looked for |
| `certifiedNoChanges` | whether the file is certified with no changes allowed (`/DocMDP`, `/P 1`) |
| `activeContent` | the kinds of [`ActiveKind`](#inspection) the file holds, in the order of that type |
| `pdfaClaim` | whether the file claims PDF/A. The stamp uses an embedded font and no transparency, and draws its colour as **Colour** above says: in the space of a grey or CMYK PDF/A output intent, or its own space where the file has no PDF/A output intent. A PDF/A output intent whose profile `/N` is missing or not 1, 3 or 4 gets `/DeviceRGB` |

### `StampLimits` and `defaultStampLimits`

`options.limits` of `stamp` takes the keys of [`Limits`](#limits-and-defaultlimits) (with `maxPages` 10 000 by default
instead of 2 000), `maxAddedBytes`, `maxReachedStreams` and `maxResourceDepth`:

| Limit | Default | What it bounds |
| --- | --- | --- |
| `maxAddedBytes` | 5 000 000 | The output is at most the input's length plus 1,024 bytes per page object stamped (a page object reached twice counts once) plus `maxAddedBytes`. Beyond that: `LIMIT_EXCEEDED` with `limit: 'maxAddedBytes'`, as soon as the writing passes it. |
| `maxReachedStreams` | 10 000 | The distinct content streams (form XObjects, tiling patterns, Type 3 glyph procedures, soft-mask groups) one page may reach through its resources, at any depth; each is read to check it (see **What is written**). A stream shared by many pages counts on each page that reaches it, but is read once in the call. Beyond that: `LIMIT_EXCEEDED` with `limit: 'maxReachedStreams'`. |
| `maxResourceDepth` | 32 | The levels of resources nested inside a page's own (a form's resources inside the page's are at level 1, a form inside that form's at level 2, and so on). Beyond that: `LIMIT_EXCEEDED` with `limit: 'maxResourceDepth'`. |

`defaultStampLimits` is a frozen object with the defaults of both. The work runs in short steps, as for the other
calls, and `timeoutMs` and `signal` bound the whole call. `timeoutMs` is 10,000 ms by default, as for `open`, also
for a file of up to 10,000 pages: give a larger `timeoutMs` for files that large.

### ASCII85 data

Where the library decodes a stream written with `/ASCII85Decode` (a page's content for `stamp`, and the other
streams it reads), it accepts this form. Any other form is refused: `stamp` gives `DAMAGED` with `details.reason`
`'ASCII85 data'`, and `readMetadata` gives `xmp` `null` for an XMP stream it cannot decode:

- the characters `!` to `u`, in groups of five that each give four bytes; `z` at the start of a group stands for four
  zero bytes;
- white space is skipped anywhere: space, tab, carriage return and line feed, and also NUL, form feed and vertical
  tab (which some readers do not skip; this is how the library reads today and is not promised for ever);
- the data ends at the first `~` (with or without `>` after it; whatever follows is not read) or at its end;
- a last group of 2, 3 or 4 characters gives 1, 2 or 3 bytes;
- a group whose value is above 2^32 − 1 (for example `uuuuu`) is not refused: this is how the library reads today
  and is not promised for ever;
- anything else is refused: a last group of one character (readers read it differently: most drop it, one writes a
  byte for it), a `z` inside a group, and any other character.

Some forms accepted here are ones a reader warns about, such as `~` without `>` or data with no `~>` at all.

### Errors of `stamp`

Those of `open` (`NOT_PDF`, `DAMAGED`, `ENCRYPTED`, `UNSUPPORTED_SECURITY`, `LIMIT_EXCEEDED`, `TIMEOUT`, `ABORTED`,
`INVALID_ARGUMENT`), and:

- `MISSING_GLYPH` with `details.codePoint`, for a character without a glyph when `missingGlyph` is `'refuse'`;
- `DAMAGED`, beyond the reasons of reading the file that `open` gives, with `details.reason` from this closed list:
  - **The page tree:**
    - `'the page tree is missing'` (as for `open`) and `'a page tree without pages'`: there is nothing to stamp;
    - `'a page that is neither an object nor in the /Kids of one'`: a page written directly in the `/Kids` of a node
      that is itself not an object, or one that cannot be found in its parent's `/Kids`;
    - the six reasons of a page tree that readers read differently, below, each with `details.page`.
  - **The catalog:** `'the catalog is not an indirect object'`, for a catalog written directly in the trailer (the
    update must write the catalog's object number).
  - **Writing:**
    - `'page contents that cannot be ended'`, `'page contents that leave more graphics states unbalanced than
      can be wrapped'` and `'page contents that readers read differently'`, for a page the wrapping cannot hold (see
      **What is written**);
    - `'page contents with an inline image'`, with `details.page`, for a page whose own content streams hold an
      inline image (`BI`); one inside an annotation appearance is stamped (see **What is written**);
    - `'a form, pattern or glyph that readers draw differently'`, with `details.page`, for a page that reaches,
      through its resources, a form, tiling pattern, Type 3 glyph or soft-mask group not of the accepted form, that
      restores more graphics states than it saves, or that leaves a text object or marked content open (see **What
      is written**);
    - `'page resources that readers read differently'`, for a page whose resources or `/Font` would be copied as
      only this reading reads them (see **What is written**);
    - `'a file that readers repair differently'`, for a file that cannot take an ordinary update (see **What is
      written**);
    - `'a number that cannot be written'`, `'a stream inside another object'` and `'a word that is not a value'`,
      for a value copied into the update (a page's keys and resources) that cannot be written as PDF.

  These reasons are a closed list of fixed strings: a caller may compare `details.reason` with them for equality, and
  changing one of them is a breaking change.
- `DAMAGED` for a page tree that readers read differently, where no one new version of the page would be right for
  all of them. `details.page` is the page at fault, counted from 1 as `open()` counts the pages (for the first
  reason, the second place the page object is reached), and `details.reason` is one of this closed list:
  - `'a page reached through two paths that give it different inherited attributes'`: one page object listed in
    the `/Kids` of two nodes whose inherited `/MediaBox`, `/CropBox`, `/Rotate` or `/Resources` differ. With the
    same inherited values along both paths, the page is stamped (and counts twice in `report.pages`).
  - `'a page whose /Parent leads to other inherited attributes than the nodes that list it'`: following the
    `/Parent` links up from the page finds a `/MediaBox`, `/CropBox`, `/Rotate` or `/Resources` that differs from
    the one inherited through the nodes whose `/Kids` reach the page (a `/Parent` that names another node, one
    written as a dictionary, a root of the tree with a `/Parent`). Readers that inherit through `/Parent` and
    readers that inherit through `/Kids` show such a page differently. A key found along one path and absent along
    the other counts as a different value: a page without `/Parent`, or whose `/Parent` leads to none of the values
    the listing nodes give, is refused when they give one. A `/Parent` that is not the listing node but leads to the
    same values, a key absent along both paths counting as the same, is not refused. A `/Parent` chain longer than
    255 links is not followed further and the page is refused, when one of the four keys is not found within those
    255 links: it is the length that refuses, not a difference, so equal values further up are refused too.
  - `'a page whose /Resources is not a dictionary while a node above it has one'`: `/Resources` null, a number or
    another value that is not a dictionary on the page, with a dictionary on a node above. Some readers take the
    node's resources and some take none.
  - `'a page that readers read differently'`: the page object, or a node above it that is an object of its own (for a
    page written directly in `/Kids`, the node holding it), is of syntax readers read differently (a key that is not
    a name, a stray byte), or sits in an object stream of such syntax. Written again as this reading reads it, the
    page would show as some readers never showed it (MuPDF, for example, drops the whole dictionary). The same
    reason is given for a page whose `/Contents`, or an entry of its `/Contents` array, is a reference to an object
    the file does not define, a reference to `null`, or another value that is not a stream: readers differ on whether
    they draw such a page (poppler draws none of it once a stream is added beside the entry).
  - `'a page with a /CropBox but no usable /MediaBox'`: no `/MediaBox` of four numbers with an area on the page or
    above it, and a usable `/CropBox` in force. Some readers draw such a page at the crop box and some at the default
    612 by 792 points, and the default box written on the new version would bring in a crop box the others ignored.
    Without a usable `/CropBox` the page is stamped at the default size.
  - `'a page or page tree node without the /Type its place in the tree requires'`: a page listed in `/Kids` whose
    `/Type` is not `/Page`, or a node between the root and a page whose `/Type` is not `/Pages` (a missing `/Type`
    counts). Readers that go by `/Type` take such an entry for something else or skip it, so the pages they show
    differ. The root of the page tree is not looked at.
  - `'a page whose /Rotate is not an integer multiple of 90'`: the `/Rotate` in force (the page's own key, or else
    the nearest node's above it) is not an integer written in digits that is a multiple of 90 within the signed
    32-bit range (-2147483648 to 2147483647), directly or as an object of its own that holds only that integer:
    `90.0`, `45`, `/R90`, `2147483700` are refused, and so are `null` and a reference to nothing, since a `/Rotate`
    key that is present must say a rotation. Readers turn such a page each in its own way (poppler reads `90.0` as
    no rotation where pdf.js and MuPDF turn the page; a value that is not a multiple of 90 is taken as 0 or rounded),
    and the stamp, placed for one rotation, would land on another side of the page for some of them. A page with
    no `/Rotate` key on it or on any node above it has no rotation, and a usable `/Rotate` on the page is in force
    whatever a node above it holds. A number with an exponent or too long to
    read alike is refused as syntax readers read differently (`'a page that readers read differently'`).
- `LIMIT_EXCEEDED` with `details.limit` `'maxAddedBytes'`, `'maxReachedStreams'` or `'maxResourceDepth'`;
- `LIMIT_EXCEEDED` with `details.limit` `'maxObjectValues'` for a page whose merged resources would pass
  `maxObjectValues`: the new version of a page holds its resources and `/Font` copied into one object, so resources
  spread over several objects, each within the limit, can pass it together. The stamp refuses such a page rather
  than write an object that `open` would refuse to read under the same limits.

## `imageToPdf(bytes, options?): Promise<Uint8Array>`

Lays a JPEG or PNG image on one page and returns the PDF file.

```ts
import { imageToPdf, stamp } from '@inkvero/pdf-tools';

const pdf = await imageToPdf(photo); // A4 portrait, 36-point margins
const { bytes } = await stamp(pdf, { text: 'Received 2026-12-22', missingGlyph: 'replace' });
```

- `bytes`: a `Uint8Array` (a `Buffer` is one) holding the image. It is copied first.
- `options` (`ImageToPdfOptions`, optional, a plain object; an unknown key is `INVALID_ARGUMENT`):
  - `page?: 'A4' | [number, number]`: `'A4'` (595.28 by 841.89 points, portrait; the default), or width and height
    in points, each 72 to 14 400.
  - `margin?: number`: points left free at each edge of the page, 0 to 144; default 36. Twice the margin must be less
    than the page's width and its height; otherwise `INVALID_ARGUMENT` with `details.path` `'options.margin'` (for
    example a page of 72 by 72 points with the default margin).
  - `limits?: Partial<ImageLimits>`, `signal?: AbortSignal`, `timeoutMs?: number`: see
    [`ImageLimits`](#imagelimits-and-defaultimagelimits).

**Layout.** The image is shown upright, as its EXIF orientation (1 to 8) says, at one point per pixel. When it is
larger than the room inside the margins it is scaled down to fit, keeping its proportions; it is never scaled up. It
is centred across the page, and its top edge is `margin` points below the top of the page.

**The file.** `%PDF-1.7`, one page, the image as an XObject, a classic cross-reference table, no metadata, no date and
no identifier: the same input and options give the same bytes with the same version of the library and of Node (an
image that is decoded and written again is compressed with Node's `zlib`, whose output can differ between versions).

**Accepted images.** The form is fixed; everything else is `IMAGE_INVALID`:

- **JPEG**: baseline or progressive Huffman coding, 8 bits, 1, 3 or 4 components, one frame. Its markers are
  checked and its coded data scanned to the end, then it is stored as it is (`/DCTDecode`), without being decoded, up
  to its first end-of-image marker: anything after it (a second image of a multi-picture file, say) is left out.
  An Adobe marker's colour transform and the inverted CMYK of Adobe files are honoured. The EXIF orientation is
  read from the first image's tags only; a missing or unreadable EXIF block means orientation 1.
- **PNG**: every colour type and bit depth PNG defines, interlaced or not, with a palette, a colour key (`tRNS`) or an
  alpha channel. Every chunk's checksum is checked, an unknown critical chunk is refused, other ancillary chunks are
  skipped, and anything after `IEND` is ignored. A grey, RGB or palette image without transparency and not
  interlaced is stored with its data as it is (Flate with the PNG predictors), after the data was inflated once and
  checked; a colour key becomes a `/Mask`. An image with alpha, a palette with `tRNS`, or an interlaced image is
  decoded and written again with Flate, the alpha as a soft mask. The orientation is read from an `eXIf` chunk. An
  animated PNG is drawn as its default image. Colour chunks (`gAMA`, `cHRM`, `iCCP`, `sRGB`) and `pHYs` are skipped
  with the other ancillary chunks: the samples are drawn as device grey or RGB, so an image that relies on its gamma or
  its ICC profile can look different from how an image viewer shows it.

### `ImageLimits` and `defaultImageLimits`

| Limit | Default | What it bounds |
| --- | --- | --- |
| `maxBytes` | 50 000 000 | the input's length, checked before anything is read |
| `maxPixels` | 100 000 000 | width × height |
| `maxWidth` | 20 000 | width in pixels |
| `maxHeight` | 20 000 | height in pixels |
| `maxDecodedBytes` | 400 000 000 | the bytes a PNG's data decodes to (its filtered rows, all passes of an interlaced image), checked before any of it is decoded; inflating stops as soon as it runs past |
| `timeoutMs` | 30 000 | time for the whole call, in milliseconds |

The sizes are checked as soon as the image's header is read. Past a limit: `LIMIT_EXCEEDED` with `details.limit`
naming it. `defaultImageLimits` is a frozen object with these values.

### Errors of `imageToPdf`

`IMAGE_INVALID` with `details.reason`:

| `reason` | |
| --- | --- |
| `format` | neither a JPEG nor a PNG |
| `jpeg-markers` | the JPEG's structure is broken, or it has a second frame header, or a frame header after a scan |
| `jpeg-kind` | a JPEG outside the accepted kinds (extended sequential, arithmetic coding, 12 bits, lossless, hierarchical, 2 components) |
| `png-chunks` | the PNG's chunks are broken or out of order, or one is unknown and critical |
| `png-crc` | a chunk's checksum is wrong |
| `png-kind` | a colour type and bit depth PNG does not define, or an unknown method |
| `png-data` | the image data does not decode to the rows the header announces |

and `LIMIT_EXCEEDED`, `TIMEOUT`, `ABORTED` and `INVALID_ARGUMENT` as for the other calls.

## `PdfDoc`

| Member | |
| --- | --- |
| `pageCount: number` | the number of pages |
| `inspect(): Inspection` | a fresh copy of the inspection |
| `readMetadata(): Metadata` | the metadata text, in new objects at every call (the result, `info` and `eInvoice`), so a caller may change them freely; the strings themselves, which cannot be changed, are shared rather than copied |
| `readEmbeddedFiles(): EmbeddedFiles` | a fresh copy of the description of the embedded files |

The methods do no further parsing; everything was read by `open`. So `open` decodes every embedded file and
checks the XML ones even when `readEmbeddedFiles()` is never called: on a file with large XML attachments that is
most of the time it takes (see [Measured worst cases](../SECURITY.md#measured-worst-cases)).

## `Inspection`

| Field | Type | |
| --- | --- | --- |
| `version` | `string` | the header's version (`'1.7'`), or the catalog's `/Version` when that is later |
| `pages` | `number` | pages, counted in the page tree (not taken from `/Count`) |
| `pageSizes` | `PageSize[]` | for each page: `w` and `h` of the media box in points (before rotation), `rotate` 0, 90, 180 or 270; inherited values are applied, a missing media box is US Letter |
| `encrypted` | `null \| { revision, userPassword }` | the security handler revision (2 to 6), and whether a password is needed to open the file. It reports the reading the library used: when a later trailer drops `/Encrypt`, the file is still read, and reported, as encrypted, and marked `structure.repaired` |
| `pdfa` | `null \| { part, conformance }` | the PDF/A part (1 to 4) and conformance (`'A'`, `'B'`, `'U'`, `'F'`, `'E'` or `null`) the XMP metadata declares, read from the structure of the packet (see [The PDF/A claim](#the-pdfa-claim)); not validated |
| `structure` | see below | how the file is put together |
| `metadata` | `{ infoFields, customInfoFields, xmp }` | the standard Info entries present (`InfoField[]`), how many other entries the Info dictionary has, and whether there is an XMP metadata stream |
| `active` | `ActiveCounts` | active content, counted by kind (see the README) |

`structure`:

| Field | |
| --- | --- |
| `revisions` | the original file plus each incremental update (a linearised file's first-page section is not a revision) |
| `xrefStreams` | the file has cross-reference streams |
| `objectStreams` | the file has object streams |
| `linearized` | the first object is a linearisation dictionary |
| `shadowedObjects` | object definitions that a later definition of the same object replaces |
| `hiddenObjects` | object definitions found only by scanning for object headers or at a cross-reference offset, not in the sequence of objects: for example an object inside another object's stream data |
| `repaired` | something had to be tolerated to read the file: a wrong `startxref` or shifted offsets, cross-reference entries that lead to nothing or to another object, an object that cannot be parsed (kept as undecodable; among them an object holding a name written in more than 4,096 bytes after its `/` (counted as written, before `#xx` escapes are decoded) or a number written in more than 4,096 bytes (the whole token: signs, digits and point); such a token is read without its decoded value, and the object also counts in `active.unresolved`. A number then has the value NaN and is never part of a reference; a name keeps its first 4,097 bytes as written, `#xx` not decoded, and is never a dictionary key. What can be read of such an object is still read, as of any object that cannot be parsed, so where a result gives a name as text (`readEmbeddedFiles().files[].mediaType` and `.relationship`, a `readMetadata().info` field) such a name can appear as those 4,097 bytes, in a file whose report is not `complete`. In a trailer dictionary such a token does not mark the file `repaired`, as a keyword over 128 bytes there does not; it does make `readEmbeddedFiles().complete` `false`), junk between objects, a stream whose `/Length` is wrong, an object without `endobj`, a cross-reference chain that loops or is missing, a missing catalog reference, a compressed-object entry whose object stream the cross-reference chain does not give as a stream in use holding that object (for example an object stream that an incremental update redefines or frees: the object is still read from the earlier object stream, so nothing the file holds is left out of the counts), trailers that disagree on `/Encrypt`, or on the file identifier of an encrypted file (each trailer key is taken from the newest trailer that has it, so the file is read as the trailers together give it; see `encrypted`). Every trailer dictionary read counts, also bytes inside a stream that read as one (the keyword `trailer` and a dictionary with `/Encrypt` in the data of a stream stored without a filter), so a file can be marked for that alone. An `/Encrypt` given by reference is compared by the reference; one written directly is compared by value, up to 256 values nested 8 deep with 4,096 bytes of strings as written, and the first `/ID` string up to 4,096 bytes as written. A value beyond these limits is not compared: it marks the file, also a file with a single trailer. `readEmbeddedFiles().complete` is therefore `false` for such a file, as for any file that needed repair |
| `truncated` | the file does not end where a PDF ends: `%%EOF`, then only white space (`0x00`, `0x09`, `0x0A`, `0x0C`, `0x0D`, `0x20`), within its last 1,024 bytes. The file was likely cut off, for example by a broken upload or download, and can be asked for again. A hint, not a proof (see below). Only the last 1,024 bytes are read for it; nothing is read, refused or repaired differently because of it |

`truncated` is a hint, not a proof. It looks only at how the file ends, and has three known limits:

- bytes after `%%EOF` (padding, a second header, an error page from a broken download) make it `true` for a whole file;
- a file cut right after an earlier revision's `%%EOF` gives `false`: it reads as the whole older file;
- `%%EOF` and the white space after it must fit in the last 1,024 bytes, so more white space than that (over 1,019
  bytes) at the end gives `true`.

A file refused as `DAMAGED` by `open` or `inspect` for which this rule gives `true` has `details.truncated: true`
(see [`PdfToolsError`](#pdftoolserror)).

`ActiveCounts` has one number for each `ActiveKind`: `javascript`, `launch`, `uri`, `uriOther`, `submitForm`,
`importData`, `embeddedFile`, `xfa`, `richMedia`, `openAction`, `additionalActions`, `goToRemote`, `goToEmbedded`,
`media`, `threeD`, `unresolved` (a reference in an action position that could not be followed; treat it as active).
The README lists what each counts and which action types are active.

### Link addresses

`uri` counts every URI action (`/S /URI`), as it always has: an ordinary web link counts there as much as any other.
`uriOther` counts the URI actions among them whose address is not an ordinary web or mail link, so a caller can
accept ordinary links and refuse the rest. An address is ordinary only when all of these hold; any other address
counts under `uriOther`:

1. The action's `/URI` is a string (literal or hex), written in the action or reached through one reference. A
   value of any other type (a name, a number, an array, null), a missing `/URI`, a reference to an object defined
   nowhere, a reference to a reference, and a reference to an object one of whose definitions is not such a string
   or cannot be read are not ordinary. A string is read as the file gives it, decrypted in an encrypted file. When
   the action has more than one `/URI` entry, every one must be ordinary.
2. Its bytes begin with `http://`, `https://` or `mailto:`, in any ASCII case and with nothing before them.
3. Every byte is from 0x21 to 0x7E: no space, tab, line end or other control character (browsers strip them inside a
   scheme), no DEL, and no byte above 0x7E (so text in UTF-16 is never ordinary).
4. It is at most 2,048 bytes long. A string written in more than 8,320 bytes in the file is not read and not
   ordinary: written in its usual form, an address of 2,048 bytes needs at most four bytes for each of its bytes
   (`\ddd`), and 32 more when it is encrypted.

An address without a scheme (one a reader would resolve against the catalog's `/URI /Base`) is not ordinary. Like
every other count, an action counts when any definition of the objects on the way makes it so. Nothing about the
target is judged: an ordinary address may still lead anywhere on the web, or open a mail with a prepared body.

A URI action that runs when the document opens (`/OpenAction`, or in the `/Next` chain of one) also counts under
`openAction`, and one that runs on an event (an entry of an `/AA` dictionary) also counts under
`additionalActions`, besides `uri` and, when its address is not ordinary, `uriOther`. A link annotation's action
(`/A`) counts under `uri` (and `uriOther`) only.

The inspection never holds text from the file.

### The PDF/A claim

`pdfa` is read from the XMP packet as an RDF reading gives it, by the same reading as the e-invoice declaration (see
[`EInvoiceClaim`](#einvoiceclaim)); `merge()` reads the PDF/UA claim it names in `report.inputs[i].claims` the same
way. **A claim is read only from packets of the usual XMP form; any other packet gives `null`.** The usual form is
the one XMP writers produce, and inside it the claim is the one a full RDF/XML reading of the packet gives. A packet
is of the usual form when all of these hold:

1. **Well-formed XML.** The packet is well-formed by the check of embedded XML files (which reads no DTD; see
   `XmlCheck`), in UTF-8 (a byte order mark allowed) or, for the PDF/A and PDF/UA claims, in UTF-16 after a byte
   order mark (`FE FF` or `FF FE`; its XML declaration may then name UTF-16). Outside the root there are only
   comments, processing instructions and white space.
2. **The root.** The root is `x:xmpmeta` or `x:xapmeta` (namespace `adobe:ns:meta/`, attributes only namespace
   bindings and attributes in that namespace), holding 1 to 8 `rdf:RDF` elements side by side with only white space,
   comments and processing instructions between them; or the root is one `rdf:RDF`. The statements of all of them
   are read together.
3. **`rdf:RDF`** has no attribute but namespace bindings, and holds only top-level `rdf:Description` elements and
   white space. No comment, processing instruction or CDATA section stands anywhere inside an `rdf:RDF`.
4. **A top-level `rdf:Description`** has `rdf:about` empty or an absolute address. Besides it, it has only namespace
   bindings, `xml:lang`, and property attributes: qualified, not in the RDF namespace, and with no prefix beginning
   with `xml` in any case. It holds property elements. There is no `xml:base`, `rdf:ID` or `rdf:nodeID` anywhere.
5. **A property element** is qualified and not in the RDF namespace (except `rdf:li` in a container and `rdf:value`
   in a struct). Its attributes are namespace bindings, `xml:lang`, and one of `rdf:parseType="Resource"` or
   `rdf:resource`, and it is one of:
   - a plain value: text only, or empty;
   - an address: `rdf:resource` and no content at all, not even white space;
   - a struct: `rdf:parseType="Resource"` holding property elements, or one `rdf:Description` child (attributes as
     in rule 4; with `rdf:about` empty or an absolute address, or without it);
   - an array: one `rdf:Bag`, `rdf:Seq` or `rdf:Alt` child with namespace bindings only, holding only `rdf:li`
     property elements, each of which may hold one `rdf:Description` as a struct does;
   - an empty element with property attributes and nothing else: no attribute in the RDF namespace, no content at
     all, not even white space, the attributes as in rule 4.

   At most 32 property levels.
6. **Where a claim stands.** `part` and `conformance` (for PDF/UA: `part`) are read only in the identification
   namespace (`http://www.aiim.org/pdfa/ns/id/`; PDF/UA: `http://www.aiim.org/pdfua/ns/id/`), by the binding in
   scope, as an attribute of a top-level `rdf:Description` or as its child element with a plain value. A property of
   that namespace anywhere else (in a nested description, a struct, an array, among the attributes of a property
   element, as an address or a struct itself) gives no claim. Each of the three readings (PDF/A, PDF/UA, e-invoice)
   applies this rule to its own namespaces.
7. **The values.** Each property has one value in the whole packet: two different values, in one `rdf:RDF` or in
   two, or one value in two languages, give no claim. A value written as an empty element tag (`<pdfaid:part/>`),
   with a raw tab or end of line in an attribute, or with a raw carriage return in an element gives no claim (a
   character reference is read). The part is one digit from 1 to 4 (PDF/UA: 1 to 9), the conformance empty or one of
   A, B, U, F, E in either case, white space around a value dropped. The subject is any `rdf:about`.

Limits, also part of the form: at most 8 `rdf:RDF` elements; at most 32 property levels; every value at most 4 096
characters as written (a value: a property value in the namespaces read on a top-level `rdf:Description`, whether or
not it is read for the claim, or the value of `rdf:about` or `rdf:resource`, counted as written; namespace names
too);
`rdf:about` and `rdf:resource` in printable ASCII without a space or any of `<` `>` `"` `{` `}` `|` `\` `^` and a
backquote; language tags of at most 64 characters as written, a first subtag of 1 to 8 letters and further subtags
of 1 to 8 letters or digits; and the reading's work budget. A packet in which none of the namespaces read is written
out (one written only with character references) is not parsed and gives no claim. The reading checks the time limit and the abort as it goes.

So a declaration inside a comment, a processing instruction, a CDATA section or text, under a prefix bound to
another namespace or one beginning with `xml`, in a packet with a comment inside `rdf:RDF`, or in any form outside
the usual one, is no claim, and a packet that is not well-formed gives none. Values are the text as an XML parser
reports it: the five predefined entities and character references decoded.

## `Metadata`

Text from the file; treat it as untrusted input.

| Field | |
| --- | --- |
| `info` | `Partial<Record<InfoField, string>>`: the standard Info entries (`Title`, `Author`, `Subject`, `Keywords`, `Creator`, `Producer`, `CreationDate`, `ModDate`, `Trapped`), decrypted and decoded (UTF-16BE, UTF-8 or PDFDocEncoding) |
| `xmp` | `string \| null`: the XMP packet |
| `eInvoice` | `EInvoiceClaim \| null`: the e-invoice the XMP packet declares (see below) |

### `EInvoiceClaim`

The properties of an invoice extension schema in the XMP packet. Declared, not validated.

| Field | |
| --- | --- |
| `schema` | the namespace the properties are in: `'factur-x'` (`urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#`: Factur-X 1.0, ZUGFeRD 2.1 and later, XRechnung in either), `'zugferd-2.0'` (`urn:zugferd:pdfa:CrossIndustryDocument:invoice:2p0#`) or `'zugferd-1.0'` (`urn:ferd:pdfa:CrossIndustryDocument:invoice:1p0#`) |
| `documentType` | `string \| null`: `DocumentType`, for example `'INVOICE'` |
| `documentFileName` | `string \| null`: `DocumentFileName`, the name of the embedded invoice XML, for example `'factur-x.xml'` |
| `version` | `string \| null`: `Version` |
| `conformanceLevel` | `string \| null`: `ConformanceLevel`, the profile, for example `'EN 16931'`, `'BASIC'` or `'XRECHNUNG'` |

The properties are read by the reading of [the PDF/A claim](#the-pdfa-claim): **a claim is read only from packets
of the usual XMP form; any other packet gives `null`.** The packet must be UTF-8 (a byte order mark allowed). The
properties count only as attributes of a top-level `rdf:Description` with `rdf:about=""`, or as its child elements
with a plain text value, in any of the packet's `rdf:RDF` elements; a property of the three namespaces anywhere else
gives `null`, and a description about another resource does not count. Prefixes are resolved in scope: a binding
on the element or one of its ancestors. The namespaces are compared exactly (a namespace in another case is another
namespace). Values are the text as an XML parser reports it: the five predefined entities and character references
decoded, white space kept (not trimmed); a value written as an empty element tag, with a raw tab or end of line in an
attribute or a raw carriage return in an element gives `null`. Order-X (`urn:factur-x:pdfa:CrossIndustryDocument:1p0#`) declares an
order, not an invoice, and is not read.

`eInvoice` is `null` when the packet declares no invoice, when it is not of the usual form, and when it does not say
one thing for sure: properties in more than one of the namespaces, or a property with two different values or one
value in two languages.

Some generators write the invoice declaration in a second `rdf:RDF` beside a first one that holds other metadata.
Every `rdf:RDF` of the root is read, so such a packet gives its declaration. (Earlier versions gave `null` for such a
packet; readers that take only the first `rdf:RDF` of a packet, as pdf.js, pypdf and pikepdf do, see no declaration
there.)

## `EmbeddedFiles`

Text from the file; treat it as untrusted input.

| Field | |
| --- | --- |
| `files` | `EmbeddedFile[]`: each embedded file stream that a file specification's `/EF` gives in the document in force, ordered by the object number of the stream. File specifications are found everywhere: in the `/EmbeddedFiles` name tree, in `/AF` arrays, on file attachment annotations, and in any other dictionary with an `/EF` entry. A file specification whose `/EF` gives one stream as `/F` and `/UF` is one file; if they lead to different streams, each is an entry |
| `complete` | `boolean`: whether `files` is the whole story (see below) |

`EmbeddedFile`:

| Field | |
| --- | --- |
| `name` | `string \| null`: the file specification's `/UF`, else `/F`, decrypted and decoded (UTF-16BE, UTF-8 or PDFDocEncoding) |
| `mediaType` | `string \| null`: the stream's `/Subtype`, for example `'text/xml'` |
| `relationship` | `string \| null`: the file specification's `/AFRelationship`, for example `'Data'`, `'Source'`, `'Alternative'`, `'Supplement'` |
| `size` | `number \| null`: bytes after decoding; `null` when the data cannot be decoded within `maxStreamBytes` and `maxInflateBytes`, is damaged or uses a filter this library does not decode |
| `inNameTree` | `boolean`: the `/EmbeddedFiles` name tree (the document's list of attachments) lists the file specification |
| `inAssociatedFiles` | `boolean`: the catalog's `/AF` array lists the file specification (a file associated with the whole document) |
| `xml` | `XmlCheck \| null`: for a file whose declared media type is XML (`text/xml`, `application/xml` or one ending in `+xml`, in any case) and whose data was decoded, the result of a strict check (see below); `null` otherwise |

`XmlCheck`:

| Field | |
| --- | --- |
| `wellFormed` | `boolean`: the data is a well-formed XML 1.0 document with no DOCTYPE |
| `doctype` | `boolean`: the data has a DOCTYPE declaration; a document with one is never reported as well-formed (its internal subset is not read: no entity is expanded, no external subset fetched) |
| `root` | `null \| { name, namespace }`: when the document is well-formed, the root element's local name and namespace URI (`null` for none), the namespace as a conforming parser reports it: references decoded, white space normalised (XML 1.0, 3.3.3). Text from the file |

The check is this library's own reading of a stated subset of XML 1.0: UTF-8 only (one byte order mark at most; an XML declaration, if any, naming UTF-8), names in ASCII (letters, digits, `_`, `.` and `-`, starting with a letter or `_`; at most one colon, between two non-empty parts), namespaces checked on every element (every prefix bound, the `xml` and `xmlns` prefixes and namespaces kept to their own, no prefix bound to an empty name, no two attributes with one expanded name), namespace names of at most 2 048 bytes as written, with no reference, in printable ASCII, without a space or any of `<` `>` `"` `{` `}` `|` `\` `^` a backquote `[` `]`, without a `%` that is not followed by two hex digits, and not starting with a colon; names and processing-instruction targets of at most 1 024 bytes, at most 200 levels of nesting and 1 024 attributes on an element; an `xml:id` that is a name without a colon, of at most 1 024 bytes; an XML declaration of at most 256 characters; a character or entity reference of at most 64 characters as written between `&` and `;` (leading zeros count); and a check that stays within 32 units of work per character (plus a fixed base): a document whose check would need more is reported as not well-formed. A document outside
the subset (UTF-16, a name with a character outside ASCII, a namespace error on any element, a document past a
limit) is reported as not well-formed, though parsers may read it. A parser with limits of its own or a stricter
grammar (size limits, address or language-tag grammars) may refuse a document the check accepts. It
requires: an XML declaration, if any, at the very start, with version `1.0` (XML 1.1 is not accepted), then
optionally `encoding` and `standalone`; legal characters (the Char production) in text and attribute values;
exactly one root element, with only comments, processing instructions and whitespace around it; matching start and
end tags; attributes quoted, unique in their element, without `<`; only the five predefined entities and character
references to legal characters; no `]]>` in character data; comments without `--` inside; no processing instruction
named `xml` in any case; CDATA sections only inside the root element. The root's name and namespace are those its
own `xmlns` and `xmlns:prefix` attributes give (`xml` is predefined). No schema is applied. The work is linear in the size of the data (no recursion:
100 000 levels of nesting are read like any other document) and checks the time limit as it goes; a malformed
document is `wellFormed: false`, never an error. `complete` does not depend on `xml`.

Each file is decoded only to measure it (and to check it, for XML), and its data is not kept. Decoding counts against `maxStreamBytes` and
`maxInflateBytes`; a file over them, or damaged, has `size: null` and never makes `open` fail. After one file that
cannot be decoded, no further file is decoded (their sizes are `null` too), so that many of them cannot add up.

`complete` is `true` only for a plain file written in one form. Its promise is one-directional: no reader shows an
embedded file, a file name or file bytes that the report lacks or reports differently. It is conservative: a file
it cannot vouch for is not complete. It was compared with pdf.js, qpdf, MuPDF and pypdf on
generated, mutated and published files (see the end of this section); it is not a proof about every reader.

**What it covers, and what it does not.** `complete: true` says two things, and nothing else:

1. the file's container is written in one form: its header, cross-reference tables and streams, trailers, and the
   syntax of its objects and object streams; and
2. no reader shows an embedded file the report lacks, or a file under another name-tree key, another name or
   other bytes than `files` gives.

It does not promise:

- that every reader lists every file, or opens the file at all: a reader may show fewer files or none, or fail;
- that a reader opens the file or lists its files without a warning;
- known cases of both: pdf.js on a cross-reference subsection that starts with a free entry other than object 0;
  readers that do not read an object stream given a generation other than 0; pypdf on name keys that Python's GBK
  and the browsers' GBK decode differently.

It does not say that the pages, the page tree, the outline, forms, page labels, destinations or name trees other
than `/EmbeddedFiles`, annotations other than file attachments, actions, fonts, page content, the data of other
streams or the linearization data are valid, or that any reader loads them without a warning. A complete file may
have a broken page or a broken form; a reader may warn about it when it shows the page.

Two things about pages are checked all the same, because they reach the list of files. pdf.js reads the page tree
when it opens a file, so its top node and count must be as it expects (see below). And readers show the file of a
file attachment annotation on the pages they load, so every such annotation, wherever it is in the file, must give
a file specification the name tree lists: whatever pages a reader manages to load, it shows no file that the list
lacks.

**The profile.** First, the file must be:

- not encrypted: no trailer has an `/Encrypt` entry, of any value (also null, or a reference that leads nowhere).
  An encrypted file still lists its files, decrypted, but is never complete: readers differ in how they decrypt
  partial cipher blocks and many other details;
- written with `%PDF-` at byte 0 (offsets counted from there), on a first line of `%PDF-`, a version every reader
  knows (1.0 to 1.7, or 2.0), and an end of line;
- ended exactly: `startxref` at the start of a line, an end of line, the offset the file is read from in digits, an
  end of line, `%%EOF`, then at most one end of line (LF, CR LF or CR) and nothing else. Readers look for the last `startxref` from the end, each
  over its own distance and skipping other bytes differently: a comment after `%%EOF` (even one that holds another
  `startxref`), a second `%%EOF`, a missing `%%EOF`, or any other trailing byte is not complete;
- and store each embedded file without a filter, or as one `/FlateDecode` stream: `/Filter` absent, the name
  `/FlateDecode` or a one-element array of it, written directly (not `/Fl`, which is meant for inline images; not
  `/Filter null`, which pypdf does not take as no filter), no decode parameters (`/DecodeParms` and `/DP` absent,
  null or an array of nulls), and data that is one whole zlib stream (header, final block and Adler-32 checksum;
  bytes or a second stream after it are ignored by every reader alike). Every other filter or chain, data that ends
  early, a wrong checksum, a preset dictionary or a header that is not zlib was seen, or can be expected, to be read
  differently.

**One form for everything in the file.** Every definition in the file counts, whether the description reads it or
not, also in a file without embedded files (`complete` is then `true` only if no reader can read the file another
way): every object in every revision, every member of every object stream, every trailer and every cross-reference
section. An object nothing refers to can still be one a reader reaches another way (a reader that rebuilds the
file, or reads an object stream whole), or one that makes a reader refuse the file. So:

- no object is found only by scanning (inside the data of another stream, or at an offset no section gives:
  `structure.hiddenObjects` is 0), the file did not need repair (`structure.repaired` is `false`, except where the
  only thing tolerated is a kid of the page tree that is not a dictionary: `structure.repaired` reports it too, but
  it is about pages, which `complete` does not cover), and
  `active.unresolved` is 0 (which also covers an object pdf.js gives up on, and an `obj` that is not accounted for);
- every object header is `num gen obj` at the start of a line, the numbers in digits with one space between the
  three;
- no definition, trailer or cross-reference stream dictionary holds syntax readers read differently: a literal
  string with an escape that is not defined (`\q`, `\8`) or an octal code above `\377`; a hex string with a
  character that is neither a hex digit nor space, tab, CR or LF; a key that is not a name, a key without a value, or a key
  written twice in one dictionary; a name with a `#` that is not followed by two hex digits, or with `#00`; a word
  where a value should be (a stray `R`, `}`, `)`, an unknown keyword); a name of more than 127 bytes once its `#xx`
  escapes are decoded (pdf.js warns about each as it reads it); a
  reference written as `11 0R`, `20 0.0 R`, `11.0 0 R` or with a comment between its parts; a number with more than one sign or point, or glued to
  the next (`1.2.3`, `--1`); a control byte (C0 other than white space, or DEL) outside strings and stream data; or
  white space other than space, tab, CR and LF between tokens, after `obj`, before `endobj` or after `trailer` (NUL,
  form feed and vertical tab are read differently); an object whose whole value is a reference (`4 0 obj 5 0 R
  endobj`: qpdf expects `endobj` after the number, pypdf fails), an empty object (`4 0 obj endobj`), a reference
  to object 0, to an object number above 8388607 (MuPDF warns as it parses it, and it parses a whole object stream
  at once) or with a generation of 65535 or more, or an integer beyond 2^53 (qpdf cannot convert it, pdf.js
  rounds it);
- no object has generation 65535 or more (65535 marks a free entry; qpdf does not read such an object);
- every member of an object stream follows the same rules as an object at the top level, and its slot holds
  nothing but white space after its value (pdf.js ignores what follows, MuPDF fails on the stream); the header of
  the object stream gives, for each index, the number the cross-reference stream gives; and every object the
  cross-reference chain gives as held by an object stream is read from the definition of that stream in force,
  which is a stream (an update that redefines or frees the object stream leaves readers without its objects);
- every stream is written `>>`, white space without a comment, `stream`, then LF or CR LF; its `/Length` is a whole
  number in digits, directly or in the object a reference leads to (that object written in at most 64 bytes from
  its header to `endobj`), also a member of an object stream (qpdf ignores `13.0` or `+13`); and `endstream`
  follows the `/Length` bytes directly or after one end of line (LF, CR or CR LF). A stream whose `/Length` is
  missing or does not reach `endstream` that way is read differently (MuPDF reads unfiltered data on to `endstream`
  when more than one end of line, or other white space, lies between);
- every cross-reference table is `xref` at the start of a line, then an end of line; it has at least one
  subsection header and no subsection without entries, except a lone `0 0` (which some producers write in an update
  whose objects are in its `/XRefStm`; MuPDF reports any other empty subsection broken); each subsection header is
  the first number and the count with one space between them, then an end of line right after the count; each entry
  is 20 bytes: ten digits, a space, five digits, a space, `n` or `f`, then SP CR, SP LF or CR LF; object 0, when
  listed, is free (MuPDF warns, and pdf.js rebuilds the file, when it is in use); then `trailer`, after at most one
  empty line (LF or CR LF, as pdf-lib writes it), with no comment anywhere in the table;
- every cross-reference stream has entries of types 0, 1 and 2 only (pdf.js drops another type, other readers refuse
  the section), object 0 free, no `/Index` subsection without entries (qpdf reports damage and rebuilds the file), no data said to be in another file (`/F`, `/FFilter`, `/FDecodeParms`), `/Type /XRef`, a `/Length`
  that fits its data and exactly as much data as its entries declare; the Flate data of every cross-reference
  stream and object stream is one whole zlib stream (qpdf warns about data that ends before its checksum, MuPDF
  about data that ends early); every object stream has `/Type /ObjStm`
  (pypdf does not read one without it), no object stream holds an object of its own number, and no entry gives an
  object as held by the stream of its own number;
- the integers of every trailer and every cross-reference stream (`/Size`, `/Prev`, `/XRefStm`, `/Length`, `/W`,
  `/Index`, given in pairs) and of every object stream (`/N`, `/First`) are whole numbers written in digits,
  directly: a `/Size`
  that is missing, a reference, `6.0` or `+6` is not complete in any trailer, the newest one and those of older
  revisions alike (qpdf refuses such a trailer and rebuilds the file);
- every object in the file is numbered below the newest trailer's `/Size`, every number a cross-reference section
  lists is below its own trailer's `/Size` and the newest one, and the newest `/Size` is one more than the highest
  number listed (qpdf ignores an object at or above it; MuPDF rebuilds the file, also for a `/Size` out of its
  range); that highest number is below a third of the length of the file (qpdf takes no object above that, as
  every object needs at least three bytes) and below 8388607 (MuPDF rebuilds the file at 8388608 and above);
- every in-use cross-reference entry, in every section, gives the exact offset of its object's header and the
  generation that header gives (pypdf drops an object whose entry points at white space or a comment before it;
  qpdf reads every section of a file with updates); every cross-reference stream of the chain is listed as in use
  at its own offset (qpdf warns about a missing entry for it);
- `startxref` and every `/Prev` and `/XRefStm` give the exact offset of their section (`xref`, or the header of the
  cross-reference stream), at the start of a line (pypdf checks the byte before it);
- the newest trailer names the catalog (`/Root`, once, by reference: qpdf reads it from that trailer only), and every
  other trailer that has a `/Root` names the same one, the catalog has `/Type /Catalog` (pypdf
  looks for another object otherwise), and its `/Names`, if any, is a dictionary, not a stream;
- the pages as far as pdf.js reads them when it opens the file: the catalog's `/Pages` is a dictionary with an
  integer `/Count` (pdf.js fails to open the file otherwise); for more than one page, pdf.js loads the last page
  while it opens the file, so then every node it walks is given by a reference, once, each node that has `/Kids`
  and is not `/Type /Page` has a `/Kids` array and a `/Count` that is the number of pages below it; and when the
  first object is a linearization dictionary pdf.js accepts (`/L` the length of the file), its `/N` is that count
  and its `/O` a page. Nothing else about pages is checked;
- every file attachment annotation (a dictionary with `/Subtype /FileAttachment`), anywhere in the definitions in
  force, gives as `/FS` a file specification the `/EmbeddedFiles` name tree lists;
- no object in force has a header that gives another generation than its cross-reference entry, and no reference
  in a definition in force has another generation than its object; when a file is counted, no dictionary with
  `/EF` is found in a definition that is not in force (another revision, a hidden or a free object).

**The canonical token form.** Every definition a cross-reference entry of the chain leads to, in force or not (also
one that leads to no file, or one an update replaces or frees: a reader opening the file reads the page tree, and
pypdf reads again the headers of replaced and freed objects), every member of every object stream read (free and
shadowed ones too: pypdf parses all of them), the object headers, and the trailers and cross-reference streams of the
chain must be written as producers write them, well inside the fixed
windows of every reader's tokenizer (pypdf reads a reference within 20 bytes and a number within 64, and skips at
most 1 000 comments):

- white space only space, LF and CR, at most 8 bytes in a row;
- at most 2 comments in an object or trailer, each of at most 128 bytes;
- numbers of at most 20 characters: an optional minus, digits without a leading zero, and optionally a point and
  digits (`0.5`, `.5`); no plus sign, no point at the end;
- references written `num gen R` with one space between the parts, the object number in at most 7 digits and the
  generation in at most 5, without leading zeros;
- object headers `num gen obj` with the numbers in digits without leading zeros; the header of numbers of an object
  stream in plain digits, each followed by one space or one end of line, with no comment;
- no two keys of one dictionary that pypdf decodes to the same text (it decodes name bytes as UTF-8, else GBK,
  else Latin-1);
- every string the description reads (names, keys, `/Limits`) in its written form: a literal string with no raw CR
  or LF, no backslash before a line end and only the defined escapes, or a hex string of an even number of hex
  digits without white space.

Of 352 published files, the most any of them writes is a run of 7 white-space bytes, 1 comment, a number of 16
characters and a reference of 8 bytes.

**One reading of everything used.** Then the files described are exactly the embedded files
`inspect().active.embeddedFile` counts, and every object read on the way (the catalog, the root of the page tree,
the `/Names` dictionary, every name-tree node, the `/AF` array, each file specification and the object that holds
it, each `/EF` dictionary and stream, and every object a value used is referred through):

- has one definition only, is the one an in-use cross-reference entry leads to, and the references to it, its
  header and its entry give one generation (0 for a member of an object stream);
- the one exception is the catalog of a file whose incremental updates rewrote it only to attach files, as some
  invoice toolkits save a document and then add its invoice. The catalog may then have up to 8 definitions when
  every one of these holds: the definition in force is the one the cross-reference chain lists and the last one
  in the file; every older definition is a dictionary (not a stream), not in an object stream, under the same
  generation, and listed as in use at its exact offset by an earlier cross-reference section, in a file whose every
  cross-reference section is a table (none a cross-reference stream) and whose trailer dictionaries, also one
  that belongs to no section, have no `/XRefStm`; no older
  definition has a `/Names` or an `/AF` key at all (also not one with the value `null`, nor a `/Names` of
  destinations only); and apart from `/Names`, `/AF` and `/Metadata`, every older definition has the same keys as
  the one in force, each once, with equal values (numbers, names, strings by their bytes, references by number
  and generation, arrays item by item, dictionaries entry by entry in the same order, nested no deeper than
  `maxDepth`), with at most 4 096 values to compare in all and strings written in at most 65 536 bytes in all. A
  reader that falls back to an older catalog then finds no file and the same `/Pages`: it shows fewer files than
  the report, never others. Any other object read with more than one definition, also when an
  update writes it again unchanged, keeps the report not complete;
- if it lies in an object stream, that stream does not say its data is in another file, and has a `/Length` that
  fits its data.

In every dictionary read, no key read is repeated (`/EF`, `/F`, `/UF`, `/AFRelationship`, `/Type`, `/Subtype`,
`/Length`, `/Filter`, `/DecodeParms`, `/DP`, `/Names`, `/Kids`, `/Limits`, `/EmbeddedFiles`, `/AF`, `/Root`). The
catalog's `/Names` is a dictionary and its `/AF` an array of dictionaries, if present.

The name tree:

- is made of dictionaries that are not streams (`/EmbeddedFiles` null counts as no tree; any other value that is not a
  dictionary, at the root or as a kid, makes pypdf warn, and pdf.js and qpdf skip a stream), without loops or shared nodes, no deeper than `maxDepth`; no node has both `/Kids` and
  `/Names`; `/Kids` is an array of references (qpdf converts a kid written as a dictionary, and warns; a file
  specification written directly in `/Names` is read alike by every reader) and `/Names` an array of pairs of a string written directly (not a reference: pypdf
  then pairs the items otherwise) and a dictionary;
- every node below the root has `/Limits`, and every `/Limits` is two strings in order, with every key below the
  node within them;
- its keys are in strictly increasing order across the tree, both by their bytes and by their text (qpdf compares
  the text), and no two decode to the same text (pdf.js keeps one attachment per key);
- every `/Limits` string is one every reader decodes to the same text, the limits are compared with the keys by
  their bytes and by their text, and the `/Limits` of a node reach over no key of another node (a reader that
  searches by `/Limits` would look in the wrong one); no node is met twice (pdf.js reports a duplicate entry);
- it lists each file specification once, under the file's name, and each leads to a file described here (every
  reader lists an entry without data too); it and `/AF` list only file specifications described here (`/AF` may list one more than once: no reader shows a repeat differently);
- no node of it has neither a non-empty `/Names` nor a non-empty `/Kids` (qpdf warns when it lists the files), and
  no two nodes share one `/Kids` or `/Names` array (the shared array is read once only);
- it lists at most 1 000 entries in all (pypdf lists no file at all from a tree of more).

Each file specification:

- has a name: `/UF` or `/F`, a string, and when both are present the same text. A name that is present but empty,
  a byte order mark alone or null is not complete, even next to the other one (readers test the key, and show an
  empty name); a file specification with no name at all has `name: null`. Its `/AFRelationship`, if any, is a
  name; it has no `/DOS`, `/Mac`, `/Unix`, `/RF` or `/FS`; it has `/Type /Filespec` (qpdf warns without it); it is
  not a stream (pdf.js and qpdf take none for a file specification); its `/Desc`, if any, is a string (pdf.js reads it
  as it lists the files); it has at most 100 entries (MuPDF shows neither the name nor the data of a file
  specification of more than 101 entries when some of its keys sort before `/UF`);
- its names, and the name-tree key it is listed under, are strings every reader decodes to the same text: not with a
  UTF-16LE byte order mark (`FF FE`), not UTF-16BE of an odd length, with an unpaired surrogate or with a second
  byte order mark inside, not a UTF-8 byte order mark before bytes that are not UTF-8, without the undefined
  PDFDocEncoding codes 0x7F, 0x9F and 0xAD, and holding no control character (C0, DEL, C1: some readers drop a NUL
  or a language escape and what follows), no backslash (some readers show it as a path separator) and no slash
  (pdf.js shows only what follows the last one); and none of them, nor a `/Limits` string or a date of `/Params`, is
  written in more than 4 096 bytes: such a string is not read (a name that long gives `name: null`) and the report
  is not complete;
- its `/EF` is a dictionary that holds only `/F` and `/UF`, both references, leading to one stream (if they lead to
  two, both are listed, and the report is not complete); `/EF` has `/UF` only if the specification has a `/UF`
  name (MuPDF shows no data otherwise), and no entry of `/EF` is null.

A name that is complete may still hold characters that display misleadingly: right-to-left or other bidirectional
overrides, zero-width characters, or letters from another script that look alike. `complete` says no reader
shows other text, not that the text is safe to show or to use as a path.

Each stream:

- is given by one file specification only, through a reference to the stream itself (not through a chain);
- has no `/F`, `/FFilter` or `/FDecodeParms` (data in another file), not both `/DecodeParms` and `/DP`; its
  `/Type`, if any, is `/EmbeddedFile`, and its `/Subtype`, if any, a name; the `/CreationDate` and `/ModDate` of
  its `/Params`, if any, are dates as the format writes them (`D:` and at least the year), with every field in
  range: the year from 1970, the month 01 to 12, the day 01 to 31, the hour 00 to 23, minutes and seconds 00 to 59,
  and an offset of at most 14 hours 59 minutes (MuPDF warns otherwise);
- has a `/Length` that matches its data, and `endstream` right after the `/Length` bytes or after one end of line
  (LF, CR or CR LF). With a `/Length` by reference, the reading by `/Length` and the reading up to `endstream` may
  differ by that end of line, and unfiltered data then differs in size by it for a reader that ignores `/Length`
  (pdf.js, qpdf, MuPDF and pypdf use it);
- was decoded (`size` is not `null`), to at most 75 000 000 bytes, and all streams described to at most 250 000 000
  bytes together (pypdf's limits; only a caller who raises `maxStreamBytes` and `maxInflateBytes` can see more).

Under raised limits, an array or a dictionary anywhere in the file of more than 100 000 entries is not complete
either (pypdf refuses such an object; `maxObjectValues` keeps it out by default), nor a stream written in more than
75 000 000 bytes, or an object stream or cross-reference stream that decodes to more (pypdf refuses such a
`/Length`, and stops decoding there, losing the objects the stream holds).

The text the report carries (names, media types, relationships, the root names of XML files) is at most as many
characters as the file has bytes (1 048 576 for a smaller file): a string given by reference is repeated in every entry that
uses it, and past that bound the further entries have `name`, `mediaType`, `relationship` and `xml` `null` and the
report is not complete.

When `complete` is `false`, another reader may see other files or other values: do not rely on `files`.

Files that are fine but report `complete: false` by these rules, so that a caller is not surprised:

- an encrypted file (PDF/A forbids encryption, so a PDF/A e-invoice is not affected);
- a file with bytes before `%PDF-` (a mail header, for example), or with anything after its final `%%EOF` but one
  end of line (a second end of line, padding, a comment, appended data);
- a file whose embedded files are stored with a filter other than `/FlateDecode` (ASCIIHex, ASCII85, LZW,
  RunLength, a chain);
- a file with an incremental update that rewrites anything the description reads (a signature, or an edit by some
  invoice toolkits): the object then has two definitions. An update that only adds `/Names` and `/AF` (and may
  change `/Metadata`) to a catalog that had neither is the exception above; an update that adds, removes or
  changes any other key of the catalog (as a signature that adds `/AcroForm` does), an older catalog with `/Names`
  or `/AF`, and an update that rewrites any other object the description reads keep the report not complete;
- a file that needed repair, for example one whose stream lengths are wrong;
- a file written with syntax outside the one form anywhere, also in objects the description does not read (an
  unusual string escape in a font name, a stream `/Length` that is one byte short, 19-byte cross-reference entries);
- a file of more than one page whose page tree pdf.js cannot walk to its last page (a wrong `/Count`, for example);
- a file with a file attachment annotation whose file is not in the name tree (readers that list the name tree
  would not list it, readers that show the page would);
- a file that embeds an uncompressed PDF: the scan for object headers finds that PDF's own objects and trailer in
  the stream data, as a reader that rebuilds the file would, and reports them as hidden objects.

**How it is tested, and what is left open.** A mutation run over every line of the library this release changes
(each rule taken out, each flag of the reader behind a rule turned off, each comparison and logical operator turned
the other way: 1 159 mutants) was run against the test suite, leaving out the budget tests and every assertion about
how long something took. 955 of them make a test fail, 20 never end and 4 fail only a timing assertion. Of the 180
that do not, the 127 in the rules, the reader, the lexer and the canonical form were also run on 5 205 published,
generated and fuzzed files and compared with the library unchanged: 121 read every one of them alike, and 6 made it
refuse files it calls complete, never the other way; 3 of those are now caught by tests and the code of the other 3
is gone. The 53 in the XML, XMP, text and filter code were not run that way. The lines changed since (the form noted
as each object is parsed) gave 50 mutants: 44 make a test fail; of the 6 others, 4 move a bound past a byte that
cannot continue the token, 1 changes how often the time limit is checked, and 1 turns off a flag other rules
already cover for every glued number tried. The tests in the repository compare the list with pdf.js on every fuzzed file pdf.js opens, and
run qpdf and pdf.js on generated files; every file the library calls complete was also read with pdf.js, qpdf,
MuPDF and pypdf in checks run outside the test suite. Counted against the promise: a reader that shows a file the list
lacks, or a file under another name-tree key, another name, another size or another SHA-256. Counted apart, as what
the promise leaves open (and reported, not refused): a reader that fails to open the file, shows fewer files, or
warns. Earlier checks, run while the promise also covered these, counted as disagreements a reader that fails to
open the file; fewer or more files; any message of qpdf's attachment listing and extraction,
and any message of pdf.js, MuPDF or pypdf while it opens the file and lists and reads the files; a MuPDF repair;
any message about the file's structure (a rebuilt cross-reference, an object or object stream that cannot be read)
at any point; and any file a reader shows through a file attachment annotation that the list lacks. The readers
also check the file (qpdf `--check`) and load every page and its annotations; messages there about pages, forms,
the outline, other name trees, annotations, actions, fonts, page content, other streams or linearization data, and
a page a reader fails to load, are not part of `complete`, and are counted by kind. The files are made by mutation
fuzzers, model-based generators and a generator of counts and lengths around each reader's limits,
from documents built in code and from published e-invoices, and include every rewrite of those e-invoices that qpdf
can write (object streams, linearization, QDF, no compression, each kind of encryption). Readers that ignore the
cross-reference chain and the name tree (for example a tool that lists every embedded file stream in the file) are
not compared; they see what `inspect().active.embeddedFile` counts, which `complete` requires to match.

## `Limits` and `defaultLimits`

| Limit | Default | |
| --- | --- | --- |
| `maxBytes` | 20 000 000 | size of the input, checked before anything is parsed |
| `maxPages` | 2 000 | pages |
| `maxObjects` | 250 000 | object definitions read (every revision, every object stream, hidden ones, and each copy of an object-stream member filed under another number); separately, cross-reference entries in all sections together, nodes of the page tree, `obj` keywords looked at while scanning for object headers, and ends of stream data the scan keeps (every `endstream`, and `endsteam` or `endstrea` before SP, HT, CR or LF, the three in one count), each anywhere in the file, also in comments, strings and stream data, so that what the scan does and keeps for them is bounded. For `stamp()`, also how far above the file's own highest object number the stamp's new objects may be numbered (see **What is written**). The keywords and ends are counted first: a file with more of them than the limit is refused with `LIMIT_EXCEEDED` whatever else is wrong with it (an encrypted file is not `ENCRYPTED` then, a damaged one not `DAMAGED`) |
| `maxValues` | 2 000 000 | values parsed, all objects together |
| `maxObjectValues` | 100 000 | values in one object (each object of an object stream counts on its own) |
| `maxSections` | 10 000 | cross-reference sections (tables and streams, also those found only through an offset); separately, each of the keywords `xref`, `trailer` and `startxref` the scan keeps (after the start of data, whitespace or a delimiter, and before the end of data, whitespace or a delimiter; anywhere in the file, also in comments, strings, names and stream data), each in a count of its own. These are counted before the sections, after the `obj` keywords and the ends of stream data: a file with more of one of them than the limit is refused with `LIMIT_EXCEEDED` whatever else is wrong with it. When several counts are over, the first in that order names the limit |
| `maxInflateBytes` | 100 000 000 | bytes produced by decompression, all streams together |
| `maxStreamBytes` | 20 000 000 | bytes one decompressed stream may have |
| `maxDepth` | 64 | nesting of arrays and dictionaries; length of a chain of references. With `maxDepth` set far above its default, a deeply nested file may be refused at a depth that varies with the Node version and with what the process has run before, where nesting reaches the limit of the call stack; the code of that refusal is not stable there (`LIMIT_EXCEEDED` for `maxDepth`, or `DAMAGED`), so a caller must not act on which of the two it gets. |
| `timeoutMs` | 10 000 | time for the whole call, in milliseconds (at least 1). It bounds the library's work: a call whose work ended within it does not fail with `TIMEOUT` because of the last turn before it resolves |

Each limit is a whole number of at least 0. `defaultLimits` is a frozen object with these values.

## `PdfToolsError`

```ts
class PdfToolsError extends Error {
  readonly code: PdfToolsErrorCode;
  readonly details: PdfToolsErrorDetails;
}
```

| `code` | `details` |
| --- | --- |
| `NOT_PDF` | |
| `DAMAGED` | `reason` (fixed words), sometimes `offset`; from `open` and `inspect`, `truncated: true` when the file does not end where a PDF ends (as `structure.truncated`): it was likely cut off. A hint, not a proof. The key is absent otherwise, never `false`; from `stamp`, for a page tree readers read differently, a page whose contents hold an inline image, or a form, pattern or glyph that readers draw differently, `page` |
| `ENCRYPTED` | `revision` |
| `WRONG_PASSWORD` | `revision` |
| `UNSUPPORTED_SECURITY` | `reason`: `'certificate'`, `'handler'`, `'revision'` or `'method'`; `revision` when known |
| `LIMIT_EXCEEDED` | `limit` (the name of the limit: a key of `Limits`, `MergeLimits`, `StampLimits` or `ImageLimits`, for example `'maxAddedBytes'` or `'maxPixels'`), `value` (the limit in force) |
| `TIMEOUT` | `limit: 'timeoutMs'`, `value` |
| `ABORTED` | |
| `INVALID_ARGUMENT` | `path`, for example `'options.limits.maxPages'` |
| `NOT_MERGEABLE` | `reason` (fixed words, see [`merge`](#errors-of-merge)), `input`, sometimes `key` |
| `MISSING_GLYPH` | `codePoint`: the first character of the stamp text that the stamp's font has no glyph for. The text is first put in NFC, soft hyphens (U+00AD) are removed, and DŽ (U+01C4) is drawn as D and Ž, so text extracted from the stamp gives those two letters. |
| `IMAGE_INVALID` | `reason`: `'format'`, `'jpeg-markers'`, `'jpeg-kind'`, `'png-chunks'`, `'png-crc'`, `'png-kind'` or `'png-data'` (see [`imageToPdf`](#errors-of-imagetopdf)) |
| `INTERNAL` | `reason`: the class name of the error that was caught |

Errors of `merge` about one input also have `input`, the input counted from 0.

Messages and details never hold text from the file.
