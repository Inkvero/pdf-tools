# Security policy

## Reporting a vulnerability

**Please do not report security problems in public issues, discussions or pull requests.**

Report them privately through GitHub: go to the repository's [Security tab](https://github.com/Inkvero/pdf-tools/security) and choose **Report a vulnerability** ([direct link](https://github.com/Inkvero/pdf-tools/security/advisories/new)). This opens a private security advisory that only the maintainers can see.

Please include:

- the package version, or the commit;
- the Node.js version and operating system;
- what an attacker can achieve, and the steps to reproduce it;
- if possible, a minimal file that demonstrates the problem (made by you, or one you are allowed to share), or code that makes one.

A file that contains active content which this library does not count, or that makes it run past its limits, is a security problem: please report it this way.

We will acknowledge the report within a few working days, keep you informed while we investigate, and credit you in the advisory once a fix is released, unless you prefer not to be named.

## Threat model

The library is meant to run on a server, on files uploaded by anyone. It assumes that every byte of the input is chosen by an attacker who knows how it works.

**The principle: nothing reachable is skipped silently, and every candidate counts.** Readers can disagree about which definition an object number means: by cross-reference offset, by the number in an object header, by position in an object stream, by file order, by revision. For detection the library considers all candidate definitions, and a kind counts if any candidate makes it active; structure reports (page count, metadata) use the one in force. What cannot be followed is never passed over:

- every object definition is collected: from the sequence of objects, at every cross-reference offset, at every object header anywhere in the file (also inside stream data or strings), and from every object stream;
- a member of an object stream is filed under the number its header gives and under the number of every compressed-object entry that names its position; an entry that leads to another object files that object under the entry's number too;
- a compressed-object entry whose object stream or index cannot be read is `DAMAGED`; so is an object stream or cross-reference stream that cannot be decoded, an object header that is not a valid object number, an object found only by the header scan that cannot be parsed, and a file without a catalog;
- an object that pdf.js gives up on counts as `unresolved` (an active kind) whether or not anything refers to it, since a more tolerant reader may read it and reach it through its own table; what could be read of it is inspected. The only exception is a header followed by nothing, which provably holds nothing;
- a trailer `/Encrypt` naming an object defined nowhere: the file is read as not encrypted, as pdf.js reads it, and the reference counts as `unresolved`;
- a reference in an action position to an object defined nowhere counts as `unresolved`; elsewhere it is null, as ISO 32000 §7.3.10 says, since deletions by editing tools leave such references in valid files;
- trailers (of tables and cross-reference streams, and those found by scanning) are sources of references like objects: a `/Root`, `/Encrypt`, `/Prev` or `/XRefStm` that leads nowhere, loops or leads to an object that cannot be read counts as `unresolved` (a missing `/Info` does not: it only holds metadata text, which no reader acts on); a `/Root` naming an object that cannot be read is never replaced by another catalog, and detection does not depend on which catalog is in force, since every definition is inspected;
- a stream after a dictionary that is not an object's top-level value (nested in a dictionary or array) counts as `unresolved` always, and is read every way readers read it (pdf.js's extent for each candidate length, qpdf's reading in which the dictionary ends in the data, and the first `endstream`); a referenced `/Length` is resolved through every candidate definition, after the whole file is known;
- a stream whose role is ambiguous is read in every role it could have: as an object stream when its type says so, when a compressed-object entry points into it, or when it has `/N` and `/First` (even if it is typed `/XRef`); as a cross-reference stream when its type says so, when it has `/W`, or when a section offset leads to it (even without `/Type`); and with a `/Length` given by reference, both as long as that length says and as far as `endstream`;
- damage readers tolerate (a wrong `startxref`, shifted offsets, entries that lead nowhere, a cut-off last object, a mail header before the file, garbage after it) is tolerated: the file is read from the collected definitions, which are a superset of what a reader that rebuilds its cross-reference finds, and marked `repaired`.

Structural values (`/N`, `/First`, `/Length`, `/W`, `/Index`, `/Size`, `/Filter`, `/DecodeParms`, `/Prev`, `/XRefStm`) are resolved through references before anything is decided from them; an object stream is read with `/N` and `/First` as each candidate definition gives them, and `/Prev` and `/XRefStm` are followed for each candidate offset.

**What it protects against.**

- *Running out of time or memory.* The input size is checked before parsing. Every value parsed (in total and per object), every object definition, every cross-reference entry of all sections together, and every cross-reference section is counted; nothing is allocated from a count the file declares (`/Size`, `/Index`, `/N`, `/Count`); nesting is limited; every decompression is capped (zlib with `maxOutputLength`, and the same caps for LZW, ASCIIHex, ASCII85 and RunLength) per stream and in total. The time limit is checked inside every loop whose length the input controls, also while a long string is scanned; the work gives the event loop a turn every few milliseconds, so an abort takes effect at the next turn. What a reference leads to is worked out once per object, so detection is linear in the size of the file. Only object streams, cross-reference streams and the XMP metadata stream are ever decompressed. Reference chains, page-tree loops and cross-reference loops are detected.
- *Memory kept between files.* The parser keeps nothing in global state (pdf-lib's parser, by contrast, keeps every name and reference it parses in pools that never shrink); a test checks that inspecting files full of distinct names keeps nothing.
- *Active content that hides.* Detection looks at parsed objects only, never at raw bytes, and at every object definition the file holds: every revision (replaced objects included), every object stream (also those without `/Type /ObjStm` that a cross-reference entry points into, as some readers accept), every definition at a cross-reference offset and every object header anywhere in the file (also inside another object's stream data or a string). Object headers are read forwards as the union of what pdf.js, qpdf, Poppler and Ghostscript accept ([docs/syntax.md](docs/syntax.md#object-headers)): numbers split as pdf.js's lexer splits them, of any length (`5 0obj`, `+4+0 obj`, `0000…5 0 obj`), with whitespace (vertical tab included) and comments between the tokens; the scan anywhere in the file reads every number a header may define (a digit in a comment between its tokens may be taken by one reader and skipped by another: each reading becomes a candidate definition, and a header with more than one reading, or with a `%` among its lines, counts as `unresolved`), and every other `obj` keyword counts as `unresolved` when any reading of the bytes before it puts it after a number, with whitespace and comments between them and a comment allowed to start at any `%` (also one inside a string earlier on the line), or when it lies in skipped bytes; so does an in-use cross-reference entry whose object is defined nowhere. Names are compared after their `#xx` escapes are decoded; references are followed through every candidate definition of the object; repeated keys are all looked at. With the password, encrypted files are decrypted before their object streams are read.
- *Leaks of file content.* The inspection and every error carry counts, flags, offsets and fixed words only, never a script, a URI, a file name or a metadata value. `readMetadata()` returns metadata text and `readEmbeddedFiles()` file names and media types, and only when they are called.
- *Descriptions that another reader would contradict.* `readEmbeddedFiles()` describes the embedded files of the document in force, and its `complete` flag says whether every other reader is bound to see the same: it is `false` whenever the files described are not exactly the files detection counted, anything is `unresolved`, the file needed repair, or any object or key read on the way could be read another way (another definition in any revision or hidden in the file, a definition the cross-reference chain does not lead to, a second reading of its syntax that differs, a repeated key, `/F` and `/UF` naming the file differently, a platform-specific name, two file specifications for one stream, a name-tree key that is not the file name, a stream `/Length` that does not match its data). The full list is in [docs/api.md](docs/api.md#embeddedfiles). Embedded files are decoded to measure them, under `maxStreamBytes` and `maxInflateBytes`; a file over them or damaged has no size, never fails the call, and stops the decoding of further files, so that the work a failing decoder does before the budget stops it cannot add up.
- *Silent failure.* Anything that cannot be read within the limits is an error (`DAMAGED`, `LIMIT_EXCEEDED`, `TIMEOUT`...), never an empty report. A caller that refuses on any error and on any active count fails closed.

Nothing in a file is executed, no file or network access happens, and nothing is written.

**How a file is read, and whose code does it.** All of it is this library's own code, with no runtime dependencies: the parser for values, the reading of the file structure (header, the sequence of objects, cross-reference tables and streams and their `/Prev` chain, the scan for object headers, object streams), stream decoding, decryption (the standard security handler, revisions 2 to 6, adapted from the Inkvero PDF editor), the page tree, metadata and the detection. The value parser follows pdf.js's tokenizing and parsing rules, so that odd syntax is read as that widely used reader reads it; where pdf.js and qpdf differ in a way that changes what a dictionary holds, the object is read both ways and both readings are inspected; where pdf.js gives up on an object, as much of it as can be read is inspected and the object counts as `unresolved`. [docs/syntax.md](docs/syntax.md) lists every case.

**What the tests compare against.** The tests make every file in code. Where qpdf, Poppler's `pdfinfo` and pdf.js are available (they are required in CI), they read the same generated files: page counts must agree with all three; the active-content counts must equal the counts computed by the same rules over every object that `qpdf --json` lists; where an incremental update replaces an action, the counts must be at least qpdf's (qpdf shows only the objects in force) and higher for the replaced kind; whatever pdf.js finds as attachments or JavaScript must be counted. qpdf also writes the linearised, object-stream and encrypted (RC4 and AES) test files. A seeded mutation fuzz checks that every mutated file ends in a result or a `PdfToolsError` within the time limit; that an action object written into a file anywhere is counted whenever the file is still read; that a reference written into the catalog to a missing object counts as unresolved; that upload damage (wrong `startxref`, inserted bytes, a cut tail, a mail header, trailing garbage) never loses a count without counting `unresolved`; and, for object-stream members whose header number differs from their entry, that the member counts under the entry's number.

**Known limits.**

- *It is not a renderer and not a validator.* It never decodes page contents, images or fonts, so a malformed image or font made to attack a viewer's decoder is not found. It does not validate PDF/A or signatures.
- *Embedded files are counted and described, not opened.* Their data is decoded only to measure its size. A PDF inside a PDF is not inspected.
- *`complete` promises one reading, not a harmless file.* It says that the description of the embedded files is the one every reader following the file's structure arrives at; it says nothing about what the files contain. It is conservative: a document signed or edited by an incremental update that rewrites the catalog or a file specification is not complete. Readers that ignore the cross-reference chain and the name tree (for example a tool that lists every embedded file stream in the file) see what `inspect().active.embeddedFile` counts, which `complete` requires to match. The e-invoice declaration (`readMetadata().eInvoice`) is read from the XMP packet of the document in force with a small tokenizer, not a full XML parser; it is `null` when the packet does not say one thing for sure, and it is not part of `complete`.
- *Parser differences remain possible, in two narrow places.* Odd syntax is read as pdf.js reads it, both ways where pdf.js and qpdf differ, and an object pdf.js gives up on counts as `unresolved`. A header with comments between its tokens is read forwards (in the sequence of objects and at cross-reference offsets); wherever it stands, every number it may define is a candidate and it counts as `unresolved` ([docs/syntax.md](docs/syntax.md#object-headers)). What remains: a value that two parsers both accept but read differently.
- *Spelled-out headers in uncompressed text count as unresolved.* A document whose visible text contains an object header spelled out (`1 0 obj`), stored uncompressed, is reported as `unresolved`. On 238 files (the 98 of the next item, with such text planted in every generated document, and qpdf's `--qdf` and uncompressed rewrites of 70 of them) this was the only cause of an `unresolved` count in an undamaged file (18 of 238, all rewrites; no header had more than one reading). The same 18, and nothing else, account for every count in the damage classes of the rewrites, except the cut-off tail, where the cut last object (often the cross-reference stream) is unreadable in 97 more; pdf.js opens none of those 115; in compressed data the measured rate is about 3·10⁻⁴ false counts per MB.
- *Cut-off files are refused or count as unresolved.* On 98 files (output of Typst including PDF/A, macOS Quartz, LibreOffice, Ghostscript including PDF/A, pdf-lib, qpdf's rewrites of them: linearised, with object streams, encrypted with an empty user password; and a few dozen real-world documents), none was refused or counted anything as unresolved undamaged, nor with a wrong `startxref` (3 late, 2 early, past the end), 18 bytes inserted after the first object, a mail header, garbage after the end, or with the Info dictionary, a font, the outlines, the metadata, the structure tree or an annotation appearance deleted. With the last 1 % cut off, 19 of 98 were refused (no catalog left, or an object stream cut) and 34 counted the cut object as unresolved; of those 53, pdf.js opened 5.
- *Time and memory have a floor.* Under the default limits the worst of the hostile test files took 0.9 s and about 450 MB more memory (peak of two inspections in one process) before a limit stopped it, the longest step (scanning a 19 MB string) kept the event loop for 130 ms, and an abort took effect at most 40 ms late (see below). Run inspections in a child process with its own heap limit for hard isolation ([docs/server.md](docs/server.md)); a worker thread with `resourceLimits` keeps the main thread free but, as measured there, does not reliably contain memory exhaustion.
- *Counts are not verdicts.* A `uri` count is often an ordinary link; a `javascript` count may be harmless. A file with no active content can still be unpleasant to read.
- *Certificate-encrypted files are not read* (`UNSUPPORTED_SECURITY`).

## Measured worst cases

The hostile files of `test/support/reproducers.ts`, each inspected under the default limits in a fresh Node 26 process on an Apple-silicon laptop. Node itself starts at about 50 MB; "start" is the resident memory after the test file was made in the same process, so the difference to the peak is what the inspection took. "Longest gap" is the longest time the event loop did not run.

| File | Size | Time | Longest gap | Abort at 200 ms took effect | Peak RSS (start), over two runs | Result |
| --- | --- | --- | --- | --- | --- | --- |
| many cross-reference streams with large /Index | 0.0 MB | 4 ms | 0 ms | done before | 102 MB (99) | `LIMIT_EXCEEDED` maxObjects |
| many definitions of one object, referred to many times | 0.7 MB | 101 ms | 17 ms | done before | 193 MB (104) | inspected |
| one array of 4.9 million empty dictionaries | 19.6 MB | 82 ms | 62 ms | done before | 198 MB (155) | `LIMIT_EXCEEDED` maxObjectValues |
| stream data full of headers that open unterminated strings | 19.0 MB | 1008 ms | 96 ms | 0 ms | 513 MB (153) | `LIMIT_EXCEEDED` maxObjects |
| stream data full of headers that open strings closed only at the end | 9.9 MB | 608 ms | 57 ms | 0 ms | 409 MB (127) | `LIMIT_EXCEEDED` maxObjects |
| stream data full of headers that open hex strings closed only at the end | 18.0 MB | 1006 ms | 86 ms | 0 ms | 428 MB (149) | `LIMIT_EXCEEDED` maxObjects |
| twenty objects of 99 000 empty dictionaries | 7.9 MB | 380 ms | 42 ms | 0 ms | 467 MB (129) | inspected |
| object streams decompressing to 100 MB of spaces | 0.1 MB | 358 ms | 87 ms | 0 ms | 215 MB (120) | `LIMIT_EXCEEDED` maxInflateBytes |
| a /Prev chain of 300 000 empty tables | 14.8 MB | 181 ms | 52 ms | done before | 321 MB (195) | `LIMIT_EXCEEDED` maxSections |
| 20 000 cross-reference streams found one through another | 4.8 MB | 319 ms | 16 ms | 0 ms | 279 MB (139) | `LIMIT_EXCEEDED` maxSections |
| 124 000 one-object object streams | 11.8 MB | 1041 ms | 67 ms | 0 ms | 507 MB (164) | inspected |
| one comment of 19 MB | 19.0 MB | 193 ms | 32 ms | done before | 192 MB (153) | inspected |
| a string of 19 MB of nested parentheses | 19.0 MB | 202 ms | 136 ms | done before | 386 MB (153) | inspected |
| 600 definitions behind one /EF, each to 90 000 entries | 1.3 MB | 102 ms | 46 ms | done before | 208 MB (114) | inspected |
| an array of 400 000 comments ended by CR only | 0.8 MB | 11 ms | 10 ms | done before | 104 MB (99) | inspected |
| 400 000 comments ended by CR only between objects | 0.8 MB | 15 ms | 10 ms | done before | 104 MB (97) | inspected |
| 300 000 headers with CR-only comments between their tokens | 3.0 MB | 371 ms | 12 ms | 0 ms | 277 MB (100) | `LIMIT_EXCEEDED` maxObjects |
| a cross-reference table of 200 000 entries with CR-only comments between them | 4.2 MB | 64 ms | 37 ms | done before | 202 MB (111) | inspected |
| 500 000 nested dictionaries followed by stream without an end of line | 5.5 MB | 67 ms | 28 ms | done before | 165 MB (115) | `LIMIT_EXCEEDED` maxObjectValues |
| 20 000 objects with nested streams and a four-way /Length | 3.6 MB | 236 ms | 21 ms | 0 ms | 295 MB (111) | `LIMIT_EXCEEDED` maxValues |
| a stream with /Length by reference and 2 million 'endstrea ' in the file | 18.9 MB | 365 ms | 60 ms | 0 ms | 322 MB (153) | inspected |
| a comment line, then 4.75 million ' obj' | 19.0 MB | 957 ms | 116 ms | 0 ms | 566 MB (153) | inspected |
| 1.9 million short comment lines, each followed by 'obj' | 13.3 MB | 501 ms | 56 ms | 0 ms | 309 MB (137) | inspected |
| 3.8 million '%obj' lines ended by CR | 19.0 MB | 767 ms | 91 ms | 0 ms | 455 MB (153) | inspected |
| a number, 9.5 million '%' lines, then obj | 19.0 MB | 273 ms | 105 ms | 0 ms | 178 MB (153) | inspected, unresolved 1 |
| 1.2 million '(%) 7 %c' lines, each followed by '0 obj' | 18.0 MB | 724 ms | 35 ms | 0 ms | 456 MB (150) | `LIMIT_EXCEEDED` maxObjects |
| 2.4 million '1 %2' lines, each followed by '0 obj' | 17.6 MB | 293 ms | 44 ms | 0 ms | 323 MB (149) | `LIMIT_EXCEEDED` maxObjects |
| digits, % and obj soup | 18.0 MB | 547 ms | 19 ms | 0 ms | 661 MB (542) | `DAMAGED` an object header has no valid object number |
| 800 000 tiny objects | 19.9 MB | 803 ms | 69 ms | 0 ms | 415 MB (258) | `LIMIT_EXCEEDED` maxObjects |
| 60 embedded files, each decompressing to 10 MB (`open`, then `readEmbeddedFiles`) | 0.6 MB | 41 ms | 10 ms | done before | 263 MB (93) | inspected; 10 files sized, then maxInflateBytes reached |
| 200 embedded files, each decompressing past 20 MB (`open`, then `readEmbeddedFiles`) | 5.9 MB | 59 ms | 30 ms | done before | 142 MB (103) | inspected; no file sized, decoding stops after the first |

Each file was inspected twice in one fresh process (once to measure time and the longest event-loop gap, once with an abort fired at 200 ms), so the peak includes both runs; the largest is about 570 MB (the soup file starts at 540 MB, the memory of making it). The longest step is scanning a 19 MB string (about 140 ms); the slowest file took 1.05 s; an abort took effect at most 4 ms after it fired, and `timeoutMs: 300` ended every file by 340 ms. [docs/server.md](docs/server.md) explains why a child process is the setup that contains memory exhaustion. Lower `maxValues` and `maxObjects` to lower these. Every search over the input inside a loop (the end of a comment, the start of stream data, `endstream`, headers, keywords, trailers, hex strings, strings) reads no further than what it consumes or uses a list built once, so the work is linear in the size of the file. The budget tests require each of these files to end within 3 s and to settle within 300 ms of an abort fired at 200 ms.

## Supported versions

Until 1.0, security fixes go into the latest published version only. After 1.0, the latest minor release of the current major version receives security fixes.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |
