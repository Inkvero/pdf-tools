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
- a reference in an action position to an object defined nowhere, and a reference anywhere to an object that cannot be parsed, counts as `unresolved` (an active kind); a reference to an object defined nowhere in any other position is null, as ISO 32000 §7.3.10 says, since deletions by editing tools leave such references in valid files;
- a stream whose role is ambiguous is read in every role it could have: as an object stream when its type says so, when a compressed-object entry points into it, or when it has `/N` and `/First` (even if it is typed `/XRef`); as a cross-reference stream when its type says so, when it has `/W`, or when a section offset leads to it (even without `/Type`); and with a `/Length` given by reference, both as long as that length says and as far as `endstream`;
- damage readers tolerate (a wrong `startxref`, shifted offsets, entries that lead nowhere, a cut-off last object, a mail header before the file, garbage after it) is tolerated: the file is read from the collected definitions, which are a superset of what a reader that rebuilds its cross-reference finds, and marked `repaired`.

Structural values (`/N`, `/First`, `/Length`, `/W`, `/Index`, `/Size`, `/Filter`, `/DecodeParms`, `/Prev`, `/XRefStm`) are resolved through references before anything is decided from them.

**What it protects against.**

- *Running out of time or memory.* The input size is checked before parsing. Every value parsed (in total and per object), every object definition, every cross-reference entry of all sections together, and every cross-reference section is counted; nothing is allocated from a count the file declares (`/Size`, `/Index`, `/N`, `/Count`); nesting is limited; every decompression is capped (zlib with `maxOutputLength`, and the same caps for LZW, ASCIIHex, ASCII85 and RunLength) per stream and in total. The time limit is checked inside every loop whose length the input controls, also while a long string is scanned; the work gives the event loop a turn every few milliseconds, so an abort takes effect at the next turn. What a reference leads to is worked out once per object, so detection is linear in the size of the file. Only object streams, cross-reference streams and the XMP metadata stream are ever decompressed. Reference chains, page-tree loops and cross-reference loops are detected.
- *Memory kept between files.* pdf-lib keeps every name and reference it parses in global pools that never shrink. The parser here does not use them (a test checks that inspecting files full of distinct names keeps nothing).
- *Active content that hides.* Detection looks at parsed objects only, never at raw bytes, and at every object definition the file holds: every revision (replaced objects included), every object stream (also those without `/Type /ObjStm` that a cross-reference entry points into, as some readers accept), every definition at a cross-reference offset and every object header anywhere in the file (also inside another object's stream data or a string). Object headers are read as number tokens, as other readers read them (`+4 0 obj`, `4.0 0 obj`, `00000000004 0 obj`, `4 000000 obj`, `4 -0 obj`, any whitespace including vertical tab, and comments). Names are compared after their `#xx` escapes are decoded; references are followed through every candidate definition of the object; repeated keys are all looked at. With the password, encrypted files are decrypted before their object streams are read.
- *Leaks of file content.* The inspection and every error carry counts, flags, offsets and fixed words only, never a script, a URI, a file name or a metadata value. `readMetadata()` returns metadata text, and only when it is called.
- *Silent failure.* Anything that cannot be read within the limits is an error (`DAMAGED`, `LIMIT_EXCEEDED`, `TIMEOUT`...), never an empty report. A caller that refuses on any error and on any active count fails closed.

Nothing in a file is executed, no file or network access happens, and nothing is written.

**How a file is read, and whose code does it.** Values (numbers, strings, names, arrays, dictionaries, and where each stream's data ends) are parsed by pdf-lib 1.17.1's object parser, with some of its methods replaced on each parser instance to add the counting, the nesting limit, the name decoding (pdf-lib decodes upper-case hex escapes only), duplicate keys and the removal of global state. Literal and hex strings are scanned by this library (pdf-lib builds them a character at a time, which for long strings takes much memory) and decoded by pdf-lib only when their text is needed; stream data is a view of the input. What pdf-lib still does: the dispatch on the first byte of a value, `true`, `false` and `null`, whitespace and comments between tokens, the decoding of string escapes, and where a stream's data ends (its /Length checked against `endstream`). Everything above the values is this library's own: finding the header, reading the file object by object, cross-reference tables and streams and their `/Prev` chain, the scan for object headers, object streams, stream decoding, decryption (the standard security handler, revisions 2 to 6), the page tree, metadata, and the detection itself.

**What the tests compare against.** The tests make every file in code. Where qpdf, Poppler's `pdfinfo` and pdf.js are available (they are required in CI), they read the same generated files: page counts must agree with all three; the active-content counts must equal the counts computed by the same rules over every object that `qpdf --json` lists; where an incremental update replaces an action, the counts must be at least qpdf's (qpdf shows only the objects in force) and higher for the replaced kind; whatever pdf.js finds as attachments or JavaScript must be counted. qpdf also writes the linearised, object-stream and encrypted (RC4 and AES) test files. A seeded mutation fuzz checks that every mutated file ends in a result or a `PdfToolsError` within the time limit; that an action object written into a file anywhere is counted whenever the file is still read; that a reference written into the catalog to a missing object counts as unresolved; that upload damage (wrong `startxref`, inserted bytes, a cut tail, a mail header, trailing garbage) never loses a count without counting `unresolved`; and, for object-stream members whose header number differs from their entry, that the member counts under the entry's number.

**Known limits.**

- *It is not a renderer and not a validator.* It never decodes page contents, images or fonts, so a malformed image or font made to attack a viewer's decoder is not found. It does not validate PDF/A or signatures.
- *Embedded files are counted, not opened.* A PDF inside a PDF is not inspected.
- *Parser differences remain possible, in two narrow places.* An object that pdf-lib cannot parse is either `DAMAGED` (found only by the header scan) or kept as undecodable, so that every reference to it counts as `unresolved`; a reader that tolerates syntax pdf-lib refuses cannot see an action this library passes over silently. An undecodable object that nothing refers to is reported only as `repaired`: no reader can run it. What remains: an object that another reader finds by a route this library does not take (for example a header with a comment between its tokens that no cross-reference entry points to: the header scan reads headers with whitespace only), and a value that two parsers both accept but read differently. A future version replaces pdf-lib's parser with its own.
- *Some damaged files are still refused.* On 98 files (output of Typst including PDF/A, macOS Quartz, LibreOffice, Ghostscript including PDF/A, pdf-lib, qpdf's rewrites of them: linearised, with object streams, encrypted with an empty user password; and a few dozen real-world documents), none was refused undamaged, nor with a wrong `startxref` (3 late, 2 early, past the end), 18 bytes inserted after the first object, a mail header, garbage after the end, or with the Info dictionary, a font, the outlines, the metadata, the structure tree or an annotation appearance deleted. With the last 1 % cut off, 30 of 98 were refused (no catalog left, or an object stream cut): pdf.js could not open those 30 either.
- *Time and memory have a floor.* Under the default limits a crafted file can still cost up to about two seconds and about 300 MB more memory before a limit stops it, and one step (scanning a 19 MB string) keeps the event loop for about 150 ms (see below). Run inspections in a child process with its own heap limit for hard isolation ([docs/server.md](docs/server.md)); a worker thread with `resourceLimits` keeps the main thread free but, as measured there, does not reliably contain memory exhaustion.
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
| 124 000 object streams of one object each | 11.8 MB | 769 ms | 87 ms | 469 MB (174) | inspected |
| one `/EF` behind 600 definitions of a 90 000-entry dictionary | 1.3 MB | 72 ms | 35 ms | 182 MB (121) | inspected |
| one comment of 19 MB | 19.0 MB | 164 ms | 11 ms | 171 MB (170) | inspected |
| a string of 19 MB of nested parentheses | 19.0 MB | 148 ms | 144 ms | 407 MB (172) | inspected |
| 800 000 tiny objects | 19.9 MB | 499 ms | 15 ms | 352 MB (258) | `LIMIT_EXCEEDED` maxObjects |

The largest growth is about 300 MB (2 million values within every limit), and the largest process peak about 470 MB. The longest step is scanning a 19 MB string (about 150 ms, depending on load). In a worker run of three of these files the whole process peaked at about 700 MB; [docs/server.md](docs/server.md) explains why a child process is the setup that contains memory exhaustion. Lower `maxValues` and `maxObjects` to lower these. The budget tests require each of these files to end within 3 s and to settle within 300 ms of an abort fired at 200 ms.

## Supported versions

Until 1.0, security fixes go into the latest published version only. After 1.0, the latest minor release of the current major version receives security fixes.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |
