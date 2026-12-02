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

**What it protects against.**

- *Running out of time or memory.* The input size is checked before parsing. Every value parsed, every object definition and every cross-reference entry is counted; nesting is limited; every decompression is capped (zlib with `maxOutputLength`, and the same caps for LZW, ASCIIHex, ASCII85 and RunLength) per stream and in total; the time limit and the abort signal are checked at frequent checkpoints, and the work gives the event loop a turn every few milliseconds. Only object streams, cross-reference streams and the XMP metadata stream are ever decompressed. Reference chains, page-tree loops and cross-reference loops are detected.
- *Memory kept between files.* pdf-lib keeps every name and reference it parses in global pools that never shrink. The parser here does not use them (a test checks that inspecting files full of distinct names keeps nothing).
- *Active content that hides.* Detection looks at parsed objects only, never at raw bytes, and at every object definition the file holds: every revision (replaced objects included), every object stream (also those without `/Type /ObjStm` that a cross-reference entry points into, as some readers accept), every definition at a cross-reference offset and every object header anywhere in the file (also inside another object's stream data). Names are compared after their `#xx` escapes are decoded; references are followed through every version of the object; repeated keys are all looked at. With the password, encrypted files are decrypted before their object streams are read.
- *Leaks of file content.* The inspection and every error carry counts, flags, offsets and fixed words only, never a script, a URI, a file name or a metadata value. `readMetadata()` returns metadata text, and only when it is called.
- *Silent failure.* Anything that cannot be read within the limits is an error (`DAMAGED`, `LIMIT_EXCEEDED`, `TIMEOUT`...), never an empty report. A caller that refuses on any error and on any active count fails closed.

Nothing in a file is executed, no file or network access happens, and nothing is written.

**How a file is read, and whose code does it.** Values (numbers, strings, names, arrays, dictionaries, and where each stream's data ends) are parsed by pdf-lib 1.17.1's object parser, with some of its methods replaced on each parser instance to add the counting, the nesting limit, the name decoding (pdf-lib decodes upper-case hex escapes only), duplicate keys and the removal of global state; stream data is a view of the input. Everything above the values is this library's own: finding the header, reading the file object by object, cross-reference tables and streams and their `/Prev` chain, the scan for object headers, object streams, stream decoding, decryption (the standard security handler, revisions 2 to 6), the page tree, metadata, and the detection itself.

**What the tests compare against.** The tests make every file in code. Where qpdf, Poppler's `pdfinfo` and pdf.js are available (they are required in CI), they read the same generated files: page counts must agree with all three; the active-content counts must equal the counts computed by the same rules over every object that `qpdf --json` lists; where an incremental update replaces an action, the counts must be at least qpdf's (qpdf shows only the objects in force) and higher for the replaced kind; whatever pdf.js finds as attachments or JavaScript must be counted. qpdf also writes the linearised, object-stream and encrypted (RC4 and AES) test files. A seeded mutation fuzz checks that every mutated file ends in a result or a `PdfToolsError` within the time limit, and that an action object written into a file anywhere is counted whenever the file is still read.

**Known limits.**

- *It is not a renderer and not a validator.* It never decodes page contents, images or fonts, so a malformed image or font made to attack a viewer's decoder is not found. It does not validate PDF/A or signatures.
- *Embedded files are counted, not opened.* A PDF inside a PDF is not inspected.
- *Parser differences remain possible.* Two PDF readers can read the same malformed bytes differently. Reading every definition the file holds narrows this, and the differential tests guard it, but a reader that recovers an object this library cannot parse is not ruled out; such a file is usually reported as `DAMAGED`, but not always. A future version replaces pdf-lib's parser with its own.
- *Crafted files can use up the time limit.* Some inputs (for example millions of object headers that each start an unterminated string) cost time in proportion to their size times the number of headers; the time limit stops them with `TIMEOUT`. Set `timeoutMs` to what one upload may cost.
- *Counts are not verdicts.* A `uri` count is often an ordinary link; a `javascript` count may be harmless. A file with no active content can still be unpleasant to read.
- *Certificate-encrypted files are not read* (`UNSUPPORTED_SECURITY`).

## Supported versions

Until 1.0, security fixes go into the latest published version only. After 1.0, the latest minor release of the current major version receives security fixes.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |
