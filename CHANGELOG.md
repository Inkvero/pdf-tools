# @inkvero/pdf-tools

## 0.8.0

### Minor Changes

- 768d849: New function `stamp(bytes, options)`. It draws a short text on every page of a PDF, for example a date and a number on each filed receipt, and resolves to `{ bytes, report }`: the file with an incremental update after its own bytes, which stay as they were. The text (1 to 500 characters, given as one line: it is broken at spaces only) is drawn with a subset of Inter Regular that ships with the package (SIL Open Font License 1.1; see `NOTICE` and `licenses/Inter-OFL.txt`), embedded with the glyphs used and a `ToUnicode` map so the text can be selected and extracted; no font is read from the file or the system. Options: `position` (six places at the top or bottom of the page as shown, default `'bottom-left'`), `size` (4 to 24 points, default 7), `color` (RGB, default `[0.35, 0.35, 0.35]`, a dark grey; a file with a grey or CMYK PDF/A output intent (`/S /GTS_PDFA1`, whether or not it claims PDF/A) gets it in that space, and one that claims PDF/A without a PDF/A output intent, or a page whose resources give a `/DefaultGray`, `/DefaultRGB` or `/DefaultCMYK` for the stamp's device space, gets it in an ICC-based space of its own, a small grey or RGB profile standing for sRGB that the library writes and embeds once), `margin` (default 12 points from the top or bottom and 24 from the sides), and `missingGlyph` (`'refuse'`, the default, rejects with the new code `MISSING_GLYPH` and `details.codePoint`; `'replace'` draws `?` and lists the character in `report.replaced`). A long text is broken at spaces into up to three lines whose baselines are 1.2 times the font size apart and which grow away from the edge; when it does not fit, the size goes down to 4 points, then words are broken, and only when even that does not fit is the text cut with `…` (`report.truncated`). The stamp is placed in the visible area and reads upright for every page rotation. Each page's own content is wrapped in `q` and `Q`, with extra `q` before it for content that ends with up to 1,024 more `Q` than `q`, and extra `Q` after it for content that leaves up to 1,024 `q` open (a text object or marked-content sequence left open is ended too); content that needs more, that ends inside a string, an array or a dictionary, or that is not of a form every reader splits into the same operators (`docs/api.md` lists the form), is `DAMAGED`. A page whose own content streams hold an inline image is `DAMAGED` too (`'page contents with an inline image'`, with `details.page`), since readers end an inline image's data in different places. Every form XObject, tiling pattern, Type 3 glyph procedure (of a font in `/Font` or one a graphics state sets with its `/Font` entry) and soft-mask group a page's resources reach, in the ways readers are known to reach it (an object used in two ways, say as a font's `/CharProcs` and as the page's `/XObject` dictionary, is looked at in both), is held to the same form, and must never restore more graphics states than it saves nor leave a text object or marked content open; otherwise the page is `DAMAGED` (`'a form, pattern or glyph that readers draw differently'`, with `details.page`). Each is read once in the call; a page reaching more than `maxReachedStreams` (10,000) of them, or resources nested deeper than `maxResourceDepth` (32), is `LIMIT_EXCEEDED`. Inline images inside annotation appearances are stamped. Numbers that the page's copied values held written as reals (`/F 2.0`, `/LC 1.0`) are written as reals again. A page tree that readers read differently is `DAMAGED` too (`docs/api.md` lists every `DAMAGED` reason of `stamp`), with `details.page` and one of seven reasons: a page object reached through two paths with different inherited attributes, a `/Parent` that leads to other inherited attributes than the node listing the page (a `/MediaBox`, `/CropBox`, `/Rotate` or `/Resources` found along one of the two ways and not along the other counts as different, so a page without `/Parent` under a node that gives it a `/MediaBox` is refused; a `/Parent` chain longer than 255 links is not followed further and the page is refused, when one of the four keys is not found within those links, whatever lies further up), `/Resources` on the page that are not a dictionary while a node above has one, a page or node above it of syntax readers read differently, or a page whose `/Contents` (or an entry of its array) is a reference to an object the file does not define, a reference to `null` or another value that is not a stream, which some readers then draw nothing of (`'a page that readers read differently'`), a page with a usable `/CropBox` but no usable `/MediaBox`, which readers size differently, a page or node below the root without the `/Type` (`/Page`, `/Pages`) its place in the tree requires, or a page whose `/Rotate` in force is not an integer multiple of 90 written in digits (`'a page whose /Rotate is not an integer multiple of 90'`: `90.0` or `45`, which readers turn differently). Resources, or their `/Font`, that readers read differently (a stream, or syntax readers read otherwise) are `DAMAGED` (`'page resources that readers read differently'`). The stamp is a visible note of who received or opened the copy, not a security control: whoever holds the file can also crop the page or photograph it, and the original file can always be taken back from the stamped one. Real files are checked to show the stamp, readable and in place, in pdf.js, poppler, MuPDF, and PDFium as Chromium's built-in viewer uses it. Files that readers already show differently, and files built to make readers disagree, are stamped, and may show the stamp differently, or not at all, in one of those readers; `docs/api.md` lists the kinds known today (among them boxes of more than four numbers, a Type 0 font with a Type 3 descendant, and resources that pdf.js takes from the nodes above a page). A real file that loses the stamp or shows it out of place in one of them is a bug. The file is read as `open` reads it. A damaged file whose last cross-reference section is sound gets an ordinary update (four forms some producers write, which every reader reads alike, count as sound: `docs/api.md` lists them); any other file that readers repair each in its own way is `DAMAGED` (`'a file that readers repair differently'`). The new objects take the first numbers above the highest the file defines that no object or trailer of the file refers to (a trailer `/Size` far above the objects does not move them; the update keeps the larger `/Size`). Encrypted files that open without a password are stamped (the update is encrypted with the file's key). Signed files are stamped without touching the signed revision, so readers will say they were changed after signing; files certified with no changes allowed are stamped too. `report` gives `pages`, `lines`, `truncated`, `replaced`, `repaired`, `encrypted`, `signed`, `certifiedNoChanges`, `activeContent` and `pdfaClaim`, so a caller can decide whether to keep the result. Scripts, forms and layers are kept as they are. The same input and options give the same bytes with the same version of the library. New limit `maxAddedBytes` (`StampLimits`, default 5,000,000): the output is at most the input's length plus 1,024 bytes per page object stamped plus that; `stamp` takes the keys of `Limits` too, with `maxPages` 10,000 by default.
  
  New function `imageToPdf(bytes, options?)`. It lays a JPEG or PNG image on one page and resolves to the PDF's bytes: upright as its EXIF orientation says, at one point per pixel, scaled down to fit inside the margins (never up), centred across the page and at its top. Options: `page` (`'A4'`, the default, or `[width, height]` in points, 72 to 14,400 each) and `margin` (0 to 144, default 36 points; twice the margin must be less than the page's width and height, otherwise `INVALID_ARGUMENT`). A JPEG (baseline or progressive, 8 bits, 1, 3 or 4 components) is checked and stored as it is, never decoded; a PNG of any standard colour type and bit depth is checked chunk by chunk, stored as it is where a PDF reader decodes it the same way, and otherwise decoded and written again, alpha as a soft mask. Anything else is refused with the new code `IMAGE_INVALID` and a fixed `details.reason`. New limits `ImageLimits`: `maxBytes` 50,000,000, `maxPixels` 100,000,000, `maxWidth` and `maxHeight` 20,000, `maxDecodedBytes` 400,000,000, `timeoutMs` 30,000. The output has no metadata and no date, so the same input and options give the same bytes with the same version of the library and of Node.
  
  New exported values `defaultStampLimits` and `defaultImageLimits` (frozen objects); new exported types `StampOptions`, `StampResult`, `StampReport`, `StampLimits`, `StampPosition`, `ImageLimits` and `ImageToPdfOptions`. `PdfToolsErrorCode` gains `'MISSING_GLYPH'` and `'IMAGE_INVALID'`, and `PdfToolsErrorDetails` gains `codePoint` (the character without a glyph) and `page` (the page of a `DAMAGED` from `stamp` for a page tree, a page whose contents hold an inline image, or a form, pattern or glyph that readers draw differently); `details.limit` can now also name `maxAddedBytes`, `maxReachedStreams`, `maxResourceDepth`, `maxPixels`, `maxWidth`, `maxHeight` and `maxDecodedBytes`, which matters to TypeScript code that switches over it. Code that switches over every `PdfToolsErrorCode`, for example with a TypeScript exhaustiveness check, needs cases for the two new members: only `stamp` rejects with `MISSING_GLYPH` and only `imageToPdf` with `IMAGE_INVALID`. `open`, `inspect`, `readPageImage`, `merge`, `createMerger` and what they return are unchanged.

## 0.7.1

### Patch Changes

- 2785ac1: Reading a file holds less memory per object (every "instead of" figure here is 0.5.0, measured the same way; the code
  that reads objects and page trees is unchanged in 0.6.0 and 0.7.0): what a page tree keeps once read is at most 923
  bytes per object instead of 1,546 bytes (live heap after a collection, the largest of 3 fresh processes on each of
  four page trees), and while `open` reads a page tree of 200,000 nodes its heap peaks at 1.43 KB for each object of the
  file instead of 2.28 KB (a file of fewer objects takes more for each, since part of the peak does not grow with the
  objects), so the memory a server reserves for files with many objects falls with it: `inspect()` of that page tree
  peaks at 281 MB of heap and 336 MB of resident memory, both above the start (the process before the call, with the
  file read), instead of 446 MB of heap and 506 MB of resident memory (heap the highest `heapUsed` and resident memory
  the highest resident memory, both sampled every millisecond in the same runs; the largest of 5 fresh processes, over
  every set of 5 measured; one process reading one file with nothing else held, Node 26.13.1 on an Apple-silicon
  laptop). Each is the largest of the runs measured, not a guarantee, so a memory bound that ends a process should leave
  head room above it. The reader keeps one record for an object number defined once, keeps the counts of a definition
  only while a second reading of it may need them, lets go of the tables used only while the file's structure is read,
  builds every array and dictionary at its exact size, and shares the strings of repeated dictionary keys within a call.
  No result, refusal or limit changes. `docs/server.md` gains a table of the memory the worst file takes at several
  settings of `maxObjects`.

## 0.7.0

### Minor Changes

- 41b6188: `inspect()` counts link addresses that are not ordinary web or mail links in a new kind, `active.uriOther`. A URI
  action counts there when its address is not a string beginning with `http://`, `https://` or `mailto:`, made only of
  bytes 0x21 to 0x7E and at most 2,048 bytes long: for example `javascript:`, `file:` or `data:` addresses, addresses
  without a scheme, or a `/URI` that is not a string. A caller can now accept ordinary links and refuse every other
  address. `active.uri` still counts every URI action, so no existing count changes. `merge()` accepts these links as
  it did before.
  
  `ActiveKind` gains the member `'uriOther'` (and `ActiveCounts` the field): code that maps every `ActiveKind`
  exhaustively, for example with a `Record<ActiveKind, …>` or a `switch` checked for completeness, must add it.

## 0.6.0

### Minor Changes

- 4411313: Flag files that were likely cut off. `inspect()` now reports `structure.truncated`: `true` when the file does not end where a PDF ends (`%%EOF`, then only white space, within its last 1,024 bytes), for example after a broken upload or download, so the caller can ask for the file again. A file refused as `DAMAGED` by `open()` or `inspect()` for the same reason has `details.truncated: true`; the key is absent otherwise. It is a hint, not a proof: bytes after `%%EOF` set it for a whole file, a file cut right after an earlier revision's `%%EOF` reads as that older file without it, and more white space at the end than fits in the last 1,024 bytes sets it. Nothing else is read, refused or repaired differently.
  
  Every `inspect()` result gains the new key (`false` for a whole file), and `Inspection.structure` has a new required property, so TypeScript code that builds an `Inspection` itself (test doubles, wrappers) must add it.

## 0.5.0

### Minor Changes

- fc27bc0: `inspect().pdfa`, the PDF/UA claim `merge()` reports in `report.inputs[i].claims`, and `readMetadata().eInvoice` are now read from the structure of the XMP packet by one reader, instead of by patterns over its text: a claim is read only from packets of the usual XMP form; any other packet gives `null`. The usual form is the one XMP writers produce (`x:xmpmeta` holding 1 to 8 `rdf:RDF`, top-level `rdf:Description` elements with `rdf:about`, plain values, structs and arrays; the seven rules and their limits are in `docs/api.md`, "The PDF/A claim"), and inside it the claim is the one a full RDF/XML reading of the packet gives. A part, conformance or invoice property is read only as an attribute of a top-level `rdf:Description` or as its child element with a plain value, in any of the packet's `rdf:RDF` elements; one of those namespaces written anywhere else gives no claim. The well-formedness of a packet is checked once for all the claims read from it.
  
  This changes the result for some packets. Each of the following now gives no claim (`pdfa` and the PDF/UA claim `null`), and where the packet is outside the usual form also no declaration (`eInvoice` `null`), where earlier versions could give one. Readers of XMP disagree about such packets, or the packet does not say one thing for sure, so a claim read from it is one that other software may not see:
  
  - a declaration inside an XML comment, a processing instruction, a CDATA section or text;
  - a declaration under a prefix bound to another namespace (`xa:part=` beside a bound `a`), which also no longer hides the real one, or under a prefix beginning with `xml`;
  - a packet with a comment or processing instruction inside `rdf:RDF` or inside a description;
  - a packet that is not well-formed XML, or whose bytes are not valid UTF-8 (a Latin-1 byte in a title, for example);
  - a packet in any other form outside the usual one, for example an `rdf:datatype`, a typed node, an `rdf:RDF` nested in another one or wrapped in an element other than `x:xmpmeta`, an attribute on `rdf:RDF` (`xml:lang` included) or `xml:lang` on `x:xmpmeta`, white space inside an `rdf:resource` element, or property attributes beside `rdf:resource`;
  - a part or conformance written anywhere but the two forms above, even beside a claim that is written in them: in a nested description (with or without `rdf:about`), in a struct or an array, among the attributes of a property element, or as a typed node; for the PDF/UA claim the same holds for its part, and for `eInvoice` for the invoice properties;
  - a packet that states `part` or `conformance` twice with different values, where the first value used to win, or one value in two languages;
  - a value written as an empty element tag (`<pdfaid:conformance/>`; `<pdfaid:conformance></pdfaid:conformance>` is still an empty conformance), with a raw tab or end of line inside an attribute value, or with a raw carriage return inside an element value (XML parsers turn these into other characters, and not every RDF reader does so the same way; a character reference such as `&#9;` is read). `eInvoice` already gave `null` for these; `pdfa` and the PDF/UA claim now do too.
  
  A packet in UTF-16 is still read for the PDF/A and PDF/UA claims when it starts with a byte order mark, but now only when it decodes cleanly.
  
  One behaviour change gives more than before: a packet with several `rdf:RDF` elements side by side, whose invoice declaration stands in a later one, now gives `readMetadata().eInvoice` where it gave `null`.
  
  `merge()` decides whether its result keeps a PDF/A claim on this reading, so an input that now gives no claim gives `pdfaReason` `'no-claim'`. Well-formed packets of the usual form that state their claim once read as before.

## 0.4.3

### Patch Changes

- bd046c8: Reading and merging now work in steps, with the event loop given its turn between them, in several places that could hold it for 50 ms or more on large inputs: RC4-encrypted streams and strings are decrypted 1 MiB at a time, the hashes over a long trailer `/ID` made when an RC4 or AES-128 file is opened take it in 1 MiB at a time, a large XMP packet is turned into text 1 MiB at a time, an object with many values is read in steps of 1,024 values, a dictionary whose keys hold bytes above ASCII is checked for two keys read as one 1 MiB of keys at a time, a stream under several Flate filters is inflated one filter per step, and a merge checks the keys of a large dictionary in steps and puts a step between an input's `/Lang` and its PDF/A profile. Each string of the document information dictionary, such as a long title, is turned into text 1 MiB at a time too. A keyword longer than 1 MiB is read 1 MiB at a time, a step each, and the search for the ends of stream data inside an object stream gives a step at least every 1 MiB it searches. The crypt filters of an encrypted file are read in steps too, one every 4,096 entries or keys of `/CF` or sooner once about 2 ms have passed, so that an abort is seen while a great many of them are read, not only once they all are. A merger holds one string for each `/Lang` and output condition its inputs share, so `remove()` no longer compares long values in full. Results are unchanged. The only new outcomes are a `TIMEOUT` or `ABORTED` that now arrives where the work had no turn before, and a limit error, with the same code and details as before, that now comes before the rest of a keyword longer than 1 MiB is read, where a `TIMEOUT` or `ABORTED` due during that read could have come first.

## 0.4.2

### Patch Changes

- 543a27d: The crypt filters of an encrypted file are now read in time in proportion to their number, and the time limit is checked throughout their reading. Before, an encryption dictionary with a great many crypt filters could hold the event loop, before any password was checked, for far longer than `timeoutMs`. The results of `open()`, `inspect()`, `readMetadata()` and `readEmbeddedFiles()` are unchanged.

## 0.4.1

### Patch Changes

- 2ffce07: `merge` and `createMerger` now give the event loop a turn while they check large objects that pages refer to, and see the time limit and the abort signal inside that check. A page whose resources refer to many large arrays held the event loop for well over 100 ms before. The checks of the whole input (the catalog's name trees, the search for signatures, the attributes pages inherit, a PDF/A profile's filters, the page tree) and the writing of the merged catalog now give way too. A name tree that many `/Names` entries lead to, and the definitions of an object stream many of whose objects the pages reach, are looked through once, not once per entry or object, so such inputs no longer run past the time limit. `remove()` is faster on inputs with many objects. The merged bytes, the report and the PDF/A claim are unchanged.

## 0.4.0

### Minor Changes

- 09641cd: New function `merge(inputs, options?)`. It appends whole documents, in order, into one new file, for example to print many letters as one job, and resolves to `{ bytes, pdfa, report }`. Objects that several inputs hold alike, such as a shared logo or font, are kept once; with `padToEven: true` a blank A4 portrait page follows each input with an odd number of pages. Each input is read as `open` reads it, under its own `Limits`, and checked against a fixed accepted form: encrypted, signed, damaged or ambiguous files (a reference under another generation than the object in force included), forms with fields, active content, optional content, embedded files the pages reach, actions other than links to the web or to a page of the same input, catalog or page keys outside the documented tables, a page attribute of the wrong form as the page has or inherits it (`/Resources` that is not a dictionary, `/CropBox` that is not four numbers, `/Rotate` that is not a whole multiple of 90 written in digits: `DAMAGED` with `details.reason` `'page attribute'`), and inputs without pages (`NOT_MERGEABLE`, `'no-pages'`) are refused with `PdfToolsError` (the new code `NOT_MERGEABLE` with `details.reason`, or `DAMAGED`, `ENCRYPTED`), and every error about one input names it in `details.input`. Outlines, page labels, named destinations, name trees, attachments, viewer settings, the Info dictionary, the open action, each input's XMP metadata, the logical structure and page data such as thumbnails are left out, and `report` lists for each input its pages, whether it was padded, what was left out by kind with a fixed reason, the names of its attachments, how many definitions an incremental update left behind, and the claims besides PDF/A its XMP makes (`'pdf-ua'`, `'e-invoice'`), which the result does not carry. A single input is checked the same way, under the limits of the merged file as a merged file of it alone, and given back byte for byte (that copy can be larger than the input, its strings written as hex, so a `maxMergedBytes` between the two lengths refuses it; the default limits cannot reach this). The merged file is `%PDF-1.7` with plain objects and a classic cross-reference table, without a date or randomness, so the same inputs give the same bytes; the attributes a page inherits are given on each page, and a resource dictionary that the page tree holds is written once and referred to from each page below it. With `pdfa: 'keep'` (the default) it claims PDF/A-2b when every input claims PDF/A-2 (level A, B or U), none is a PDF 2.0 file, and each has exactly one `/GTS_PDFA1` output intent with the same decoded ICC profile and `/OutputConditionIdentifier` as the first input, within the accepted form (an input whose output intent is not, for example one that holds optional content or a damaged reference, is merged as with `pdfa: 'drop'` instead of being refused): it then carries the first input's output intent once and an XMP packet of its own (the claim, `dc:format` and `pdf:Producer` with this package's name and version), and `pdfa` is `{ part: 2, conformance: 'B' }`. The claim is carried, not validated. Otherwise the result has no XMP metadata and no output intent, `pdfa` is `null`, `report.pdfaReason` gives a fixed reason (`not-requested`, `unchanged`, `no-claim`, `other-part`, `other-conformance`, `pdf-2.0`, `no-output-intent`, `several-output-intents`, `no-profile`, `bad-output-intent`, `other-profile`, `other-condition`) and `report.pdfaInput` the input that decided it. `/Lang` is carried when every input has the same one, and reported as left out otherwise. New limits of the merged file (`MergeLimits`: `maxInputs` 2,000, `maxMergedPages` 20,000, `maxMergedObjects` 2,000,000, `maxMergedBytes` 500,000,000) are checked before the work that would pass them, objects and bytes also as each object of an input's copy is kept, so that the copy of an input far over a limit stops early; `merge` counts after each input only what no later input can take away (the file without its PDF/A objects and `/Lang`) and checks the finished file before writing it, so it refuses a merge exactly when the finished file is over a limit; `timeoutMs` and `signal` bound the whole call. New function `createMerger(options?)`, which does the same merge one input at a time and returns a `Merger`: `add(bytes, { signal, timeoutMs })` copies one input (its buffer is not kept) and resolves to `{ id, pages, padded }`; `remove(id)` takes an input out again, after which the file is byte for byte the one a merger that never had it writes (its pages and the objects no other input uses are gone; PDF/A-2b and `/Lang` are decided again from the inputs present); `size` is the exact length of the file now, kept up to date by each add and remove; `pages` counts its pages; and `finish()` resolves to the same `{ bytes, pdfa, report }` as `merge`. An add that is refused, stopped or past a limit leaves the merger as it was; `MergeLimits` count the inputs present; one call runs at a time and none after `finish` (`INVALID_ARGUMENT`). A merger with one input writes it as a merged file: only `merge` gives a single input back unchanged. New exported value `defaultMergeLimits`, a frozen object with those defaults; new exported types: `MergeOptions`, `MergeResult`, `MergeReport`, `MergeInputReport`, `MergeDrop`, `MergeDropKind`, `MergeDropReason`, `MergeClaim`, `MergePdfaReason`, `MergeLimits`, `Merger`; `PdfToolsErrorCode` gains `'NOT_MERGEABLE'`, and `PdfToolsErrorDetails` gains `input` and `key`. Code that switches over every `PdfToolsErrorCode`, for example with a TypeScript exhaustiveness check, needs a case for the new member `'NOT_MERGEABLE'`: only `merge`, `createMerger` and a merger's calls reject with it, and `open`, `inspect`, `readPageImage` and the methods of an opened document never do. `open`, `inspect`, `readPageImage` and what they return are unchanged.

## 0.3.2

### Patch Changes

- e2a4132: Some loops over large inputs now give way to other work and stay under the time limit and an abort: the scan for object headers, the check of integers written directly in dictionaries, and the search in the PDF/A conformance claim of an XMP packet. The results of `open()`, `inspect()`, `readMetadata()` and `readEmbeddedFiles()` are unchanged. General speed on ordinary files is unchanged or better.

## 0.3.1

### Patch Changes

- 9ccc422: Document the limits of `readPageImage` completely and exactly: the bounds on the matrix in force (a scale from 1/100,000 to 100,000, a move within ±100,000), which `cm` count for a stencil mask (those still in force when it is painted, not one a `Q` has closed), the filter names a mask may have, and what is not checked about a mask (its painted size and what its data paints). No change in behaviour.

## 0.3.0

### Minor Changes

- 55c0457: New function `readPageImage(bytes, options?)`. For a page that consists of exactly one JPEG image laid over the whole page (a scanned page), it resolves to a description of the image (size, components, colour space) and the image's stored bytes, without decoding them, and to the description of one stencil mask when the page has one. For any other page it resolves to `{ ok: false, reason }` with a fixed reason and, where there is more to say, a `detail`. It reads the file under the same limits, time limit and abort signal as `open`, refuses encrypted, linearized, repaired and multi-revision files, and works with files that use object streams and cross-reference streams. The call returns the page's image when the page has the accepted form, and that form is checked against pdf.js 6.5.438 and poppler 26.11.0 by a differential that reads every generated accepted file with both readers; no other reader is claimed. Every number of the form is held to a range both readers read alike: page boxes within ±14,400 pt with sides of 3 to 14,400 pt, a crop box inside the media box, `/Rotate` a multiple of 90 within ±360, `cm` only a scale and a move within ±100,000, and a stencil mask under the image's caps. Where a mask's data is read with a size of its own, that is the mask's size: a `/CCITTFaxDecode` mask has `/Columns` equal to its `/Width` (1,728 when absent) and `/Rows` absent or equal to its `/Height`, with `/EndOfLine` and `/EndOfBlock` at their defaults, and a `/JBIG2Decode` mask begins with a page information segment of its `/Width` and `/Height`; any other is refused. The colour space is named by the image dictionary alone: a page whose resources hold a `/ColorSpace` entry (where a default colour space could change what a device space means) is refused, and an ICC profile's dictionary holds only `/N`, `/Length`, `/Filter` (none or `/FlateDecode`) and an `/Alternate` that is the device space of as many components. A stencil mask is held to the same clip rule as the image: a mask painted under a clip that cuts any of it, or under a turned clip, is refused as `NOT_WHOLE_PAGE` with detail `'clip'`. Of a stencil mask this is all that is checked: its dictionary and the size its data says, that it is the only one and is painted after the image, that no clip cuts it (the image's rule; a clip whose rectangle has an out-of-range number is refused even when it holds the image or the mask), that it lies inside the crop box (what a reader shows: the crop box, else the media box), and that every `cm` it is painted under (also one undone later) is only a scale and a move within the bounds above, so a mask turned other than by a half turn, or skewed, is refused. Nothing else is: its place inside the page, its fill colour and its orientation (mirrored, or turned by a half turn) are neither checked nor reported, and each of these reads like a full upright black mask, so a page must not be rebuilt from the JPEG plus the mask. No existing function changes.

## 0.2.12

### Patch Changes

- 2f70fe4: The PDF/A claim in the XMP packet (`inspect().pdfa`) is now read in time linear in the size of the metadata, and it checks `timeoutMs` and the abort signal and gives the event loop a turn, at least every few milliseconds of work. Before, the time it took could grow faster than the size of the metadata, in one step that neither the time limit nor an abort could interrupt. Results are unchanged.

## 0.2.11

### Patch Changes

- 1e06e77: The general-purpose filters (ASCIIHex, ASCII85, RunLength, LZW and the TIFF and PNG predictors) now check `timeoutMs` and the abort signal, and give the event loop a turn, at least every few milliseconds of work in every decoder loop. Before, each decoded in one step of up to several hundred milliseconds on a file within the default limits. The time limit and an abort now take effect during decoding. Results are unchanged.
  
  After `abort()` runs, a call rejects with `ABORTED` and never resolves with data. Before, a call could resolve while an abort was pending when decoding was its last step. The event loop now gets one more turn before each call resolves; the time limit bounds the library's work, so a call whose work ended within it does not fail with `TIMEOUT` because of that turn.

## 0.2.10

### Patch Changes

- f676a61: The reader now gives the event loop a turn, and checks `timeoutMs` and the abort signal, inside its passes over all
  cross-reference entries: reading a cross-reference table, settling the entries in force, counting the definitions a
  later one replaces, and the checks of the entries behind `readEmbeddedFiles()`'s `complete`. On a file with a table of
  a few hundred thousand entries each of these passes held the event loop for tens of milliseconds at once; on a table of
  200 000 entries the longest wait falls from about 46 ms to about 12 ms. Results are unchanged.

## 0.2.9

### Patch Changes

- 097fb04: A stream may be an object stream whatever its `/Type`, so the reader looks at every candidate of its `/N` and
  `/First`, following a reference through every definition of the object it names. These walks are now counted with
  the other steps of reading object streams: the event loop gets its turns, `timeoutMs` is checked and an abort is
  seen. Files that held the event loop for seconds or ran past `timeoutMs` this way now end with `TIMEOUT` on time and
  can be aborted. Reading a member of an object stream also gives the event loop a turn between its value and the
  check of the rest of its slot. No result changes.

## 0.2.8

### Patch Changes

- 89527df: A member of an object stream is filed under its own number and again under the number of every compressed-object
  entry that names its stream and index. Each such copy now counts as a definition against `maxObjects`, the check
  for a copy already filed takes constant time, and the loop that files them checks `timeoutMs` and the abort signal
  and gives the event loop its turns. Before, the copies were counted against no limit and each was compared with
  every definition of its number: a small file with many object streams of one number and many entries naming them
  could hold the event loop for many seconds past `timeoutMs`, ignore an abort, or exhaust the heap and end the
  process.
  
  Files that file more copies than `maxObjects` allows are now refused with `LIMIT_EXCEEDED` (`maxObjects`) where the
  previous version crashed, timed out, inspected them, or refused them otherwise. A file within the limits that timed
  out only because of this loop may now be inspected. Every other file is read exactly as before.

## 0.2.7

### Patch Changes

- 8c0704d: An object holding a name written in more than 4,096 bytes after its `/`, or a number written in more than 4,096
  bytes, now counts as `unresolved` and marks the file `repaired`, where it was read without either before (in a
  trailer dictionary, as for a keyword over 128 bytes, the file is not marked `repaired`, and `complete` is `false`).
  Such a token is read without its decoded value, as a keyword over 128 bytes already was: a number has the value NaN
  and is never part of a reference; a name keeps its first 4,097 bytes as written, is never a dictionary key, so two
  long names that begin alike are never taken as one, and can appear as those bytes where a result gives a name as
  text (a media type, an `/AFRelationship`, a metadata field). No known real file comes near this length; the longest
  names seen are 36 bytes, the longest numbers 16.
  
  Long names, numbers and metadata strings no longer cost hundreds of MB. A name of 19 MB was built one character at a
  time: it held the event loop for about a second and took 790 MB to over 2 GB of memory, whatever the limits. Names
  up to 4,096 bytes are now decoded from a slice of the file, with the same values as before, and longer names and
  numbers are scanned with the time limit checked as they go: the same file now takes about 120 MB with the event loop
  held for under 150 ms, and an abort or `timeoutMs` takes effect during the scan. A literal string full of escapes
  that readers read differently no longer keeps the offset of each one (280 MB for a string of 19 MB; now about
  120 MB). Metadata text, in the information dictionary and in the XMP stream, is decoded without building a string
  one character at a time, and `readMetadata()` returns new objects that share the text instead of copying it: a title
  of 19 MB in PDFDocEncoding took about 890 MB and held the event loop for about a second when the file was opened and
  its metadata read; it now takes about 190 MB, with the event loop held for about 70 ms. Every other file is read
  exactly as before.

## 0.2.6

### Patch Changes

- 0a052bb: `open()` and `inspect()` now give the event loop its turns, see an abort, and end with `TIMEOUT` at `timeoutMs` while
  they read the trailers that stand as keywords in a file, also in comments. A file with many `trailer` keywords in
  comments before a long run of comment lines or whitespace held the event loop for the whole call, did not see an abort,
  and ended with `TIMEOUT` seconds after the limit. Such a file still spends the whole time limit, now with the event loop
  free and the `TIMEOUT` on time. A file whose trailers took longer than `timeoutMs` to read now ends with `TIMEOUT` at the
  limit, where before it ended later or, when the check happened not to fall in time, was read. Every other file is read
  exactly as before.

## 0.2.5

### Patch Changes

- ab639f7: Count the `xref`, `trailer` and `startxref` keywords and the ends of stream data that the scan keeps against
  `maxSections` and `maxObjects`.
  
  The scan keeps every `xref`, `trailer` and `startxref` that stands as a keyword, and every end of stream data
  (`endstream`, and `endsteam` or `endstrea` before SP, HT, CR or LF), anywhere in the file: also in stream data,
  strings, comments and names. Each of the three keywords is now counted on its own against `maxSections`, and the
  ends of stream data, the three spellings together, against `maxObjects`; none is added to what those limits
  counted before. A file with more than `maxSections` of one of the three keywords, or more than `maxObjects`
  ends of stream data, is refused with `LIMIT_EXCEEDED` (`details.limit: 'maxSections'` or `'maxObjects'`) where
  it was inspected before, which changes the result for such files.
  
  These are counted before anything else is read (after the `obj` keywords, the ends of stream data first, then
  `xref`, `trailer` and `startxref`), so a file over a count gets this error whatever else is wrong with it: where
  `open()` rejected it as `ENCRYPTED`, `WRONG_PASSWORD`, `DAMAGED` or `LIMIT_EXCEEDED` under another limit before,
  it now rejects it as `LIMIT_EXCEEDED` under `maxSections` or `maxObjects`. When several counts are over, the
  first in that order names the limit. Input without a PDF header stays `NOT_PDF`. A file with more
  cross-reference sections than `maxSections` is refused under `maxSections` as before; when its sections are
  tables, the message is now the one of the keyword count.
  
  A file within the counts is read exactly as before. A well-formed file has one end of stream data for each
  stream object and at most one of each keyword for each cross-reference section, so no such file reaches a count
  earlier than it reached the limits on objects and sections.
  
  The search for these keywords and ends no longer keeps the offset of every raw occurrence first: before, a file
  full of one of them within every limit could make `open()` take several hundred MB of memory.

## 0.2.4

### Patch Changes

- 306c4cf: Count the `obj` keywords looked at while scanning for object headers against `maxObjects`.
  
  The scan for object headers looks at every `obj` that stands as a keyword anywhere in the file, also in
  comments, strings and stream data. These keywords are now counted on their own against `maxObjects`, like the
  cross-reference entries: a file with more of them than `maxObjects` is refused with `LIMIT_EXCEEDED`
  (`details.limit: 'maxObjects'`) where it was inspected before, which changes the result for such files. The
  keywords are counted before anything else is read, so such a file gets this error whatever else is wrong with
  it: where `open()` rejected it as `ENCRYPTED`, `WRONG_PASSWORD` or `DAMAGED` before, it now rejects it as
  `LIMIT_EXCEEDED`. Input without a PDF header stays `NOT_PDF`.
  
  A file with at most that many `obj` keywords is read exactly as before. A well-formed file has about one
  keyword for each object written directly (objects inside object streams have none), so no such file reaches
  the limit earlier than it reached the limit on objects.
  
  Before, a file of `obj` keywords within every limit could make `open()` take more than 500 MB of memory; such a
  file is now refused at 130 to 170 MB as a rule (183 MB at most seen). Keywords written as object headers cost
  what object headers cost, as before. `SECURITY.md` has the measured figures, also for the keywords that are
  not counted yet.

## 0.2.3

### Patch Changes

- eee8f70: Report `structure.repaired: true` when the trailer dictionaries of a file disagree on `/Encrypt`, or on the file
  identifier (`/ID`) of an encrypted file: the trailer the last `startxref` leads to drops `/Encrypt`, sets it to
  `null`, or gives another one than another trailer (another object, or the same dictionary written directly
  instead of by reference), or, in an encrypted file, it drops `/ID` or gives another first identifier string
  than another trailer.
  
  Each trailer key is taken from the newest trailer that has it, so a file whose newest trailer drops `/Encrypt`
  is still decrypted with the handler an older trailer names, where a reader that takes the newest trailer as it
  is reads it as not encrypted. That reading does not change; the file is now marked. This changes what
  `inspect()` returns for such files, which were reported as not repaired since 0.1.0.
  
  Nothing else changes: `encrypted`, every count, `pages`, `readMetadata()` and `readEmbeddedFiles()`, including
  `complete` (already `false` for a file with `/Encrypt` in any trailer), are the same, and so are whether
  `open()` succeeds and its error code. Not marked: linearized encrypted files (where only the first-page trailer
  has `/Encrypt`), files whose older trailers leave out `/Encrypt` or `/ID`, an identifier written in another
  notation (upper- or lower-case hex, or a literal string), and plain files whose identifier changes or is
  dropped in an update.
  
  Also marked, by the same rule:
  
  - a file in which bytes that are not a trailer of any cross-reference section read as one with `/Encrypt`:
    every trailer dictionary the library reads counts, for example the text `trailer << /Encrypt ... >>` inside
    the data of a stream stored without a filter, in a file that is otherwise plain;
  - an encrypted file whose newest trailer gives a value too large to compare, even when it has a single
    trailer: a directly written `/Encrypt` of more than 256 values, nested more than 8 deep or with more than
    4,096 bytes of strings as written, or a first `/ID` string written in more than 4,096 bytes. An `/Encrypt`
    given by reference is compared by the reference, whatever the dictionary holds.

## 0.2.2

### Patch Changes

- 6f40a7e: `inspect()` now reports `structure.repaired: true` for a file with a compressed-object entry whose object stream the cross-reference chain does not give as a stream in use holding that object: the stream's number redefined by an incremental update as something else (a number, null, a dictionary, an object stream without that object), freed, listed as a compressed object, listed at an offset where no definition of it starts, or not listed at all. Before, such a file was reported as not repaired. This changes what `inspect()` returns for such files, as released since 0.1.0. The objects are still read from the object stream that holds them, as before, so the active-content counts, `pages`, `readMetadata()` and the files `readEmbeddedFiles()` lists are unchanged. `readEmbeddedFiles().complete`, already `false` for every repaired file, is now `false` for these files too: it was `true` before for a file whose object stream has no cross-reference entry at all. Well-formed files are unaffected.

## 0.2.1

### Patch Changes

- d45672b: `readEmbeddedFiles()` now reports `complete: true` for a file whose embedded files an incremental update attached by rewriting only the catalog, as some invoice toolkits save a document and then add its invoice: up to 8 definitions of the catalog, the one in force listed by the cross-reference chain and last in the file, every older one a plain dictionary listed at its exact offset by an earlier section, under the same generation, without any `/Names` or `/AF` key, and with the same keys and equal values as the one in force apart from `/Names`, `/AF` and `/Metadata` (at most 4 096 values and 65 536 bytes of strings compared), in a file whose every cross-reference section is a table and whose trailer dictionaries have no `/XRefStm` (a file written with cross-reference streams keeps the report not complete). Every other rule of `complete` is unchanged: an older catalog with `/Names` or `/AF`, an update that changes any other key of the catalog, and an update that rewrites any other object the description reads keep the report not complete. `files`, `inspect()`, `readMetadata()` and the errors are unchanged.

## 0.2.0

### Minor Changes

- c9ac9dc: `readEmbeddedFiles()` describes each embedded file of the document (name, media type, relationship, decoded size, whether the attachment list and the catalog's `/AF` list it, and for an XML file a strict well-formedness check without DTD and its root element) and says whether that description is `complete`: for a plain file written in one form throughout (not encrypted, `%PDF-` at byte 0, an exact ending after the last `startxref`, embedded files uncompressed or Flate without parameters, and every definition in the file, read or not, in syntax every reader reads alike), the files counted by `inspect()`, every one, each read only one way by every reader that follows the file's structure (`complete` is one-directional and covers the container and the attachments only: no reader shows an embedded file, a file name or file bytes the report lacks or reports differently; a reader may still show fewer files or none, fail to open the file, or warn on an unusual file; pages, forms, the outline, other name trees, annotations other than file attachments, fonts, page content and linearization data are not covered, and every file attachment annotation must give a file the name tree lists) (encrypted files, and signed or incrementally updated files that rewrite what the description reads, are not complete). `readMetadata()` gains `eInvoice`, the Factur-X or ZUGFeRD e-invoice the XMP metadata declares, read as RDF gives it to the document. The type of the XML check is exported as `XmlCheck`. `inspect()` and the rest of `readMetadata()` are unchanged. `complete` also stays within what each reader reads in full: at most 1 000 name-tree entries, file specifications of at most 100 entries, names of at most 127 bytes, names, keys, `/Limits` strings and dates of at most 4 096 bytes, `/Params` dates with every field in range, and, under raised limits, pypdf's limits on entries and stream sizes. A string, dictionary or array used many times by reference is read once, so opening such a file costs in proportion to the file, not to the number of uses: about 1.0 to 2.1 times as long as in 0.1.0 on the files measured.

## 0.1.0

### Minor Changes

- 9aed25c: First release: `open()` and `inspect()` read a PDF under limits (bytes, pages, objects, values, decompressed bytes, nesting, time, abort signal) and report its pages, version, encryption, declared PDF/A conformance, structure and metadata fields, and count its active content (JavaScript, launch, URI, submit-form, import-data, go-to-remote and go-to-embedded actions, embedded files, XFA, rich media, 3D, media, open actions and additional actions) in every object of every revision, object streams and encrypted files included. `readMetadata()` returns the metadata text. Every failure is a `PdfToolsError` with a code.
