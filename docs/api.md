# API reference

```ts
import { open, inspect, defaultLimits, PdfToolsError } from '@inkvero/pdf-tools';
import type {
  PdfDoc, Inspection, Metadata, EInvoiceClaim, EmbeddedFiles, EmbeddedFile, OpenOptions, Limits, ActiveKind,
  ActiveCounts, PageSize, InfoField, PdfToolsErrorCode, PdfToolsErrorDetails,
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

Any prefix bound to one of the namespaces counts, with the properties written as elements or as attributes. The
namespace is compared without regard to case (early Factur-X samples spell it in lower case). Values are trimmed;
entities in them are not decoded. Comments are skipped. Order-X (`urn:factur-x:pdfa:CrossIndustryDocument:1p0#`)
declares an order, not an invoice, and is not read.

`eInvoice` is `null` when the packet declares no invoice, and also when it does not say one thing for sure:
properties in more than one of the namespaces, one property given twice with different values, an invoice
namespace bound as the default namespace, a prefix bound both to an invoice namespace and to another one, a value
that holds markup, or a packet with a CDATA section, a DOCTYPE or a tag that does not end.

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
| `xml` | `null \| { wellFormed, doctype, root }`: for a file whose declared media type is XML (`text/xml`, `application/xml` or one ending in `+xml`, in any case) and whose data was decoded, the result of a strict check (see below); `null` otherwise |

`xml`:

| Field | |
| --- | --- |
| `wellFormed` | `boolean`: the data is a well-formed XML 1.0 document with no DOCTYPE |
| `doctype` | `boolean`: the data has a DOCTYPE declaration; a document with one is never reported as well-formed (its internal subset is not read: no entity is expanded, no external subset fetched) |
| `root` | `null \| { name, namespace }`: when the document is well-formed, the root element's local name and namespace URI (`null` for none). Text from the file |

The check reads the bytes as UTF-8 (with or without a byte order mark) or as UTF-16 with a byte order mark; bytes
that are not valid in that encoding, or an XML declaration that names another encoding, are not well-formed. It
requires: an XML declaration, if any, at the very start, with version `1.0` (XML 1.1 is not accepted), then
optionally `encoding` and `standalone`; legal characters (the Char production) and names (the Name production);
exactly one root element, with only comments, processing instructions and whitespace around it; matching start and
end tags; attributes quoted, unique in their element, without `<`; only the five predefined entities and character
references to legal characters; no `]]>` in character data; comments without `--` inside; no processing instruction
named `xml` in any case; CDATA sections only inside the root element. Of namespaces, only the root's prefix is
resolved, through the `xmlns` and `xmlns:prefix` attributes of the root itself (`xml` is predefined); an unbound
prefix there, or a root name that is not a qualified name, is not well-formed. The rest of the document is not
checked against namespaces, and no schema is applied. The work is linear in the size of the data (no recursion:
100 000 levels of nesting are read like any other document) and checks the time limit as it goes; a malformed
document is `wellFormed: false`, never an error. `complete` does not depend on `xml`.

Each file is decoded only to measure it (and to check it, for XML), and its data is not kept. Decoding counts against `maxStreamBytes` and
`maxInflateBytes`; a file over them, or damaged, has `size: null` and never makes `open` fail. After one file that
cannot be decoded, no further file is decoded (their sizes are `null` too), so that many of them cannot add up.

`complete` is `true` only when all of these hold:

- the files described are exactly the embedded files `inspect().active.embeddedFile` counts, and `active.unresolved`
  is 0;
- the file did not need repair (`structure.repaired` is `false`);
- every object read on the way (the catalog, the name tree, the `/AF` array, each file specification and the object
  that holds it, each `/EF` dictionary and stream, and every object a value used is referred through) has one
  definition only, found through the cross-reference chain, and no second reading of its syntax that differs; and
  every trailer names the same catalog;
- no key read is repeated in its dictionary (`/EF`, `/F`, `/UF`, `/AFRelationship`, `/Type`, `/Subtype`,
  `/Length`, `/Filter`, `/DecodeParms`, `/Names`, `/Kids`, `/EmbeddedFiles`, `/AF`);
- each file specification has a name, and `/F` and `/UF` give the same one; it has no `/DOS`, `/Mac`, `/Unix`,
  `/RF` or `/FS`; its `/EF` holds only `/F` and `/UF`, both references, leading to one stream; its `/Type`, if any,
  is `/Filespec`;
- the name tree is made of dictionaries without loops, no deeper than `maxDepth`, each node with `/Kids` or
  `/Names` but not both; it lists each file specification once, under the file's name; it and `/AF` list only file
  specifications described here, `/AF` each once;
- each stream is given by one file specification only, has no `/F`, `/FFilter` or `/FDecodeParms` (data in another
  file), its `/Type`, if any, is `/EmbeddedFile`, its `/Length` matches its data (up to an end of line before
  `endstream`), and it was decoded (`size` is not `null`);
- no dictionary with `/EF` is found in a definition that is not in force.

When `complete` is `false`, another reader may see other files or other values: do not rely on `files`.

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
