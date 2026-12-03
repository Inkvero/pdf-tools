# API reference

```ts
import { open, inspect, defaultLimits, PdfToolsError } from '@inkvero/pdf-tools';
import type {
  PdfDoc, Inspection, Metadata, OpenOptions, Limits, ActiveKind, ActiveCounts, PageSize, InfoField,
  PdfToolsErrorCode, PdfToolsErrorDetails,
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
