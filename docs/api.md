# API reference

```ts
import { open, inspect, defaultLimits, PdfToolsError } from '@inkvero/pdf-tools';
import type {
  PdfDoc, Inspection, Metadata, EInvoiceClaim, EmbeddedFiles, EmbeddedFile, XmlCheck, OpenOptions, Limits,
  ActiveKind, ActiveCounts, PageSize, InfoField, PdfToolsErrorCode, PdfToolsErrorDetails,
} from '@inkvero/pdf-tools';
```

## `open(bytes, options?): Promise<PdfDoc>`

Reads the whole file under the limits and resolves to a `PdfDoc`. Rejects with a `PdfToolsError` for every
problem.

- `bytes`: a `Uint8Array` (a Node `Buffer` is one). It is copied first, so changing it while the call runs changes
  nothing. Anything else is `INVALID_ARGUMENT` with `details.path` `'bytes'`.
- `options` (`OpenOptions`, optional, a plain object; an unknown key is `INVALID_ARGUMENT`):
  - `limits?: Partial<Limits>`: changes to the default limits.
  - `signal?: AbortSignal`: stops the call with `ABORTED` at its next checkpoint. An already aborted signal rejects
    at once.
  - `password?: string`: the user or owner password of an encrypted file. Without one, only the empty password is
    tried. A password that does not fit is `WRONG_PASSWORD`, unless the file opens without one.

## `inspect(bytes, options?): Promise<Inspection>`

`open(bytes, options)`, then `doc.inspect()`.

## `PdfDoc`

| Member | |
| --- | --- |
| `pageCount: number` | the number of pages |
| `inspect(): Inspection` | a fresh copy of the inspection |
| `readMetadata(): Metadata` | a fresh copy of the metadata text |
| `readEmbeddedFiles(): EmbeddedFiles` | a fresh copy of the description of the embedded files |

The methods do no further parsing; everything was read by `open`.

## `Inspection`

| Field | Type | |
| --- | --- | --- |
| `version` | `string` | the header's version (`'1.7'`), or the catalog's `/Version` when that is later |
| `pages` | `number` | pages, counted in the page tree (not taken from `/Count`) |
| `pageSizes` | `PageSize[]` | for each page: `w` and `h` of the media box in points (before rotation), `rotate` 0, 90, 180 or 270; inherited values are applied, a missing media box is US Letter |
| `encrypted` | `null \| { revision, userPassword }` | the security handler revision (2 to 6), and whether a password is needed to open the file |
| `pdfa` | `null \| { part, conformance }` | the PDF/A part (1 to 4) and conformance (`'A'`, `'B'`, `'U'`, `'F'`, `'E'` or `null`) the XMP metadata declares; not validated |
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
| `repaired` | something had to be tolerated to read the file: a wrong `startxref` or shifted offsets, cross-reference entries that lead to nothing or to another object, an object that cannot be parsed (kept as undecodable), junk between objects, a stream whose `/Length` is wrong, an object without `endobj`, a cross-reference chain that loops or is missing, a missing catalog reference |

`ActiveCounts` has one number for each `ActiveKind`: `javascript`, `launch`, `uri`, `submitForm`, `importData`,
`embeddedFile`, `xfa`, `richMedia`, `openAction`, `additionalActions`, `goToRemote`, `goToEmbedded`, `media`,
`threeD`, `unresolved` (a reference in an action position that could not be followed; treat it as active). The
README lists what each counts and which action types are active.

The inspection never holds text from the file.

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

The properties are read as an RDF reading gives them to the document: those of an `rdf:Description` directly under
`rdf:RDF` (the rdf namespace recognised by its URI, under any prefix) that is about the document (`rdf:about`
absent or empty, no `rdf:ID` or `rdf:nodeID`), written as its attributes or as its child elements with a plain text
value (no child elements or comments, no attribute but `xml:lang`). Prefixes are resolved in scope: a binding on the
element or one of its ancestors. A property nested in the value of another property, one about another resource,
and a typed node are not the document's. The namespaces are compared exactly (a namespace in another case is
another namespace). Values are the text as an XML parser reports it: the five predefined entities and character
references decoded, white space kept (not trimmed). Order-X (`urn:factur-x:pdfa:CrossIndustryDocument:1p0#`)
declares an order, not an invoice, and is not read.

`eInvoice` is `null` when the packet declares no invoice, and also when it does not say one thing for sure:
properties in more than one of the namespaces, one property given twice with different values, a packet that is not
well-formed XML (the check of embedded XML files, which reads no DTD) or that holds a CDATA section, an unbound
prefix or more than one `rdf:RDF`, or a property element that is not a plain text value.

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

The check reads the bytes as UTF-8 (with or without a byte order mark) or as UTF-16 with a byte order mark; bytes
that are not valid in that encoding, or an XML declaration that names another encoding, are not well-formed. It
requires: an XML declaration, if any, at the very start, with version `1.0` (XML 1.1 is not accepted), then
optionally `encoding` and `standalone`; legal characters (the Char production) and names (the Name production);
exactly one root element, with only comments, processing instructions and whitespace around it; matching start and
end tags; attributes quoted, unique in their element, without `<`; only the five predefined entities and character
references to legal characters; no `]]>` in character data; comments without `--` inside; no processing instruction
named `xml` in any case; CDATA sections only inside the root element. Of namespaces, only the root's prefix is
resolved, through the `xmlns` and `xmlns:prefix` attributes of the root itself (`xml` is predefined); an unbound
prefix there, a root name that is not a qualified name, or a root namespace with white space around it (readers
report it differently: saxes trims it, libxml2 keeps it) is not well-formed. The rest of the document is not
checked against namespaces, and no schema is applied. The work is linear in the size of the data (no recursion:
100 000 levels of nesting are read like any other document) and checks the time limit as it goes; a malformed
document is `wellFormed: false`, never an error. `complete` does not depend on `xml`.

Each file is decoded only to measure it (and to check it, for XML), and its data is not kept. Decoding counts against `maxStreamBytes` and
`maxInflateBytes`; a file over them, or damaged, has `size: null` and never makes `open` fail. After one file that
cannot be decoded, no further file is decoded (their sizes are `null` too), so that many of them cannot add up.

`complete` is `true` only when all of these hold. Each is a way in which readers were seen, or can be expected, to
read the same file differently; the description is conservative, and a file it cannot vouch for is not complete.

The file as a whole:

- the files described are exactly the embedded files `inspect().active.embeddedFile` counts, and `active.unresolved`
  is 0;
- the file did not need repair (`structure.repaired` is `false`);
- every trailer names the same catalog (`/Root`, once each), and either none has `/Encrypt` or all name the same
  encryption dictionary; in an encrypted file, all give the same first `/ID`; and every `/ID` is an array of two
  strings, neither a hex string with a character that is neither a hex digit nor white space (pdf.js skips it, qpdf
  refuses the `/ID`);
- the catalog's `/Pages` is a page tree node (a dictionary, not a stream, with `/Type /Pages`);
- no cross-reference stream says its data is in another file (`/F`, `/FFilter`, `/FDecodeParms`), each has
  `/Type /XRef` and a `/Length` that fits its data, and each holds exactly as much data as its entries declare;
- every cross-reference table entry is written as ten digits, five digits and `n` or `f`, with single spaces between
  them and an end of line after (qpdf rebuilds a table otherwise), and no trailer has syntax that pdf.js and qpdf
  read differently;
- in an encrypted file, the encryption dictionary has one reading, `/Filter /Standard`, whole numbers `/V`, `/R` and
  `/P` (a version that goes with the revision: 1 with 2; 1, 2 or 3 with 3; 4 with 4; 5 with 5 and 6), a boolean `/EncryptMetadata` if any, a key `/Length` (if any) of 256 for version 5 and a multiple of 8 from 40
  to 128 otherwise, `/O` and `/U` of 32 bytes (revisions 2 to 4) or 48 bytes with `/OE` and `/UE` of 32 bytes and,
  for revision 6, `/Perms` of 16 bytes (hex strings with no character but hex digits and white space); every crypt
  filter it names (`/StmF`, `/StrF`, `/EFF`) is `/Identity` or one
  that `/CF` defines with `/CFM` `/None`, `/V2`, `/AESV2` or `/AESV3`; and an `/EFF`, if any, is the same as
  `/StmF` (readers that ignore `/EFF` decrypt embedded files with `/StmF`);
- when a file is counted: no object in force has a header that gives another generation than its cross-reference
  entry, no reference in a definition in force has another generation than its object, and no dictionary with
  `/EF` is found in a definition that is not in force (another revision, a hidden or a free object).

Every object read on the way (the catalog, the root of the page tree, the `/Names` dictionary, every name-tree node, the `/AF` array, each file
specification and the object that holds it, each `/EF` dictionary and stream, the encryption dictionary, and every
object a value used is referred through):

- has one definition only, not one pdf.js gives up on, and no syntax that pdf.js and qpdf read differently (a key
  that is not a name, a key without a value, a vertical tab), even where both readings hold the same entries;
- has a header written as every reader reads it (the numbers, then `obj`, with only spaces, tabs and ends of line
  between them: pdf.js takes a vertical tab or a form feed as part of a token);
- is the one an in-use cross-reference entry leads to, and the references to it, its header and its entry (written
  with a 10-digit offset and a 5-digit generation) give one generation (0 for a member of an object stream);
- if it lies in an object stream, that stream does not say its data is in another file.

In every dictionary read, no key read is repeated (`/EF`, `/F`, `/UF`, `/AFRelationship`, `/Type`, `/Subtype`,
`/Length`, `/Filter`, `/DecodeParms`, `/DP`, `/Names`, `/Kids`, `/Limits`, `/EmbeddedFiles`, `/AF`, `/Root`,
`/Encrypt`, `/ID` and the entries of the encryption dictionary). The catalog's `/Names` is a dictionary and its
`/AF` an array of dictionaries, if present.

The name tree:

- is made of dictionaries, without loops or shared nodes, no deeper than `maxDepth`; no node has both `/Kids` and
  `/Names`; `/Kids` is an array and `/Names` an array of pairs of a string and a dictionary;
- every node below the root has `/Limits`, and every `/Limits` is two strings in order, with every key below the
  node within them;
- its keys are in strictly increasing byte order across the tree (so each is there once), and no two decode to the
  same text (pdf.js keeps one attachment per key);
- it lists each file specification once, under the file's name; it and `/AF` list only file specifications
  described here (`/AF` may list one more than once: no reader shows a repeat differently).

Each file specification:

- has a name: `/UF` or `/F`, a string, and when both are present the same text; its `/AFRelationship`, if any, is a
  name; it has no `/DOS`, `/Mac`, `/Unix`, `/RF` or `/FS`; its `/Type`, if any, is `/Filespec`;
- its names, and the name-tree key it is listed under, are strings every reader decodes to the same text: not with a
  UTF-16LE byte order mark (`FF FE`), not UTF-16BE of an odd length or with an unpaired surrogate, not a UTF-8 byte
  order mark before bytes that are not UTF-8, without the undefined PDFDocEncoding codes 0x7F, 0x9F and 0xAD, and
  holding no control character (C0, DEL, C1: some readers drop a NUL or a language escape and what follows), no
  backslash (some readers show it as a path separator), and, written as a hex string, no character that is neither
  a hex digit nor white space;
- its `/EF` is a dictionary that holds only `/F` and `/UF`, both references, leading to one stream (if they lead to
  two, both are listed, and the report is not complete).

Each stream:

- is given by one file specification only, through a reference to the stream itself (not through a chain);
- has no `/F`, `/FFilter` or `/FDecodeParms` (data in another file), not both `/DecodeParms` and `/DP`, and no
  `/Crypt` filter in any form; its `/Type`, if any, is `/EmbeddedFile`, and its `/Subtype`, if any, a name;
- has a `/Filter`, if any, written directly as a name or an array of names, and no decode parameters: `/DecodeParms`
  and `/DP` absent, null or an array of nulls. pdf.js and qpdf apply parameters differently in many shapes (a
  predictor over a partial last row, parameters that do not have the shape of `/Filter`, indirect or non-integer
  values, `/DP`), and an attached file never needs them;
- has a `/Length` that matches its data (up to an end of line before `endstream`); when a second reading of the
  stream holds that end of line too (with a `/Length` by reference), compressed data must decode to the same bytes
  from both readings, and unfiltered data differs in size by that end of line for a reader that ignores `/Length`
  (pdf.js and qpdf use it);
- was decoded (`size` is not `null`), and ASCIIHex data in it has an even number of digits (pdf.js drops an odd
  last digit, the standard reads it as followed by 0).

When `complete` is `false`, another reader may see other files or other values: do not rely on `files`.

Files that are fine but report `complete: false` by these rules, so that a caller is not surprised:

- a file with an incremental update that rewrites anything the description reads (a signature, or an edit by some
  invoice toolkits, often rewrites the catalog): the object then has two definitions;
- an encrypted file that is also linearised: its first-page trailer and its main trailer differ on `/Encrypt`;
- a file that needed repair, for example one whose stream lengths are wrong.

## `Limits` and `defaultLimits`

| Limit | Default | |
| --- | --- | --- |
| `maxBytes` | 20 000 000 | size of the input, checked before anything is parsed |
| `maxPages` | 2 000 | pages |
| `maxObjects` | 250 000 | object definitions read (every revision, every object stream, hidden ones); separately, cross-reference entries in all sections together, and nodes of the page tree |
| `maxValues` | 2 000 000 | values parsed, all objects together |
| `maxObjectValues` | 100 000 | values in one object (each object of an object stream counts on its own) |
| `maxSections` | 10 000 | cross-reference sections (tables and streams, also those found only through an offset) |
| `maxInflateBytes` | 100 000 000 | bytes produced by decompression, all streams together |
| `maxStreamBytes` | 20 000 000 | bytes one decompressed stream may have |
| `maxDepth` | 64 | nesting of arrays and dictionaries; length of a chain of references |
| `timeoutMs` | 10 000 | time for the whole call, in milliseconds (at least 1) |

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
| `DAMAGED` | `reason` (fixed words), sometimes `offset` |
| `ENCRYPTED` | `revision` |
| `WRONG_PASSWORD` | `revision` |
| `UNSUPPORTED_SECURITY` | `reason`: `'certificate'`, `'handler'`, `'revision'` or `'method'`; `revision` when known |
| `LIMIT_EXCEEDED` | `limit` (the name of the limit), `value` (the limit in force) |
| `TIMEOUT` | `limit: 'timeoutMs'`, `value` |
| `ABORTED` | |
| `INVALID_ARGUMENT` | `path`, for example `'options.limits.maxPages'` |
| `INTERNAL` | `reason`: the class name of the error that was caught |

Messages and details never hold text from the file.
