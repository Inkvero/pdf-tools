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

**The principle: nothing reachable is skipped silently.** What the library cannot follow or read makes the file `DAMAGED`; it is never passed over. In particular:

- every object definition found (in the sequence of objects, at a cross-reference offset, by the scan for object headers) must parse;
- every in-use cross-reference entry must lead to a definition of its object, and every compressed-object entry to an object read from its object stream at its index;
- the last `startxref`, every `/Prev` and every `/XRefStm` must lead to a cross-reference table or stream, which is read whatever its `/Type`;
- every reference reachable from the trailer (catalog, pages, annotations, fields, names, actions, outlines, metadata, the structural values of streams) must lead to an object that is defined somewhere in the file;
- a stream whose role is ambiguous is read in every role it could have: as an object stream when its type says so, when a compressed-object entry points into it, or when it has `/N` and `/First` (even if it is typed `/XRef`); as a cross-reference stream when its type says so, when it has `/W`, or when a section offset leads to it (even without `/Type`); and with a `/Length` given by reference, both as long as that length says and as far as `endstream`.

Structural values (`/N`, `/First`, `/Length`, `/W`, `/Index`, `/Size`, `/Filter`, `/DecodeParms`, `/Prev`, `/XRefStm`) are resolved through references before anything is decided from them.

**What it protects against.**

- *Running out of time or memory.* The input size is checked before parsing. Every value parsed (in total and per object), every object definition, every cross-reference entry of all sections together, and every cross-reference section is counted; nothing is allocated from a count the file declares (`/Size`, `/Index`, `/N`, `/Count`); nesting is limited; every decompression is capped (zlib with `maxOutputLength`, and the same caps for LZW, ASCIIHex, ASCII85 and RunLength) per stream and in total. The time limit is checked inside every loop whose length the input controls, also while a long string is scanned; the work gives the event loop a turn every few milliseconds, so an abort takes effect at the next turn. What a reference leads to is worked out once per object, so detection is linear in the size of the file. Only object streams, cross-reference streams and the XMP metadata stream are ever decompressed. Reference chains, page-tree loops and cross-reference loops are detected.
- *Memory kept between files.* pdf-lib keeps every name and reference it parses in global pools that never shrink. The parser here does not use them (a test checks that inspecting files full of distinct names keeps nothing).
- *Active content that hides.* Detection looks at parsed objects only, never at raw bytes, and at every object definition the file holds: every revision (replaced objects included), every object stream (also those without `/Type /ObjStm` that a cross-reference entry points into, as some readers accept), every definition at a cross-reference offset and every object header anywhere in the file (also inside another object's stream data or a string). Object headers are read as number tokens, as other readers read them (`+4 0 obj`, `4.0 0 obj`, `00000000004 0 obj`, `4 000000 obj`, `4 -0 obj`, any whitespace including vertical tab, and comments). Every definition found must parse, and every in-use cross-reference entry must lead to a definition of its object, or the file is `DAMAGED`. Names are compared after their `#xx` escapes are decoded; references are followed through every version of the object; repeated keys are all looked at. With the password, encrypted files are decrypted before their object streams are read.
- *Leaks of file content.* The inspection and every error carry counts, flags, offsets and fixed words only, never a script, a URI, a file name or a metadata value. `readMetadata()` returns metadata text, and only when it is called.
- *Silent failure.* Anything that cannot be read within the limits is an error (`DAMAGED`, `LIMIT_EXCEEDED`, `TIMEOUT`...), never an empty report. A caller that refuses on any error and on any active count fails closed.

Nothing in a file is executed, no file or network access happens, and nothing is written.

**How a file is read, and whose code does it.** Values (numbers, strings, names, arrays, dictionaries, and where each stream's data ends) are parsed by pdf-lib 1.17.1's object parser, with some of its methods replaced on each parser instance to add the counting, the nesting limit, the name decoding (pdf-lib decodes upper-case hex escapes only), duplicate keys and the removal of global state. Literal and hex strings are scanned by this library (pdf-lib builds them a character at a time, which for long strings takes much memory) and decoded by pdf-lib only when their text is needed; stream data is a view of the input. What pdf-lib still does: the dispatch on the first byte of a value, `true`, `false` and `null`, whitespace and comments between tokens, the decoding of string escapes, and where a stream's data ends (its /Length checked against `endstream`). Everything above the values is this library's own: finding the header, reading the file object by object, cross-reference tables and streams and their `/Prev` chain, the scan for object headers, object streams, stream decoding, decryption (the standard security handler, revisions 2 to 6), the page tree, metadata, and the detection itself.

**What the tests compare against.** The tests make every file in code. Where qpdf, Poppler's `pdfinfo` and pdf.js are available (they are required in CI), they read the same generated files: page counts must agree with all three; the active-content counts must equal the counts computed by the same rules over every object that `qpdf --json` lists; where an incremental update replaces an action, the counts must be at least qpdf's (qpdf shows only the objects in force) and higher for the replaced kind; whatever pdf.js finds as attachments or JavaScript must be counted. qpdf also writes the linearised, object-stream and encrypted (RC4 and AES) test files. A seeded mutation fuzz checks that every mutated file ends in a result or a `PdfToolsError` within the time limit, and that an action object written into a file anywhere is counted whenever the file is still read.

**Known limits.**

- *It is not a renderer and not a validator.* It never decodes page contents, images or fonts, so a malformed image or font made to attack a viewer's decoder is not found. It does not validate PDF/A or signatures.
- *Embedded files are counted, not opened.* A PDF inside a PDF is not inspected.
- *Parser differences remain possible, in two narrow places.* Every object definition this library finds (in the sequence of objects, at a cross-reference offset, or by the header scan) must parse, or the file is `DAMAGED`; so a reader that tolerates syntax pdf-lib refuses cannot see an object that this library passes over. What remains: an object that another reader finds by a route this library does not take (for example a header with a comment between its tokens that no cross-reference entry points to: the header scan reads headers with whitespace only), and a value that two parsers both accept but read differently. A future version replaces pdf-lib's parser with its own.
- *Strictness costs some real files.* A file with a broken object anywhere, a cross-reference entry or section offset that leads nowhere, or a reference to an object that does not exist is refused even where a viewer would show it. On the files tried (output of Typst including PDF/A, macOS Quartz, LibreOffice, Ghostscript including PDF/A, pdf-lib, and qpdf's rewrites of them: linearised, with object streams, and encrypted with an empty user password; and a few dozen real-world documents) none was refused and none had a reference to a missing object.
- *Time and memory have a floor.* Under the default limits a crafted file can still cost up to about two seconds and about 300 MB more memory before a limit stops it, and one step (scanning a 19 MB string) keeps the event loop for about 120 ms (see below). Run inspections in a worker thread with `resourceLimits` ([docs/server.md](docs/server.md)).
- *Counts are not verdicts.* A `uri` count is often an ordinary link; a `javascript` count may be harmless. A file with no active content can still be unpleasant to read.
- *Certificate-encrypted files are not read* (`UNSUPPORTED_SECURITY`).

## Measured worst cases

The hostile files of `test/support/reproducers.ts`, each inspected under the default limits in a fresh Node 26 process on an Apple-silicon laptop. Node itself starts at about 50 MB; "start" is the resident memory after the test file was made in the same process, so the difference to the peak is what the inspection took. "Longest gap" is the longest time the event loop did not run.

| File | Size | Time | Longest gap | Peak RSS (start) | Result |
| --- | --- | --- | --- | --- | --- |
| 40 cross-reference streams, `/Index [0 499000]` each | 26 KB | 3 ms | 0 ms | 115 MB (115) | `LIMIT_EXCEEDED` maxObjects |
| 20 000 definitions of one object, 20 000 references to it | 0.7 MB | 77 ms | 21 ms | 160 MB (118) | inspected |
| one array of 4.9 million empty dictionaries | 19.6 MB | 37 ms | 0 ms | 193 MB (171) | `LIMIT_EXCEEDED` maxObjectValues |
| 1.9 million headers opening unterminated strings | 19.0 MB | 307 ms | 14 ms | 308 MB (172) | `DAMAGED` |
| 0.9 million headers opening strings closed at the end | 9.9 MB | 456 ms | 46 ms | 368 MB (144) | `LIMIT_EXCEEDED` maxObjects |
| 1.8 million headers opening hex strings closed at the end | 18.0 MB | 532 ms | 34 ms | 340 MB (168) | `LIMIT_EXCEEDED` maxObjects |
| 20 objects of 99 000 empty dictionaries (just under maxValues) | 7.9 MB | 1.5 s | 87 ms | 423 MB (130) | inspected |
| object streams decompressing to 100 MB | 0.1 MB | 24 ms | 13 ms | 223 MB (136) | `LIMIT_EXCEEDED` maxInflateBytes |
| a `/Prev` chain of 300 000 empty tables | 14.8 MB | 104 ms | 12 ms | 245 MB (212) | `LIMIT_EXCEEDED` maxSections |
| 20 000 cross-reference streams, each found through the one before | 4.8 MB | 220 ms | 11 ms | 250 MB (144) | `LIMIT_EXCEEDED` maxSections |
| 124 000 object streams of one object each | 11.8 MB | 687 ms | 44 ms | 420 MB (165) | inspected |
| one comment of 19 MB | 19.0 MB | 164 ms | 11 ms | 171 MB (170) | inspected |
| a string of 19 MB of nested parentheses | 19.0 MB | 123 ms | 120 ms | 407 MB (171) | inspected |
| 800 000 tiny objects | 19.9 MB | 499 ms | 15 ms | 352 MB (258) | `LIMIT_EXCEEDED` maxObjects |

The largest growth is about 300 MB (2 million values within every limit), and the largest process peak about 430 MB. Inspecting three of these files one after another in worker threads with `maxOldGenerationSizeMb: 512`, as [docs/server.md](docs/server.md) shows, the whole process (main thread with the files, and the workers) peaked at about 700 MB. Lower `maxValues` and `maxObjects` to lower these. The budget tests require each of these files to end within 3 s and to settle within 300 ms of an abort fired at 200 ms.

## Supported versions

Until 1.0, security fixes go into the latest published version only. After 1.0, the latest minor release of the current major version receives security fixes.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |
