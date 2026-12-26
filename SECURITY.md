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
- a member of an object stream is filed under the number its header gives and under the number of every compressed-object entry that names its position, once per number however many entries or sections name it; each such copy is a definition and counts against `maxObjects`; an entry that leads to another object files that object under the entry's number too;
- a compressed-object entry whose object stream or index cannot be read is `DAMAGED`; so is an object stream or cross-reference stream that cannot be decoded, an object header that is not a valid object number, an object found only by the header scan that cannot be parsed, and a file without a catalog;
- an object that pdf.js gives up on counts as `unresolved` (an active kind) whether or not anything refers to it, since a more tolerant reader may read it and reach it through its own table; what could be read of it is inspected. The only exception is a header followed by nothing, which provably holds nothing;
- a trailer `/Encrypt` naming an object defined nowhere: the file is read as not encrypted, as pdf.js reads it, and the reference counts as `unresolved`;
- a reference in an action position to an object defined nowhere counts as `unresolved`; elsewhere it is null, as ISO 32000 §7.3.10 says, since deletions by editing tools leave such references in valid files;
- trailers (of tables and cross-reference streams, and those found by scanning) are sources of references like objects: a `/Root`, `/Encrypt`, `/Prev` or `/XRefStm` that leads nowhere, loops or leads to an object that cannot be read counts as `unresolved` (a missing `/Info` does not: it only holds metadata text, which no reader acts on); a `/Root` naming an object that cannot be read is never replaced by another catalog, and detection does not depend on which catalog is in force, since every definition is inspected;
- a stream after a dictionary that is not an object's top-level value (nested in a dictionary or array) counts as `unresolved` always, and is read every way readers read it (pdf.js's extent for each candidate length, qpdf's reading in which the dictionary ends in the data, and the first `endstream`); a referenced `/Length` is resolved through every candidate definition, after the whole file is known;
- a stream whose role is ambiguous is read in every role it could have: as an object stream when its type says so, when a compressed-object entry points into it, or when it has `/N` and `/First` (even if it is typed `/XRef`); as a cross-reference stream when its type says so, when it has `/W`, or when a section offset leads to it (even without `/Type`); and with a `/Length` given by reference, both as long as that length says and as far as `endstream`;
- damage readers tolerate (a wrong `startxref`, shifted offsets, entries that lead nowhere, a cut-off last object, a mail header before the file, garbage after it, a compressed-object entry whose object stream is not listed as a stream in use holding it, for example redefined or freed by an update, which is still read from the object stream that holds it, trailers that disagree on `/Encrypt`, or on the file identifier of an encrypted file, which is still read as encrypted when a later trailer drops `/Encrypt`) is tolerated: the file is read from the collected definitions, which are a superset of what a reader that rebuilds its cross-reference finds, and marked `repaired`. Every trailer dictionary read is compared with the newest one for this, also stray ones and bytes inside a stream that read as one: an `/Encrypt` given by reference costs nothing to compare; one written directly is decoded once per trailer, within 256 values nested 8 deep and 4,096 bytes of strings as written, and a value beyond that is not decoded and marks the file. A file that repeats a directly written `/Encrypt` in thousands of trailers therefore takes longer than in 0.2.2: measured x1.16 to x1.27, linear in the size of the file (about 6.6 ms per MB, about 125 ms at the 20 MB default limit), with no longer gap between yields; by reference there is no difference.

Structural values (`/N`, `/First`, `/Length`, `/W`, `/Index`, `/Size`, `/Filter`, `/DecodeParms`, `/Prev`, `/XRefStm`) are resolved through references before anything is decided from them; an object stream is read with `/N` and `/First` as each candidate definition gives them, and `/Prev` and `/XRefStm` are followed for each candidate offset.

**What it protects against.**

- *Running out of time or memory.* The input size is checked before parsing. Every value parsed (in total and per object), every object definition, every cross-reference entry of all sections together, every `obj` keyword the scan for object headers looks at (on its own, against `maxObjects`, so that what the scan does and keeps for these keywords does not grow with the size of the file alone; every end of stream data it keeps counts the same way against `maxObjects`, and every `xref`, `trailer` and `startxref` keyword it keeps counts, each word on its own, against `maxSections`), and every cross-reference section is counted; nothing is allocated from a count the file declares (`/Size`, `/Index`, `/N`, `/Count`); nesting is limited; every decompression is capped (zlib with `maxOutputLength`, and the same caps for LZW, ASCIIHex, ASCII85 and RunLength) per stream and in total. The time limit and the abort signal are checked, and the event loop gets a turn, inside every loop whose length the input controls, the decoders of ASCIIHex, ASCII85, RunLength and LZW, the TIFF and PNG predictors, RC4 decryption of streams and strings (1 MiB at a time), the hashes over the trailer's `/ID` made when an RC4 or AES-128 file is opened (1 MiB at a time), the reading of one object's values (a keyword in it 1 MiB at a time), the search for the ends of stream data in an object stream, the reading of an encrypted file's crypt filters (a step every 4,096 entries or keys of `/CF`, or sooner once 2 ms have passed; the clock is read every 64 of them; each filter is read once, so the reading is linear in their number), turning the XMP packet and each string of the document information into text (1 MiB at a time) and the reading of the PDF/A claim in the XMP packet among them (at least every few milliseconds of work; the PDF/A and PDF/UA claims are read in time linear in the size of the metadata, with one well-formedness check of the packet shared with the e-invoice declaration: a 20 MB packet takes at most about 1.5 s to read in all (the slowest shape measured: about 1.7 million attributes spread over its tags; about 700 ms for 20 MB of ordinary properties), in steps of at most 16 ms, and an abort takes effect within 2 ms, on an Apple M1; a few single steps run to their end between two turns, measured at the default limits on an Apple M1: the first reading and scan of the input (scanning a 19 MB string, 131 ms); and zlib's inflation, a native step bounded by the output limit (about 60 ms for a 20 MB stream, each inflation of a stream under several Flate filters a step of its own; an object stream or cross-reference stream is inflated a second time to check that it is complete, in the same step when Flate is its only filter and no predictor follows, so both inflations take about 120 to 133 ms for a 15 MB stream that inflates to 20 MB, and in two steps with a turn between them, each about 60 ms, when a predictor or another filter follows; an embedded file whose Flate data does not check as complete is likewise inflated twice in one step)), also while a keyword is read (1 MiB at a time) and while a string's escapes or hex digits are decoded, with these exceptions, each of which runs to its end in one step: the scan of a long string, name or number, which is under the time limit and an abort, checked every 1 MiB of it (for a hex string once, before its digits are checked), but gives the event loop no turn (for 19 MB, on an Apple-silicon machine: about 35 to 40 ms for a name, a number or a string, 53 ms for a hex string and up to about 100 ms for one of random digits, as an encrypted string's are, where an abort or the time limit that falls inside the scan is seen only after it, and about 110 ms for a string of nested parentheses), the value of a number read as part of an object header, and the resolution of a stream's `/N` or `/First` given by reference (every definition it leads to, each at most once: bounded by `maxObjects`, about 30 ms at the default limits); the work gives the event loop a turn every few milliseconds and once more before the call resolves, where only the abort signal is checked, so after `abort()` runs the call rejects with `ABORTED` and never resolves with data; the time limit bounds the work, not that last turn. An object is read in steps, with a checkpoint and a step after every 1,024 of its values, or sooner once 2 ms have passed or 1 MiB was read since the last (nested deeper than 64, only with `maxDepth` raised, the rest of a value is read at once); with `maxObjectValues` raised far past its default, reading one very large dictionary has longer steps: for one of 975,000 entries, its reading is a step of up to about 140 ms that holds the check for a key written twice among keys in ASCII (about 36 ms of it; keys above ASCII, two of which pypdf may decode to one text, are compared in steps, 1 MiB of keys at a time, at any limit, but in a dictionary nested deeper than 64, which is read at once), and the look of the active-content count into it is a step of about 80 ms (Node 26, an Apple-silicon machine); an abort or a time limit due inside such a step is seen when the step ends. The step times in this document are of the library's own work: a garbage collection of the JavaScript runtime can hold the event loop longer (on Node 24, pauses of up to 151 ms were measured during a large merge's copy; see **Steps** under `merge` below), so where the event loop matters, run large reads and merges off the request path, in a child process or a worker. With `maxDepth` set far above its default, a deeply nested file may be refused at a depth that varies with the Node version and with what the process has run before, where nesting reaches the limit of the call stack; the code of that refusal is not stable there (`LIMIT_EXCEEDED` for `maxDepth`, or `DAMAGED`), so a caller must not act on which of the two it gets. One token runs to its end between two checks, also when it skips a long run of whitespace and comments first; the time limit and an abort take effect at the next check. One lexer step can be as long as a run of comments or white space the size limit allows, and it is under the time limit and an abort: for 19.9 MB of comment lines inside an object or between `obj` and its value, a step of up to 107 ms on an Apple-silicon machine with nothing else running, and up to about 185 ms with other work running on it (white space alone about 50 ms). A loop whose every item starts such a skip may walk the same long run once per item (many `trailer` keywords in comments before megabytes of comment lines, for example): such a file spends the whole time limit and ends with `TIMEOUT` at the limit, giving the event loop its turns while it runs (the rows of the last table below). What a reference leads to is worked out once per object, so detection is linear in the size of the file: 143 shapes of input made of one kind of item each (every token kind at top level and in object streams, strings with each escape, names with `#xx`, keys above ASCII, comments, nested arrays and dictionaries, updates, attachments, annotations, XMP and XML constructs, and every budget file) were built at three sizes, each twice the last, and no doubling took more than about 2.5 times as long. Only cross-reference streams, object streams, the XMP metadata stream and embedded files (to measure them and check XML) are decompressed, with zlib or the general-purpose filters, and, in `readPageImage` only, the content streams of the one page it is asked about (Flate only, at most 16 streams, 262,144 stored and 65,536 decoded bytes in all); image data and fonts never are. Reference chains, page-tree loops and cross-reference loops are detected.
- *Memory kept between files.* The parser keeps nothing in global state (pdf-lib's parser, by contrast, keeps every name and reference it parses in pools that never shrink); a test checks that inspecting files full of distinct names keeps nothing.
- *Active content that hides.* Detection looks at parsed objects only, never at raw bytes, and at every object definition the file holds: every revision (replaced objects included), every object stream (also those without `/Type /ObjStm` that a cross-reference entry points into, as some readers accept), every definition at a cross-reference offset and every object header anywhere in the file (also inside another object's stream data or a string). Object headers are read forwards as the union of what pdf.js, qpdf, Poppler and Ghostscript accept ([docs/syntax.md](docs/syntax.md#object-headers)): numbers split as pdf.js's lexer splits them, of any length (`5 0obj`, `+4+0 obj`, `0000…5 0 obj`), with whitespace (vertical tab included) and comments between the tokens; the scan anywhere in the file reads every number a header may define (a digit in a comment between its tokens may be taken by one reader and skipped by another: each reading becomes a candidate definition, and a header with more than one reading, or with a `%` among its lines, counts as `unresolved`), and every other `obj` keyword counts as `unresolved` when any reading of the bytes before it puts it after a number, with whitespace and comments between them and a comment allowed to start at any `%` (also one inside a string earlier on the line), or when it lies in skipped bytes; so does an in-use cross-reference entry whose object is defined nowhere. Names are compared after their `#xx` escapes are decoded. A name written in more than 4,096 bytes after its `/` (escapes counted as written), or a number written in more than 4,096 bytes (signs and points included; the longest seen in real files are 36 bytes for a name and 16 for a number), is read without its decoded value, as a keyword over 128 bytes is: the object holding it counts as `unresolved` and the file as `repaired` (in a trailer dictionary, as for a long keyword, the file is not marked `repaired`, and `complete` is `false`); such a name keeps its first 4,097 bytes as written, which equal no name of the accepted form, and is never a dictionary key (two long names that begin alike are never taken as one), and such a number is never part of a reference. References are followed through every candidate definition of the object; repeated keys are all looked at. With the password, encrypted files are decrypted before their object streams are read.
- *Leaks of file content.* The inspection and every error carry counts, flags, offsets and fixed words only, never a script, a URI, a file name or a metadata value. `readMetadata()` returns metadata text and `readEmbeddedFiles()` file names and media types, and only when they are called.
- *Descriptions that another reader would contradict.* `readEmbeddedFiles()` describes the embedded files of the document in force, and its `complete` flag says that no other reader shows an embedded file, a name or bytes the report lacks or reports differently (one-directional: on an unusual file a reader may show fewer files or none, fail to open the file, or warn: pdf.js on a cross-reference subsection that starts with a free entry other than object 0, readers that do not read an object stream given a generation other than 0, and pypdf on keys that Python's GBK and the browsers' GBK decode differently are known cases). It is limited to a plain-file profile, where readers were seen to agree: not encrypted (no `/Encrypt` in any trailer; readers differ in decrypting partial cipher blocks and much else), `%PDF-` at byte 0, the file ending exactly with `startxref`, its offset, `%%EOF` and at most one end of line, and each embedded file stored uncompressed or as one whole `/FlateDecode` stream without parameters. Within the profile the whole file must be written in one form, whether the description reads a definition or not, and also in a file without embedded files: no hidden objects, no repair, nothing `unresolved`, object headers at the start of a line with single spaces, no string escape, hex string, key, word, number, control byte or white space that readers read differently, streams with `stream` and its line end, an integer `/Length` and `endstream` after at most one end of line, cross-reference tables of 20-byte entries, cross-reference streams of known entry types, exact cross-reference offsets for sections and for every entry, integers of trailers and structural streams written in digits, every object below the newest `/Size` and below a third of the file length, no object whose whole value is a reference, no generation of 65535, object streams read from their definition in force with headers that match the cross-reference stream, a catalog with `/Type /Catalog`, a `/Pages` node and count pdf.js reads without a warning when it opens the file, no name of more than 127 bytes (pdf.js warns about each), no empty node in the `/EmbeddedFiles` name tree and at most 1 000 entries in it (pypdf lists nothing from a longer one), file specifications of at most 100 entries (MuPDF loses the name and data of a larger one), and every file attachment annotation in the file giving a file the name tree lists; with limits raised past the defaults, also no array or dictionary of more than 100 000 entries, no stream over 75 000 000 bytes as written or (an object stream, a cross-reference stream, an embedded file) decoded, and no more than 250 000 000 bytes of embedded files decoded together, pypdf's limits. Then it is `false` whenever the files described are not exactly the files detection counted, the trailers disagree on the catalog, a generation disagrees anywhere, or any object, key, name or stream read on the way could be read another way (another definition in any revision, but for the catalog in the one form described below, a definition the cross-reference chain does not lead to, a repeated key, name-tree keys that repeat, are out of order, outside their `/Limits` or given by reference, `/F` and `/UF` naming the file differently, a name readers decode differently or an empty one, a name, key, `/Limits` string or date written in more than 4 096 bytes (not read at all), a platform-specific name, two file specifications for one stream, a name-tree key that is not the file name, `/EF /UF` without a `/UF` name, decode parameters, a stream `/Length` that does not match its data). The full list is in [docs/api.md](docs/api.md#embeddedfiles), with how the rules are tested. Every string, dictionary and array the description reads is read once however many places use it by reference, so its work is in proportion to the file; the text a report carries is bounded by the size of the file. Each stream is decoded and checked once, however many file specifications give it, under `maxStreamBytes` and `maxInflateBytes`; a file over them or damaged has no size, never fails the call, and stops the decoding of further files, so that the work a failing decoder does before the budget stops it cannot add up. `complete` was compared with what pdf.js, qpdf, MuPDF and pypdf read, on generated, mutated and published files, in checks run outside the test suite (every file called complete is read by all four, and any difference in key, shown name, size or content, any failure to open the file, any repair, any message about the file's structure, and any warning while a reader opens the file and lists and reads its attachments counts; a file a reader shows through a file attachment annotation that the list lacks counts too. Messages about pages, forms, the outline, other name trees, other annotations, actions, fonts, page content, unrelated stream data and linearization data, and a page a reader fails to load, are not part of `complete`: they are counted by kind, not as disagreements). The test suite itself compares the list with pdf.js on every fuzzed file pdf.js opens, and runs qpdf and pdf.js on its generated files; MuPDF and pypdf are not part of it. It is not a proof about every reader.
- *Silent failure.* Anything that cannot be read within the limits is an error (`DAMAGED`, `LIMIT_EXCEEDED`, `TIMEOUT`...), never an empty report. A caller that refuses on any error and on any active count fails closed.

Nothing in a file is executed, no file or network access happens, and nothing is written to disk: `merge` returns
the file it makes in memory, and changes none of its inputs.

**How a file is read, and whose code does it.** All of it is this library's own code, with no runtime dependencies: the parser for values, the reading of the file structure (header, the sequence of objects, cross-reference tables and streams and their `/Prev` chain, the scan for object headers, object streams), stream decoding, decryption (the standard security handler, revisions 2 to 6, adapted from the Inkvero PDF editor), the page tree, metadata and the detection. The value parser follows pdf.js's tokenizing and parsing rules, so that odd syntax is read as that widely used reader reads it; where pdf.js and qpdf differ in a way that changes what a dictionary holds, the object is read both ways and both readings are inspected; where pdf.js gives up on an object, as much of it as can be read is inspected and the object counts as `unresolved`. [docs/syntax.md](docs/syntax.md) lists every case.

**What the tests compare against.** The tests make every file in code. Where qpdf, Poppler's `pdfinfo` and pdf.js are available (they are required in CI), they read the same generated files: page counts must agree with all three; the active-content counts must equal the counts computed by the same rules over every object that `qpdf --json` lists; where an incremental update replaces an action, the counts must be at least qpdf's (qpdf shows only the objects in force) and higher for the replaced kind; whatever pdf.js finds as attachments or JavaScript must be counted. qpdf also writes the linearised, object-stream and encrypted (RC4 and AES) test files. A seeded mutation fuzz checks that every mutated file ends in a result or a `PdfToolsError` within the time limit; that an action object written into a file anywhere is counted whenever the file is still read; that a reference written into the catalog to a missing object counts as unresolved; that upload damage (wrong `startxref`, inserted bytes, a cut tail, a mail header, trailing garbage) never loses a count without counting `unresolved`; and, for object-stream members whose header number differs from their entry, that the member counts under the entry's number.

**Known limits.**

- *It is not a renderer and not a validator.* It reads page contents only in `readPageImage` and in `stamp()` (a page's own contents and the forms, patterns, Type 3 glyphs and soft masks they reach), within caps, and decodes no image or font in a document it reads (only the PNG images given to `imageToPdf` are decoded), so a malformed image or font made to attack a viewer's decoder is not found. It does not validate PDF/A or signatures.
- *Embedded files are counted and described; only XML is looked into.* Their data is decoded to measure its size, and an XML file (declared `text/xml`, `application/xml` or `+xml`) is checked for well-formedness. Nothing else inside an embedded file is inspected: a PDF inside a PDF is not.
- *The XML check promises well-formedness only.* It is a strict XML 1.0 check without a DTD, written for this library without dependencies, in one forward pass without recursion, linear in the size of the data in every loop (a search per attribute once made a tag with many attributes quadratic: the budget files now include it), and it yields and checks the time limit as it goes. A document with a DOCTYPE is never well-formed, so no entity is expanded (no XXE, no entity expansion bombs) and nothing is fetched. It does not validate against a schema, and it is this library's own reading of a stated subset of XML 1.0 (UTF-8 only, names in ASCII, namespaces checked on every element, limits on sizes and nesting), so a document outside it is not well-formed though parsers may read it, and a parser with limits of its own or a stricter grammar may refuse a document it accepts; whether the content is a valid invoice, or what it says, is not checked. It is never more lenient than saxes (without namespaces), against which a seeded differential test compares it, and the root name and namespace it reports are those saxes reports with namespaces; it is stricter by design for a DOCTYPE, XML 1.1, encodings other than UTF-8, names outside ASCII, namespace errors on any element, and namespace names outside printable ASCII, with a space, any of `<` `>` `"` `{` `}` `|` `\` `^`, a backquote or a bracket, a `%` not followed by two hex digits, a leading colon, a reference, or more than 2 048 bytes (no other address grammar is checked). On generated documents, none it called well-formed was refused by both lxml and expat; one of them alone may refuse such a document, for limits or grammars of its own.
- *`complete` promises one reading, not a harmless file.* It says that the file is written in one form and that no reader shows an embedded file, a name or bytes the report lacks or reports differently; it says nothing about what the files contain, and nothing about pages, forms, the outline, other name trees, annotations other than file attachments, actions, fonts, page content, unrelated stream data or linearization data, which a reader may still warn about in a complete file. It is conservative: **encrypted files, files with bytes before `%PDF-`, attachments stored with filters other than Flate, files that embed an uncompressed PDF (its objects are found in the stream data), repaired files, and signed or incrementally updated files whose update rewrites anything the description reads (the `/Names` dictionary, the name tree, `/AF`, a file specification or a stream, or the catalog other than as below) report `complete: false`.** Some invoice toolkits write incremental updates as a matter of course: they save the document, then add the invoice with an update that rewrites only the catalog. That one form is allowed, and the report can be complete: at most 8 definitions of the catalog, the one in force listed by the cross-reference chain and last in the file, every older one a plain dictionary listed at its exact offset by an earlier section, under the same generation, without any `/Names` or `/AF` key, and with the same keys and equal values as the one in force apart from `/Names`, `/AF` and `/Metadata` (at most 4 096 values and 65 536 bytes of strings compared), in a file whose every cross-reference section is a table and whose trailer dictionaries have no `/XRefStm`. A reader that falls back to an older catalog finds no file there and the same `/Pages`, so it shows fewer files, never others. An update that adds, removes or changes any other key of the catalog (as a signature that adds `/AcroForm` does), an older catalog with `/Names` or `/AF`, and an update that rewrites any other object the description reads keep the report not complete. Readers that ignore the cross-reference chain and the name tree (for example a tool that lists every embedded file stream in the file) see what `inspect().active.embeddedFile` counts, which `complete` requires to match. The e-invoice declaration (`readMetadata().eInvoice`) is read from the XMP packet of the document in force, from its own bytes, only when the packet is in the subset of XML the check reads (UTF-8, names in ASCII, namespaces checked on every element, within its limits), and a claim is read only from packets of the usual XMP form; any other packet gives `null` (the form is described in `docs/api.md`, "The PDF/A claim"); it is what RDF gives the document (the properties of a top-level `rdf:Description` with `rdf:about=""`, in any of the packet's `rdf:RDF` elements; prefixes in scope, namespaces compared exactly); it is `null` when the packet does not say one thing for sure, and it is not part of `complete`. Checking embedded XML adds work to `open`, bounded by `maxInflateBytes` of decompressed data plus the uncompressed data in the file: up to about 95 MB of XML from a file of a few hundred kB (five XML files in 369 kB took about 2 s here, and 2.8 to 3.5 s with other heavy work running); a caller with a time limit tighter than that may see `TIMEOUT` on such a file where 0.1 did not.
- *Parser differences remain possible, in two narrow places.* Odd syntax is read as pdf.js reads it, both ways where pdf.js and qpdf differ, and an object pdf.js gives up on counts as `unresolved`. A header with comments between its tokens is read forwards (in the sequence of objects and at cross-reference offsets); wherever it stands, every number it may define is a candidate and it counts as `unresolved` ([docs/syntax.md](docs/syntax.md#object-headers)). What remains: a value that two parsers both accept but read differently.
- *Spelled-out headers in uncompressed text count as unresolved.* A document whose visible text contains an object header spelled out (`1 0 obj`), stored uncompressed, is reported as `unresolved`. On 238 files (the 98 of the next item, with such text planted in every generated document, and qpdf's `--qdf` and uncompressed rewrites of 70 of them) this was the only cause of an `unresolved` count in an undamaged file (18 of 238, all rewrites; no header had more than one reading). The same 18, and nothing else, account for every count in the damage classes of the rewrites, except the cut-off tail, where the cut last object (often the cross-reference stream) is unreadable in 97 more; pdf.js opens none of those 115; in compressed data the measured rate is about 3·10⁻⁴ false counts per MB.
- *Cut-off files are refused or count as unresolved.* On 98 files (output of Typst including PDF/A, macOS Quartz, LibreOffice, Ghostscript including PDF/A, pdf-lib, qpdf's rewrites of them: linearised, with object streams, encrypted with an empty user password; and a few dozen real-world documents), none was refused or counted anything as unresolved undamaged, nor with a wrong `startxref` (3 late, 2 early, past the end), 18 bytes inserted after the first object, a mail header, garbage after the end, or with the Info dictionary, a font, the outlines, the metadata, the structure tree or an annotation appearance deleted. With the last 1 % cut off, 19 of 98 were refused (no catalog left, or an object stream cut) and 34 counted the cut object as unresolved; of those 53, pdf.js opened 5.
- *Time and memory have a floor.* Under the default limits the worst of the hostile test files took 1.27 s (1.54 s for the largest embedded XML the check reads) and 508 MB more resident memory than at its start (two inspections of the file in one process, the largest of 5 fresh processes, one process reading one file with nothing else held, Node 26.13.1 on an Apple-silicon laptop), the longest step among those files (scanning a 19 MB string) kept the event loop for 131 ms, and an abort at 200 ms took effect at most 4 ms after `abort()` ran in every file still running then (see below). Typical files cost far less: opening one takes about 11 to 19 % longer than in 0.1.0 without embedded files (median and total over the published files without any; 20 to 28 % for files of 10 000 to 40 000 generated objects) and about 30 to 40 % longer for a published e-invoice (median and total; the slowest tenth 50 to 70 % or more). Timings compare the two versions in one process, alternating which runs first, and take the median of 21 runs of each file (7 for files with embedded files), with a load average of 3 to 5 from other work; they vary by several per cent with the machine and its load, which the ranges cover. Run inspections in a child process with its own heap limit for hard isolation ([docs/server.md](docs/server.md)); a worker thread with `resourceLimits` keeps the main thread free but, as measured there, does not reliably contain memory exhaustion.
- *Counts are not verdicts.* A `uri` count is often an ordinary link (`uriOther` counts the links whose address is not
  an ordinary web or mail link, but an ordinary address may still lead anywhere); a `javascript` count may be harmless. A file with no active content can still be unpleasant to read.
- *Certificate-encrypted files are not read* (`UNSUPPORTED_SECURITY`).

## `readPageImage`

`readPageImage()` reads one page and hands back the stored bytes of one image. What it reads and what it refuses:

- **It reads the page it is asked for**, the objects that page leads to (the page and the nodes it inherits from,
  `/Resources`, its `/XObject` dictionary, the content streams, the image, an ICC profile and one stencil mask), and
  the file's structure as `open` reads it, under the same limits, time check and abort. It does not decode the image
  or the mask, and it executes nothing. Of a JPEG it reads the markers before the scan and no more (at most 64
  segments within the first 65,536 bytes), to see that the one frame header says the size and the number of
  components the image dictionary says.
- **It accepts one form and refuses everything else**: a whitelist, not a list of bad cases. The file has one
  revision, is not linearized and not encrypted, and needed no repair; every object it reads has exactly one
  definition and a `/Length` that matches its data (for compressed content, plus at most one end of line before `endstream`); the page has only the accepted keys; the content is made of a
  few operators with plain operands (no text, no path painting, no inline image, no form XObject); the image is one
  8-bit `/DCTDecode` image in a device grey, device RGB or ICC colour space (the ICC profile's dictionary holds only `/N`, `/Length`, no filter or `/FlateDecode`, and no `/Alternate` or the device space of as many components; the page's resources hold no `/ColorSpace` entry, so no default colour space changes what a device space means), placed within 1 pt, on every edge, of what a reader
  shows (the crop box where the page has one, which must lie in the media box, else the media box) with every clip containing it (and every clip containing the whole stencil mask, if there is one). It reads the page tree strictly: each node below the root names the node above
  it as its `/Parent` and the root names none, every node with kids has a `/Count` equal to the pages below it,
  no node is reached twice, and every kid is a reference to a dictionary typed `/Page` (without kids) or `/Pages`
  (with kids), so that a reader that finds a page by `/Parent`, by `/Count` or by `/Type` finds the same one. A comment in a content stream must end, with an end of line, in the stream it began in, unless that is the last stream: readers that join the streams read on into the next as part of the comment, readers that read them apart do not, so a comment left open at the end of any other stream is refused as `OTHER_CONTENT`. A file that pdf.js and poppler could read differently is refused as
  `NOT_SINGLE_READING`; a file that is in doubt is refused, never accepted.
- **Every number is bounded** to a range that pdf.js and poppler both read the same way: the numbers of the page boxes
  within ±14,400 and the sides of the media box and of what is shown of it from 3 to 14,400 points (ISO 32000-1:2008,
  Annex C.2 recommends sides of 3 to 14,400 units; it is a recommendation), a crop box inside the media box on every edge, `/Rotate` a whole number that is a multiple
  of 90 from -360 to 360, the operands of `cm` (only a scale and a move, each within ±100,000, every `cm` leaving the matrix in force a scale from 1/100,000 to 100,000 and a move within ±100,000)
  and of `re` (within ±100,000), the stencil mask's sides and pixels under the image's caps and its `/DecodeParms` in a
  closed form (for `/CCITTFaxDecode`, `/Columns` equal to the mask's `/Width`, `/Rows` absent or equal to its `/Height`,
  `/EndOfLine` and `/EndOfBlock` at their defaults), a `/JBIG2Decode` mask that begins with a page information segment
  of the mask's size, and a JPEG whose one frame header says the size and the number of components of the image dictionary.
- **What the promise is.** `readPageImage` returns a page's image when the page has the accepted form, and that form is
  checked against pdf.js 6.5.438 and poppler 26.11.0 by a differential that runs before a release, outside `npm test`:
  every generated file the call accepts is read by both readers, and the call's answer (the image, its size, the page
  box, the rotation, that nothing else is painted) must agree with both, within 1 pt. No other program that reads
  PDF files was run, and none is claimed.
- **What `ok` and `mask` do not say.** Of a stencil mask this is all that is checked: its dictionary and the size its data says, that it
  is the only one and is painted after the image, that no clip cuts it (the image's clip rule; a clip whose rectangle has an out-of-range
  number is refused even when it holds the image or the mask), that it lies inside the crop box (what a reader shows: the
  crop box, else the media box), and that the matrix it is painted under is only a scale and a
  move: every `cm` on the way has only a scale and a move, each number within ±100,000, and leaves a scale from 1/100,000 to 100,000 and a move within ±100,000,
  so a mask turned other than by a half turn, or skewed, is refused, also when a later `cm` undoes the turn (a `cm` that a `Q` closes before the mask is painted is not counted). Nothing else is: its place and painted size inside
  the page, what its data paints, its fill colour and its orientation (mirrored, or turned by a half turn) are neither checked nor reported,
  and each of these reads like a full upright black mask, so a host must not rebuild the page from the
  JPEG plus the mask. `ok` is also given for files that carry scripts or embedded files: the call reads one page image
  and judges nothing else.
- **Fixed caps**, not changed by any option: 16 content streams, 262,144 stored and 65,536 decoded content bytes
  (decoding stops at the cap), 64 operators, `q` nesting 8, numbers of at most 32 and names of at most 127
  characters, 20,000 pixels a side and 40,000,000 pixels. Every loop over input-sized data checks the time limit and
  the abort signal.
- **What it returns** is a view of the library's own copy of the input, so the caller's buffer is never exposed or
  kept; the bytes are the image stream as stored, so a JPEG made to attack a decoder is returned as it is. The call
  says what the page holds; it does not say the image is safe to decode.
- **How it was checked**: generated files for every reason and `detail`, each read by the library, by a checker of
  the description the file was built from, and (for classic files) by an independent reader written without the
  library's code; 10,000 generated mutations from a pool of accepted base files in the test suite (seed 1; the seed and count can be chosen), and a second seed of 10,000 run as well, with no false accept; and, on private scanned
  files, the returned bytes equal to what Poppler's `pdfimages -j` writes. Files with object streams and
  cross-reference streams are checked against the description, not against the independent reader, which reads
  classic files only.
- **Not covered**: whether the JPEG itself is valid or harmless; whether the page looks as it should when drawn;
  linearized files, which are refused in this version; a page whose picture is split in several images or has text
  over it, which is refused, not described.

## `merge`

`merge()` reads untrusted inputs and writes a new file from them, so what it accepts is decided in advance and
narrow; everything else is refused. What it reads, what it refuses and what it writes:

- **It reads each input as `open` reads it**, under that input's own `Limits`, and copies what the input's pages
  reach: the pages, their resources, contents, fonts, images and annotations. One input is open at a time; what is
  kept of it are new bytes and copies of its stream data, never a view of the input. `createMerger` holds that
  between its calls for the inputs present, and nothing else of them; `remove` lets go of the stream data of every
  object no other input uses, and of an input's other bytes with the last of its objects. A merger's file after
  `remove` is the one it would have been without the input: nothing of the input's own pages or objects is in it.
- **It refuses** (`NOT_MERGEABLE`, `DAMAGED` or `ENCRYPTED`, with `details.input`) what would change the meaning of
  the result or what other readers would read otherwise: encryption of any kind, signatures, damage (a file that
  needed repair, hidden objects, objects that cannot be decoded or that readers read differently, an irregular
  page tree, a stream whose `/Length` does not give its data, a reference under another generation than the
  object in force, a page's resources, crop box or rotation of the wrong form, which readers replace each in their
  own way), an input without pages, active content of any kind counted by `inspect()`
  but links to the web and embedded files, forms with fields, optional content, actions other than links to the
  web or to a page of the same input, embedded files the pages reach, references from the pages to the catalog or
  the page tree, and every catalog or page key outside its table. The tables are in
  [docs/api.md](docs/api.md#the-accepted-form). Nothing is repaired into the form.
- **It leaves out**, and reports, document-level data a print file does not need (outlines, page labels, named
  destinations, name trees, attachments, viewer settings, the Info dictionary, the open action, each input's
  metadata, and its output intents and language unless the result carries them), the logical structure, and page data
  (thumbnails, page metadata, application data, beads). Attachments are named in the report: text from the file, to
  be treated as untrusted. Claims besides PDF/A in an input's XMP (PDF/UA, an e-invoice declaration) are named, not
  carried.
- **PDF/A is carried, not validated.** When every input claims PDF/A-2 with the same output intent (the ICC
  profiles compared decoded), the result claims PDF/A-2b: it carries the first input's output intent and writes an
  XMP packet of its own that holds the claim, the format and the producer, and nothing from the inputs; `/Lang` is
  carried when every input has the same one. An output intent is copied by the rules of the pages' objects: one
  outside the accepted form is not carried, and the input is merged without the claim (`bad-output-intent`), as
  with `pdfa: 'drop'`. Nothing checks at run time that the pages conform; the tests check merged files with veraPDF.
- **It writes** every object again in one form: names with `#` escapes for every byte outside `!` to `~` and for `#` and the delimiters, strings
  as hex strings, numbers as the shortest decimal that reads back as the same value, never with an exponent,
  plain objects without object streams, a classic cross-reference table, and each stream's data as stored (never
  decoded or encoded again) to the length its `/Length` gives, with that `/Length` written as a number. No date, no randomness: the same inputs give the
  same bytes. Content streams, fonts and images are copied without being parsed or checked. A value of an input is
  written once, except boxes and a rotation that a node of the page tree holds, which are repeated on each page below
  it; a resource dictionary that the page tree holds is written once and referred to from each page below it.
- **Limits.** Besides each input's `Limits`, `MergeLimits` bound the merged file: 2,000 inputs, 20,000 pages,
  2,000,000 objects and 500,000,000 bytes by default, each checked before the work that would pass it: the objects
  and bytes as each object an input's pages reach is kept, so that the copy of an input far over a limit stops early,
  and again exactly once the input is copied; for `createMerger`, on the inputs present. One input given back by
  `merge` is checked as a merged file of it alone would be; that copy can be larger than the input (strings written as
  hex), so a `maxMergedBytes` between the two lengths refuses an input that would come back within it (the default
  limits cannot reach this). `merge` counts after each input only what no later input can take away (the
  file without its PDF/A objects and `/Lang`) and checks the finished file before writing it, so it refuses a merge
  exactly when the finished file is over a limit. `timeoutMs` bounds the whole call, and `limits.timeoutMs` each
  input and the writing (for a merger, each call's `timeoutMs`); the abort signal stops the call at any step.
- **Steps.** The objects the pages reach are checked in steps, with the event loop given a turn between them and the
  time limit and the abort signal seen inside the check. The checks of one dictionary's own keys (a key written twice,
  and the keys the accepted form refuses) run in one step for a dictionary of at most 4,096 entries, and in steps of
  4,096 entries for a larger one: with `maxObjectValues` raised to 2,000,000, the checks of one dictionary of 975,000
  entries took steps of at most 20 ms (Node 26, an Apple-silicon machine). Reading such an input has longer steps (see
  *Running out of time or memory* above). These step times are of the library's own work. A garbage collection of the
  JavaScript runtime can hold the event loop longer: during the copy of a large merge (an array of 975,000 small
  dictionaries) we measured, on Node 24.24.0 (Linux x64), collection pauses of up to 151 ms with the process pinned to
  2 cores, and steps of 60 to 92 ms with the process limited to 2 CPUs by a quota (natively on an Apple-silicon
  machine, up to 106 ms); these step times are wall times, with the collections that fell inside them included. Where the event loop matters, run large reads and merges off the request path, in a child
  process or a worker.
- **Memory.** Besides the inputs the caller holds, a merge needs:
  - **the input being added**: it is read as `open` reads it, and copied, which adds a few hundred bytes per object.
    While `open` reads a page tree of 200,000 nodes, its heap peaks at 1.43 KB for each object of the file (the
    highest `heapUsed` sampled every millisecond, above the process with the file read, divided by the objects; the
    largest of 5 fresh processes; one process reading one file with nothing else held, Node 26.13.1 on an
    Apple-silicon machine); a file of fewer objects takes more for each, since part of the peak does not grow with the
    objects (see the table in [docs/server.md](docs/server.md)). An input of 249,989 small objects (16.1 MB, just under
    the default `maxObjects` of 250,000) peaks at 357 MB of resident memory and 209 MB of heap for `open()` alone, and
    at 557 MB of resident memory and 367 MB of heap for one merger `add` (resident memory the high-water mark, heap the
    highest `heapUsed` sampled every millisecond, both absolute and from the same runs; the largest of 5 fresh
    processes, over every set of 5 measured; one process reading one input with nothing else held, Node 26.13.1 on an
    Apple-silicon machine). This is let go when the add ends; only one input
    is read at a time. Lower `maxObjects` to lower it.
  - **the merged file**: the copied objects, and at the end the written file besides them, so about twice the
    output.
  - **the lists of reached objects**: each input present keeps the list of the objects its pages reach (4 bytes an
    entry), and each object that several inputs reach keeps the list of those inputs (8 bytes an entry, and up to
    half as much again while the list grows). So about 12 to 16 bytes for each object of each input's pages, also
    when the objects are equal and written once: in a measurement for an earlier release, 200 copies of an input
    of 5,000 objects came to 15.6 bytes an entry. **These lists have no limit on their total.** It is bounded only by `maxInputs` times what each input
    reaches (at most its `maxObjects`): at the defaults, 2,000 copies of one input of 250,000 objects make 500 million
    entries, which at 12 to 16 bytes an entry come to 6 to 8 GB (computed, not measured), for a merged file little
    larger than one input.
  - **At the default merge limits, measured** (resident memory, the high-water mark, and heap, the highest
    `heapUsed` sampled every millisecond, both absolute and from the same runs; one `merge` in a fresh process holding
    nothing but its inputs; the largest of 5 fresh processes, over every set measured; Node 26.13.1 on an
    Apple-silicon machine with 48 GB):
    - Ten inputs that make 2,000,000 objects (128 MB in all) peaked at 1,612 MB of resident memory and 1,095 MB of
      heap with Node's default heap, and at 1,003 MB of resident memory and 450 MB of heap with
      `--max-old-space-size=500`. Most of the difference is what reading the
      inputs leaves to the garbage collector, which a large heap collects late; a smaller heap limit lowers the peak.
    - Twenty-six inputs that make a file of 500,000,000 bytes peaked at 1,537 MB of resident memory and 8 MB of
      heap, about a third of it the inputs
      themselves: `merge` needs all of them at once. `createMerger` takes one input at a time and keeps no
      reference to it, so a caller can let each input go after its `add`.
  - **With untrusted inputs**, set the limits on your side for the memory you have: `maxInputs` and `maxObjects`
    bound the lists (their product is the most entries) and `maxObjects` the reading of each input. For example,
    `maxInputs: 200` and `maxObjects: 50_000` bound the lists to 10 million entries (160 MB at 16 bytes an entry,
    computed) and the reading of one input to 159 MB of resident memory and 67 MB of heap (both measured in the same
    runs, an input of 49,989 small objects; the largest of 5 fresh processes, over every set of 5 measured). Or limit the inputs you pass in, by count and by size, before calling.
- **Time and size, measured.** On 500 generated three-page letters sharing a 512 KB logo, the whole merge took about
  1.0 s and a peak RSS of 120 MB, with 20 MB of heap at its highest (resident memory the high-water mark, heap the
  highest `heapUsed` sampled every millisecond, both from the same runs; the largest of 5 fresh processes, over every
  set of 5 measured; one process with nothing else held, Node 26.13.1, an Apple-silicon machine), for a 6.9 MB result.
- **Not covered**: the result is checked by this library's reader, `qpdf --check` and Poppler's `pdfinfo` in the
  tests, not rendered and compared with its inputs; whether a merged file that claims PDF/A-2b conforms
  (nothing checks it at run time; the tests check it with veraPDF on generated inputs only); whether a content stream,
  font or image of an input is itself well formed.

## `stamp`

`stamp()` reads an untrusted file and writes an update to it. What it reads, what it writes and what it leaves to the
caller:

- **It reads the file as `open` reads it**, under the same `Limits` (with `maxPages` 10 000 by default), and walks
  each page's content streams token by token, decoded as the reading decodes them and under its limits, only to
  find where they end, how far their `q` and `Q` are out of balance, and which text object and marked-content
  sequences they leave open (ended before the stamp, so that an optional content group cannot hide it). Content
  that cannot be ended cleanly (inside a string, an array or a dictionary), that is out of balance by more than
  1,024, that is not of a form every reader splits into the same operators (a word pdf.js splits, a number written
  against letters, a `)` outside a string, a comment, string or word across a stream boundary), or that holds an
  inline image (the bytes `BI` in a word or a name at any depth, outside strings, hex strings and comments: readers
  end an inline image's data in different places, so where it ends is never decided), is `DAMAGED`: the stamp is
  never placed where the page's own content could undo or hide its graphics state. Every form XObject, tiling
  pattern, Type 3 glyph procedure (of a font in `/Font` or set by a graphics state) and soft-mask group the page's
  resources reach, at any depth and in every role an object plays on the way (each object once a page in each role,
  so a cycle ends and a mark in one role never hides another), is read on its own and held to the same form; it must also never restore more graphics
  states than it saves (pdf.js lets such a stream undo the page's save and the stamp's) and not leave a text object
  or marked content open. Otherwise the page is `DAMAGED`. Each such stream is read once in the call, under
  `maxStreamBytes`, `maxInflateBytes` and the time limit, with a step at least every 64 KiB walked, 64 streams reached
  and 1,024 resource entries looked at; more than `maxReachedStreams` (10,000) on a page, or resources nested deeper
  than `maxResourceDepth` (32), is `LIMIT_EXCEEDED`. Inline images inside annotation appearances are stamped.
  The page's resources are copied into its new version only when every reader reads them alike: resources or a
  `/Font` that are a stream, or of syntax readers read differently, are `DAMAGED` too.
- **The font is read only from the package.** The text is drawn with a subset of Inter made when the package is
  built; a font of the file or of the system is never read, so no font parser sees hostile input. The text is the
  caller's, at most 500 characters, put in NFC; a character outside the font is refused or drawn as `?`.
- **It writes only new versions of the pages** (and of a page's parent, for a page written directly in `/Kids`), the
  stamp's streams and its font: every other object, and every byte of the original, stays as it was. The update is
  bounded before it is written: at most 1,024 bytes a page plus `maxAddedBytes` (default 5 MB). The writing stops with `LIMIT_EXCEEDED` as soon as it passes
  that. Its new objects take the first numbers above the file's own that no object or trailer of the file refers to, so a
  reference to a missing object never comes to lead to the stamp's, and a reference to a very high number neither
  moves them nor makes the update grow.
- **A damaged file is attached to, not rewritten, where that is safe.** A file whose last cross-reference section is
  sound takes an ordinary update even if other parts needed repair, so each reader reads those parts as it read the
  original. Four producer forms that every reader reads alike count as sound, and no other: spaces before the end
  of line of a subsection header, `xref` after white space on its line, an in-use entry leading to one end of line
  directly before its own object's header, and an in-use entry leading to no object
  header for a number that has no object and no reference. A file is never written again whole: every other file
  that readers repair each in its own way is `DAMAGED`.
- **It does not take anything away.** Scripts, forms, links, layers and annotations are kept as they are, and
  `report.activeContent` names the kinds of active content the file holds. A stamped file is no safer to open than
  the original: check it with `inspect` as you would the original.
- **Signatures are kept, not re-made.** The signed revision is not touched, so a signature still verifies for what
  it covers; readers will say that the document was changed after signing. A certification with "no changes allowed"
  is reported (`report.certifiedNoChanges`), not enforced: deciding whether to stamp such a file is the caller's.
- **Encrypted files** that open without a password are stamped with their own key and method; their permissions are
  kept as the file states them, and are not asked (`report.encrypted`).

## `imageToPdf`

`imageToPdf()` reads an untrusted JPEG or PNG and writes a new one-page file. The accepted form was fixed before any
code, and everything outside it is `IMAGE_INVALID` with a fixed reason:

- **JPEG** is never decoded. Its markers are walked by their lengths and its coded data scanned to the end of the
  image; only baseline or progressive Huffman coding, 8 bits, 1, 3 or 4 components and one frame are accepted, and
  the bytes are stored as they are. The EXIF block is read only for the orientation, from the first image's tags,
  at most 256 entries; anything unreadable there means "upright".
- **PNG** is read by PNG's own rules: the chunk order, every checksum, the colour type and bit depth pairs PNG
  defines, no unknown critical chunk. The size the data decodes to is computed from the header and checked against
  `maxDecodedBytes` before anything is inflated, and inflating stops as soon as it runs past. Image data passed
  through is inflated and checked once first, so the file never holds data a PDF reader would decode otherwise than
  PNG says. Only an interlaced image is held whole while it is decoded; every other path keeps two rows.
- **Limits** (`ImageLimits`): 50 MB of input, 100 megapixels, 20 000 pixels a side, 400 MB of decoded PNG data and
  30 s by default, the sizes checked as soon as the image header is read. The work runs in short steps, with the time
  limit and the abort signal checked in every loop over rows and chunks.
- **The output** holds the image, the page and nothing else: no metadata, no text from the input.

## Measured worst cases

The hostile files of `test/support/reproducers.ts`, each inspected under the default limits in a fresh Node 26 process on an Apple-silicon laptop (measured with other work running on the machine; on an idle machine the times are somewhat lower). Node itself starts at 53 MB of resident memory (the largest of 5 fresh processes); "start" is the resident memory after the test file was made in the same process, so the difference to the peak is what the inspection took. "Longest gap" is the longest time the event loop did not run.

The column "Peak RSS (start)" was measured again for this release, under Node 26.13.1, on an Apple-silicon laptop with nothing else running: resident memory only (the heap is not stated), one process reading one file with nothing else held, one inspection, the larger of two fresh processes (where a row was measured in more than one pair, the largest of all of them), with the file made in the measured process as described above, except the six rows marked † and the five rows of a long name, number or string of escapes, whose file was read from disk into memory before the call (their "start" is the memory with the file read). The other columns are from the earlier measurements described here. A memory figure here is the largest of the runs measured, not a guarantee: another run, machine or Node version can take more, so a memory bound that ends a process should leave head room above it.

The time columns of the six rows marked † (time, longest gap and abort; not the column "Peak RSS (start)", described above) were measured all six the same way, on an Apple-silicon laptop with nothing else running, under Node 26.15.0: each file read from disk into memory before the call (so their "start" is the memory with the file read), the time and the longest gap the median of 11 runs, the abort of 5. The time columns of the other rows were measured with other work running on the machine, which gives higher figures than this. The two rows on document metadata use the long-text files of `test/metadata-text.test.ts`; the longest gap of the XMP row is zlib's inflation of its stream, the single step named under "Running out of time or memory" above.

| File | Size | Time | Longest gap | Abort at 200 ms took effect | Peak RSS (start), over two runs | Result |
| --- | --- | --- | --- | --- | --- | --- |
| many cross-reference streams with large /Index | 0.0 MB | 4 ms | 4 ms | done before | 98 MB (96) | `LIMIT_EXCEEDED` maxObjects |
| many definitions of one object, referred to many times | 0.7 MB | 108 ms | 12 ms | done before | 150 MB (101) | inspected |
| one array of 4.9 million empty dictionaries † | 19.6 MB | 27 ms | 10 ms | done before | 149 MB (99) | `LIMIT_EXCEEDED` maxObjectValues |
| stream data full of headers that open unterminated strings | 19.0 MB | 186 ms | 100 ms | done before | 203 MB (150) | `LIMIT_EXCEEDED` maxObjects |
| stream data full of headers that open strings closed only at the end | 9.9 MB | 139 ms | 56 ms | done before | 172 MB (124) | `LIMIT_EXCEEDED` maxObjects |
| stream data full of headers that open hex strings closed only at the end | 18.0 MB | 178 ms | 102 ms | done before | 199 MB (148) | `LIMIT_EXCEEDED` maxObjects |
| twenty objects of 99 000 empty dictionaries † | 7.9 MB | 441 ms | 13 ms | 7 ms | 376 MB (76) | inspected |
| object streams decompressing to 100 MB of spaces | 0.1 MB | 508 ms | 122 ms | 0 ms | 271 MB (115) | `LIMIT_EXCEEDED` maxInflateBytes |
| a /Prev chain of 300 000 empty tables | 14.8 MB | 64 ms | 57 ms | done before | 201 MB (198) | `LIMIT_EXCEEDED` maxSections |
| 20 000 cross-reference streams found one through another | 4.8 MB | 363 ms | 19 ms | 1 ms | 239 MB (131) | `LIMIT_EXCEEDED` maxSections |
| 124 000 one-object object streams | 11.8 MB | 1273 ms | 55 ms | 0 ms | 389 MB (158) | inspected |
| one comment of 19 MB | 19.0 MB | 190 ms | 30 ms | done before | 152 MB (150) | inspected |
| a string of 19 MB of nested parentheses | 19.0 MB | 194 ms | 131 ms | done before | 386 MB (151) | inspected |
| a name of 19 MB as a dictionary key | 18.9 MB | 128 ms | 64 ms | done before | 103 MB (97) | inspected |
| a name of 19 MB with a vertical tab in it, as a key (read the pdf.js and the qpdf way) | 18.9 MB | 186 ms | 121 ms | 1 ms | 103 MB (97) | inspected |
| ten `%trailer` lines, then a name of 19 MB (read once for each) | 18.9 MB | 612 ms | 63 ms | 0 ms | 103 MB (97) | inspected |
| a number of 19 MB in an object stream | 18.9 MB | 158 ms | 63 ms | done before | 103 MB (97) | inspected |
| a string of 19 MB of escapes readers read differently (`\q`) | 18.9 MB | 120 ms | 62 ms | done before | 103 MB (97) | inspected |
| an /Info title of 19 MB in PDFDocEncoding (bytes that decode to characters outside Latin-1) † | 18.9 MB | 84 ms | 36 ms | done before | 210 MB (97) | inspected |
| an XMP stream that inflates to 20 MB of UTF-16 CJK text † | 17.15 MB | 85 ms | 52 ms | done before | 217 MB (94) | inspected |
| 600 definitions behind one /EF, each to 90 000 entries † | 1.3 MB | 88 ms | 20 ms | done before | 161 MB (62), the largest of 32 runs | inspected |
| an array of 400 000 comments ended by CR only | 0.8 MB | 12 ms | 10 ms | done before | 98 MB (97) | inspected |
| 400 000 comments ended by CR only between objects | 0.8 MB | 15 ms | 10 ms | done before | 98 MB (97) | inspected |
| 300 000 headers with CR-only comments between their tokens | 3.0 MB | 117 ms | 14 ms | done before | 169 MB (99) | `LIMIT_EXCEEDED` maxObjects |
| a cross-reference table of 200 000 entries with CR-only comments between them | 4.2 MB | 90 ms | 12 ms | done before | 153 MB (108) | inspected |
| 500 000 nested dictionaries followed by stream without an end of line † | 5.5 MB | 37 ms | 9 ms | done before | 113 MB (72) | `LIMIT_EXCEEDED` maxObjectValues |
| 20 000 objects with nested streams and a four-way /Length | 3.6 MB | 245 ms | 20 ms | 0 ms | 220 MB (107) | `LIMIT_EXCEEDED` maxValues |
| a stream with /Length by reference and 2 million 'endstrea ' in the file | 18.9 MB | 93 ms | 79 ms | done before | 158 MB (150) | `LIMIT_EXCEEDED` maxObjects |
| a comment line, then 4.75 million ' obj' | 19.0 MB | 68 ms | 42 ms | done before | 201 MB (150) | `LIMIT_EXCEEDED` maxObjects |
| 1.9 million short comment lines, each followed by 'obj' | 13.3 MB | 73 ms | 25 ms | done before | 185 MB (134) | `LIMIT_EXCEEDED` maxObjects |
| 3.8 million '%obj' lines ended by CR | 19.0 MB | 39 ms | 11 ms | done before | 201 MB (150) | `LIMIT_EXCEEDED` maxObjects |
| a number, 9.5 million '%' lines, then obj | 19.0 MB | 270 ms | 104 ms | 0 ms | 154 MB (150) | inspected |
| 1.2 million '(%) 7 %c' lines, each followed by '0 obj' | 18.0 MB | 138 ms | 39 ms | done before | 201 MB (148) | `LIMIT_EXCEEDED` maxObjects |
| 2.4 million '1 %2' lines, each followed by '0 obj' | 17.6 MB | 177 ms | 39 ms | done before | 242 MB (146) | `LIMIT_EXCEEDED` maxObjects |
| digits, % and obj soup | 18.0 MB | 189 ms | 11 ms | done before | 554 MB (537) | `LIMIT_EXCEEDED` maxObjects |
| 800 000 tiny objects | 19.9 MB | 214 ms | 70 ms | 0 ms | 252 MB (208) | `LIMIT_EXCEEDED` maxObjects |
| an embedded XML file: 1.7 million attributes in one tag | 3.9 MB | 1177 ms | 33 ms | 0 ms | 318 MB (283) | inspected |
| an embedded XML file: a name of 19 MB | 0.0 MB | 42 ms | 13 ms | done before | 167 MB (151) | inspected |
| an embedded XML file: 2.7 million nested elements | 0.0 MB | 293 ms | 14 ms | 0 ms | 167 MB (151) | inspected |
| an embedded XML file: a comment of 19 MB | 0.0 MB | 28 ms | 10 ms | done before | 167 MB (151) | inspected |
| an embedded XML file: an attribute value of 3.8 million &amp; | 0.0 MB | 216 ms | 15 ms | 0 ms | 170 MB (151) | inspected |
| an embedded XML file: 9.5 million &a, then ; | 0.0 MB | 32 ms | 13 ms | done before | 168 MB (151) | inspected |
| an embedded XML file: 3 million processing instructions | 0.0 MB | 166 ms | 14 ms | done before | 173 MB (148) | inspected |
| an embedded XML file: 1.4 million CDATA sections | 0.0 MB | 103 ms | 14 ms | done before | 175 MB (148) | inspected |
| an embedded XML file: 9.5 million ]] in text | 0.0 MB | 88 ms | 13 ms | done before | 168 MB (151) | inspected |
| an embedded XML file: 4.7 million characters outside the BMP | 0.0 MB | 94 ms | 20 ms | done before | 167 MB (150) | inspected |
| an XMP packet: 10 000 namespace declarations on the root, 150 000 elements | 0.1 MB | 70 ms | 11 ms | done before | 101 MB (98) | inspected |
| an XMP packet: 200 000 nested elements, each declaring a namespace | 0.0 MB | 235 ms | 13 ms | 0 ms | 122 MB (111) | inspected |
| an XMP packet: 300 000 descriptions with an invoice property | 0.1 MB | 413 ms | 16 ms | 4 ms | 191 MB (145) | inspected |
| an embedded XML file of 1 MB given by 20 000 file specifications | 3.1 MB | 264 ms | 19 ms | 3 ms | 258 MB (134) | inspected |
| five embedded XML files decompressing to 19 MB each | 0.2 MB | 1543 ms | 16 ms | 0 ms | 260 MB (151) | inspected |
| a name tree 62 levels deep over 18 000 keys of 1 000 bytes | 18.5 MB | 250 ms | 87 ms | 0 ms | 323 MB (188) | inspected |
| one long string by reference as every name-tree key (4000 uses) | 0.1 MB | 16 ms | 10 ms | done before | 102 MB (96) | inspected |
| one long string by reference as both /Limits of every leaf (4000 uses) | 0.5 MB | 68 ms | 12 ms | done before | 137 MB (106) | inspected |
| one long string by reference as /F and /UF of every file specification (4000 uses) | 0.5 MB | 67 ms | 10 ms | done before | 138 MB (105) | inspected |
| one long date by reference in the /Params of every stream (4000 uses) | 0.9 MB | 116 ms | 11 ms | done before | 184 MB (120) | inspected |
| one stream with a large dictionary given by every file specification (4000 uses) | 0.8 MB | 130 ms | 28 ms | done before | 153 MB (107) | inspected |
| one large /EF dictionary by reference in every file specification (4000 uses) | 0.7 MB | 120 ms | 23 ms | done before | 154 MB (107) | inspected |
| one large /Kids array by reference in every node of the name tree (4000 uses) | 0.3 MB | 69 ms | 10 ms | done before | 139 MB (106) | inspected |
| one large /Names array by reference in every leaf of the name tree (2000 uses) | 0.4 MB | 99 ms | 21 ms | done before | 154 MB (100) | inspected |
| one large /AF array by reference, and many file attachment annotations (15000 uses) | 0.7 MB | 60 ms | 29 ms | done before | 152 MB (97) | inspected |
| a name tree as deep as maxDepth, every node with one long string by reference as its /Limits (4000 uses) | 0.4 MB | 56 ms | 9 ms | done before | 120 MB (106) | inspected |

The seven rows of a long name, number, string of escapes and metadata text are files of `test/long-tokens.test.ts` and `test/metadata-text.test.ts`, measured the same way after names and numbers written in more than 4,096 bytes began to be read without their decoded value and metadata text began to be decoded without a string built per character. Before, the first name held the event loop for about a second and took 1.1 GB (2.4 GB over 8.9 s with the ten trailer lines before it), because the name was built one character at a time; the number held it for 164 ms; the string of escapes took 490 MB for the offsets of its escapes; the /Info title held the event loop for 1.2 s and took 892 MB, and the XMP stream 0.8 s and 1.4 GB, each text decoded one character at a time. `readMetadata()` returns that text without copying it, so reading it adds no second copy. The rows of files full of `obj` keywords were measured again after the keywords began to count against `maxObjects`: those files are now refused within 40 to 190 ms, where they took up to a second and up to 571 MB. The two rows that the counts of the section keywords and of the ends of stream data move were measured again as well.

What a file can still cost under the default limits, measured as the resident memory (the high-water mark) and the heap (the highest `heapUsed` sampled every millisecond) of one inspection in a fresh process, both absolute and from the same runs, one process reading one file with nothing else held (the largest of 5 fresh processes, or, where a file was measured in more than one set of 5, the largest over all of them; after one inspection of a 19.9 MB file of plain text and two collections, the process still held 168 MB, the largest of 5 fresh processes). Measured again for this release under Node 26.13.1 on an Apple-silicon laptop with nothing else running, except the peak RSS of the rows marked *, which is from an earlier measurement and above every run of this release on a file of the row's description (for some of these rows the file of the earlier measurement was not kept, and the file measured for this release was rebuilt from the description); their heap is from this release's runs.

| File of 19.9 MB | Peak RSS | Heap at the peak | Result |
| --- | --- | --- | --- |
| ` obj` repeated (5 million keywords) | 157 MB | 46 MB | `LIMIT_EXCEEDED` maxObjects |
| `1 0 obj ` repeated (2.5 million headers) | 163 MB | 39 MB | `LIMIT_EXCEEDED` maxObjects |
| object headers written out over several lines, more than 250 000 of them | 176 MB | 47 MB | `LIMIT_EXCEEDED` maxObjects |
| 240 000 `obj` keywords, the rest padding | 161 MB | 51 MB | inspected |
| 250 000 `obj` keywords, each under 20 comment lines, the rest padding * | 200 MB | 43 MB | inspected |
| 250 000 `obj` keywords in stream data, each after a header that reads two ways | 163 MB | 39 MB | `LIMIT_EXCEEDED` maxObjects |
| 240 000 object headers, the rest padding | 274 MB | 121 MB | inspected |
| `endstream` repeated (2 million) | 112 MB | 11 MB | `LIMIT_EXCEEDED` maxObjects |
| `startxref` repeated (2 million) * | 122 MB | 8 MB | `LIMIT_EXCEEDED` maxSections |
| `trailer` repeated (2.5 million) * | 119 MB | 8 MB | `LIMIT_EXCEEDED` maxSections |
| `xref` repeated (4 million) * | 118 MB | 7 MB | `LIMIT_EXCEEDED` maxSections |
| 9 999 each of `xref`, `trailer` and `startxref` and 249 999 `endstream`, the rest padding * | 134 MB | 12 MB | inspected |
| a small file whose one object stream decompresses to 20 MB of `endstream` after a `stream` keyword * | 212 MB | 7 MB | inspected |
| 9 999 `%trailer` lines, then comment lines * | 123 MB | 8 MB | `TIMEOUT` at the time limit |
| 9 999 `%trailer` lines, then comment lines and one trailer dictionary * | 123 MB | 8 MB | `TIMEOUT` at the time limit |
| 9 999 `%trailer` lines, then lines of spaces and one trailer dictionary * | 123 MB | 8 MB | `TIMEOUT` at the time limit |
| 9 999 trailer dictionaries in comments, each with a /Prev into the comment lines after them * | 124 MB | 8 MB | `TIMEOUT` at the time limit |
| 9 999 `%trailer` lines, then one line of SP and HT without a line end and one trailer dictionary * | 123 MB | 8 MB | `TIMEOUT` at the time limit |
| 9 999 `%trailer` lines, then comment lines up to the end of the file * | 123 MB | 8 MB | `TIMEOUT` at the time limit |

The six `TIMEOUT` rows read each trailer keyword's dictionary, and every read skips the long run after the keywords again: they spend the whole time limit (10.0 to 10.06 s in every run) and give the event loop its turns while they run (the longest wait between two turns was 35 to 72 ms, one read across the run); an abort ends them at the next turn. Before these keywords were counted, in an earlier release, a file full of `xref`, `startxref`, `trailer` or `endstream` took 266 to 387 MB. The search for the end of stream data inside a decompressed object stream is bounded by `maxStreamBytes`, not by a count, which is the last row. With the keywords bounded, the most a file within the limits costs is a file of real object definitions and their values, and its memory follows `maxObjects` and `maxValues`. Definitions alone take 281 MB of resident memory (157 MB of heap) for 249 990 objects, just under the default of 250 000 (object headers only), and 181 MB (86 MB of heap) for 99 990. Values add to that by kind: over an integer, each name takes 36 bytes of resident memory more, each empty array 43.1, each empty dictionary 92.9 and each one-byte string 408.1 (measured as 249 987 objects of seven values of one kind, 1 749 909 values of the kind and 1 999 896 values in all, just under the default `maxValues` of 2 000 000; each the largest difference between a run of that file and the run of the same file of seven integers, over 5 pairs of fresh processes). Together, at the defaults, 249 990 objects of seven one-byte strings each take 993 MB of resident memory (773 MB of heap); at `maxObjects` 100 000 and `maxValues` 1 000 000, 99 990 objects of nine one-byte strings take 560 MB (413 MB of heap). 250 000 objects that are small dictionaries, and the total for 2 000 000 values of one kind, were not measured for this release. A member of an object stream filed again under the number of a compressed-object entry is one more definition and costs about what one does; the memory of a file of such copies was not measured for this release. These figures were measured in a fresh Node 26.13.1 process on an Apple-silicon laptop, one process reading one file with nothing else held, as resident memory (the high-water mark) and heap (the highest `heapUsed` sampled every millisecond) in the same runs, each the largest of 5 fresh processes, or of every set of 5 where a file was measured more than once. A caller with a memory budget sets `maxObjects` and `maxValues` from it. Each is the largest of the runs measured, not a guarantee: another run, machine or Node version can take more, so a memory bound that ends a process should leave head room above it. A caller who raises `maxObjects` raises the bound on `obj` keywords and on ends of stream data with it; what a file of `obj` keywords takes at such a setting was not measured for this release.

For the time columns each file was inspected twice in one fresh process (once to measure time and the longest event-loop gap, once with an abort fired at 200 ms); inspected twice in one process, the largest growth of resident memory over the start is 508 MB (the largest of 5 fresh processes, one process reading one file with nothing else held, Node 26.13.1 on an Apple-silicon laptop). The longest step among those files is scanning a 19 MB string (131 ms); a name, a number or a metadata text of 19 MB takes at most about 0.9 times that (a name with a vertical tab, which is read two ways), and memory in proportion to the file; the slowest file took 1.27 s, and 1.54 s with embedded files to measure and check (about 95 MB of XML); an abort took effect at most 4 ms after `abort()` ran. The rows of files with many uses of one shared value (a string, a dictionary or an array given by reference thousands of times) show that the description reads each shared value once: each takes 1.0 to 2.1 times as long as 0.1.0 takes to open the same file, in proportion to the file, not to the number of uses. [docs/server.md](docs/server.md) explains why a child process is the setup that contains memory exhaustion. Lower `maxValues` and `maxObjects` to lower these. An XMP packet in which no invoice namespace is written out is not parsed beyond the check of its text for one; on 94 published files without one, `readMetadata()` itself (measured after `open()`) costs what it did in 0.1.0, 0.7 ms for all of them; on 257 with one, reading the declaration adds a few microseconds a file (2.5 to 3.1 ms in 0.1.0, 3.6 to 4.2 ms now, for all of them). Opening a file costs more than in 0.1.0, for the checks behind `complete` and the measuring of the files: typically about 11 to 19 % more for a file without embedded files and about 30 % more for a published e-invoice (see above), against the worst cases above. Every search over the input inside a loop (the end of a comment, the start of stream data, `endstream`, headers, keywords, trailers, hex strings, strings) reads no further than what it consumes or uses a list built once, so the work is linear in the size of the file, apart from the skip over whitespace and comments, which a loop may repeat over one long run (see the threat model above). In an embedded XML file and the XMP packet, every search, slice and pattern test goes through one scanner that names the end of what it may read and charges what it touches to a counter: the counter drives the time limit, the abort and the turns of the event loop, and a document whose check would pass 32 units of work per character (plus a fixed base) is reported as not well-formed, or gives no e-invoice declaration. The budget tests require each of these files to end within 3 s and to settle within 300 ms of an abort fired at 200 ms.

## Supported versions

Until 1.0, security fixes go into the latest published version only. After 1.0, the latest minor release of the current major version receives security fixes.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |
