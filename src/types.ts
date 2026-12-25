// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

/**
 * Bounds on the work and memory of one `open` or `inspect`. Each is a whole number of at least 0 (`timeoutMs`
 * at least 1). Past one, the call rejects with `PdfToolsError('LIMIT_EXCEEDED')` (`TIMEOUT` for the time),
 * `details.limit` naming the field and `details.value` the limit in force. The defaults suit untrusted
 * uploads of up to 20 MB.
 */
export interface Limits {
  /** Size of the input in bytes. Default 20 000 000. Checked before anything is parsed. */
  maxBytes: number;
  /** Pages the document may have. Default 2 000. */
  maxPages: number;
  /** Object definitions read (in every revision and inside object streams), and, separately, cross-reference entries in all sections together. Default 250 000. */
  maxObjects: number;
  /**
   * Values parsed (numbers, names, strings, arrays, dictionaries...), in every object together. Default
   * 2 000 000. This bounds the memory a file of many small values can take.
   */
  maxValues: number;
  /**
   * Values one object may have (an object stream's objects each count on their own). Default 100 000. This
   * bounds the time one object takes to parse, during which nothing else runs.
   */
  maxObjectValues: number;
  /**
   * Cross-reference sections (tables and streams, also those found only by their offsets) the file may have:
   * one per revision in an ordinary file. Default 10 000.
   */
  maxSections: number;
  /** Bytes produced by decompression, all streams together. Default 100 000 000. */
  maxInflateBytes: number;
  /** Bytes one decompressed stream may have. Default 20 000 000. */
  maxStreamBytes: number;
  /** How deep arrays and dictionaries may nest, and how long a chain of indirect references may be. Default 64. */
  maxDepth: number;
  /** Time for the whole call, in milliseconds. Default 10 000. Bounds the library's work, not the last turn before it resolves. */
  timeoutMs: number;
}

export interface OpenOptions {
  /** Changes to the default limits. */
  limits?: Partial<Limits>;
  /**
   * Stops the work. After `abort()` runs, the call rejects with `ABORTED` and never resolves with data. The
   * library gives the event loop a turn at least every few milliseconds of work and once more before it
   * resolves. An abort sent by a timer or an event during the call takes effect within one step of being due; an
   * abort sent after that last turn comes after the call has resolved. Not promised: honouring an abort the
   * host meant earlier by its own clock but whose `abort()` has not run.
   */
  signal?: AbortSignal;
  /**
   * The password of an encrypted file (the user or the owner password). Without one, only the empty
   * password is tried, which opens files that are protected by an owner password only.
   */
  password?: string;
}

/**
 * The kinds of active content that are counted. Each count is the number of dictionaries of that kind found
 * in the file (see the README for exactly what is counted).
 */
export type ActiveKind =
  | 'javascript'
  | 'launch'
  | 'uri'
  /**
   * The URI actions among `uri` whose address is not an ordinary web or mail link: not a string beginning with
   * `http://`, `https://` or `mailto:`, of bytes 0x21 to 0x7E only and at most 2,048 bytes long.
   */
  | 'uriOther'
  | 'submitForm'
  | 'importData'
  | 'embeddedFile'
  | 'xfa'
  | 'richMedia'
  | 'openAction'
  | 'additionalActions'
  | 'goToRemote'
  | 'goToEmbedded'
  | 'media'
  | 'threeD'
  /** A reference in an action position that could not be followed: treat it as active. */
  | 'unresolved';

export type ActiveCounts = Record<ActiveKind, number>;

export interface PageSize {
  /** Width of the media box in points (1/72 inch), before rotation. */
  w: number;
  /** Height of the media box in points, before rotation. */
  h: number;
  /** Clockwise rotation when shown: 0, 90, 180 or 270. */
  rotate: 0 | 90 | 180 | 270;
}

/** The standard Info dictionary entries. */
export type InfoField = 'Title' | 'Author' | 'Subject' | 'Keywords' | 'Creator' | 'Producer' | 'CreationDate' | 'ModDate' | 'Trapped';

export interface Inspection {
  /** The PDF version: the header's, or the catalog's `/Version` when that is later. */
  version: string;
  /** Number of pages, counted in the page tree. */
  pages: number;
  pageSizes: PageSize[];
  /** `null` for a file that is not encrypted. */
  encrypted: null | {
    /** The standard security handler revision (2 to 6). */
    revision: number;
    /** Whether a password is needed to open the file (`false`: only an owner password is set). */
    userPassword: boolean;
  };
  /** The PDF/A part and conformance the file's XMP metadata declares. Declared, not validated. */
  pdfa: null | { part: 1 | 2 | 3 | 4; conformance: 'A' | 'B' | 'U' | 'F' | 'E' | null };
  structure: {
    /** Revisions: the original file plus each incremental update. */
    revisions: number;
    /** Whether the file has cross-reference streams. */
    xrefStreams: boolean;
    /** Whether the file has object streams. */
    objectStreams: boolean;
    /** Whether the file says it is linearised ("fast web view"). */
    linearized: boolean;
    /** Object definitions that a later definition of the same object replaces (for example in an incremental update). */
    shadowedObjects: number;
    /**
     * Object definitions found only inside other objects' data or at a cross-reference offset, not in the
     * file's normal sequence of objects. A sign of an unusual or crafted file.
     */
    hiddenObjects: number;
    /** Whether the file had to be repaired to be read: junk between objects, wrong stream lengths, a cross-reference chain that loops or is missing, a compressed object whose object stream is not listed as a stream in use holding it (for example redefined or freed by an update), trailers that disagree on `/Encrypt`, or on the file identifier of an encrypted file. */
    repaired: boolean;
    /**
     * Whether the file does not end where a PDF ends: `%%EOF`, then only white space, within its last 1,024 bytes.
     * A hint that the file was cut off (for example by a broken download), not a proof. Bytes after `%%EOF` also
     * make it `true` for a whole file, and a file cut right after an earlier revision's `%%EOF` reads as that older
     * file and gives `false`.
     */
    truncated: boolean;
  };
  metadata: {
    /** The standard Info entries that are present (their values are returned by `readMetadata`, never here). */
    infoFields: InfoField[];
    /** How many other Info entries there are. */
    customInfoFields: number;
    /** Whether the document has an XMP metadata stream. */
    xmp: boolean;
  };
  /** Active content, counted in every object of every revision, including replaced ones and those in object streams. */
  active: ActiveCounts;
}

/**
 * The e-invoice (Factur-X, ZUGFeRD, XRechnung) the XMP metadata declares in the properties of an invoice
 * extension schema. Declared, not validated. Text from the file: treat it as untrusted input.
 */
export interface EInvoiceClaim {
  /**
   * The namespace the properties are in: `'factur-x'` (`urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#`,
   * Factur-X 1.0 and ZUGFeRD 2.1 and later, XRechnung included), `'zugferd-2.0'`
   * (`urn:zugferd:pdfa:CrossIndustryDocument:invoice:2p0#`) or `'zugferd-1.0'`
   * (`urn:ferd:pdfa:CrossIndustryDocument:invoice:1p0#`).
   */
  schema: 'factur-x' | 'zugferd-2.0' | 'zugferd-1.0';
  /** `DocumentType`, for example `'INVOICE'`, or `null` when not given. */
  documentType: string | null;
  /** `DocumentFileName`: the name of the embedded invoice XML, for example `'factur-x.xml'`. */
  documentFileName: string | null;
  /** `Version`, for example `'1.0'`. */
  version: string | null;
  /** `ConformanceLevel`: the profile, for example `'EN 16931'`, `'BASIC'` or `'XRECHNUNG'`. */
  conformanceLevel: string | null;
}

/** Text taken from the file. Treat it as untrusted input. */
export interface Metadata {
  info: Partial<Record<InfoField, string>>;
  /** The XMP packet as text, or `null` when there is none. */
  xmp: string | null;
  /**
   * The e-invoice the XMP packet declares, or `null`: when there is none, and when the packet does not say
   * one thing for sure (properties in two of the namespaces, a property given twice with different values).
   */
  eInvoice: EInvoiceClaim | null;
}

/** One embedded file: text and numbers taken from the file. Treat the text as untrusted input. */
export interface EmbeddedFile {
  /** The file name the file specification gives: `/UF`, else `/F`. `null` when it gives none (or not as a string). */
  name: string | null;
  /** The media type the embedded file stream declares (its `/Subtype`, for example `'text/xml'`), or `null`. */
  mediaType: string | null;
  /** The file specification's `/AFRelationship` (for example `'Data'`, `'Source'`, `'Alternative'`), or `null`. */
  relationship: string | null;
  /** Bytes of the file after decoding. `null` when the data cannot be decoded within the limits, or is damaged. */
  size: number | null;
  /** Whether the document's `/EmbeddedFiles` name tree lists the file specification. */
  inNameTree: boolean;
  /** Whether the catalog's `/AF` array lists the file specification (a file associated with the whole document). */
  inAssociatedFiles: boolean;
  /**
   * For a file whose declared media type is XML (`text/xml`, `application/xml` or one ending in `+xml`) and
   * whose data was decoded: the result of a strict check. `null` otherwise.
   */
  xml: XmlCheck | null;
}

/** The well-formedness of an embedded XML file. */
export interface XmlCheck {
  /** Whether the data is a well-formed XML 1.0 document with no DOCTYPE. */
  wellFormed: boolean;
  /**
   * Whether the data has a DOCTYPE declaration (a document with one is never reported as well-formed: entities
   * and external subsets are not followed).
   */
  doctype: boolean;
  /**
   * The root element, when the document is well-formed: its local name and namespace URI (`null` for no
   * namespace). Text from the file.
   */
  root: { name: string; namespace: string | null } | null;
}

export interface EmbeddedFiles {
  /** The embedded files of the document in force, ordered by the object number of their streams. */
  files: EmbeddedFile[];
  /**
   * Whether `files` is the whole story: it accounts for every embedded file `inspect().active.embeddedFile`
   * counts, nothing is `unresolved`, and every object and entry read on the way has one reading only. When
   * `false`, another reader may see other files or other values: do not rely on `files`.
   */
  complete: boolean;
}

/** An opened PDF. */
export interface PdfDoc {
  readonly pageCount: number;
  /** What the file contains: counts and flags only, never text from the file. */
  inspect(): Inspection;
  /** The document's metadata: text from the file. */
  readMetadata(): Metadata;
  /** The embedded files of the document: text from the file. */
  readEmbeddedFiles(): EmbeddedFiles;
}

/**
 * Bounds on the merged file of one `merge`, besides the `Limits` each input is read under. Each is a whole number
 * of at least 0, checked before the work that would pass it; past one, the call rejects with
 * `PdfToolsError('LIMIT_EXCEEDED')`, `details.limit` naming the field and `details.value` the limit in force.
 */
export interface MergeLimits {
  /** Inputs one call may take. Default 2 000. Checked before any input is read. */
  maxInputs: number;
  /** Pages of the merged file, blank pages added by `padToEven` included. Default 20 000. Checked before an input's pages are copied. */
  maxMergedPages: number;
  /**
   * Objects of the merged file, its catalog and page tree included. Default 2 000 000. Checked as an input's objects
   * are copied, and as `maxMergedBytes` is.
   */
  maxMergedObjects: number;
  /**
   * Bytes of the merged file. Default 500 000 000. Checked as an input's objects are copied (each as it is kept, by
   * what it adds at least), and before they are kept: by `merge` on the part of the file no later input can take away
   * (all but the PDF/A objects and `/Lang`), and on the whole file before it is written; by a merger on the file as it
   * stands.
   */
  maxMergedBytes: number;
}

export interface MergeOptions {
  /** Add a blank A4 portrait page after each input with an odd number of pages. Default `false`. */
  padToEven?: boolean;
  /**
   * `'keep'` (default): the result claims PDF/A-2b when every input allows it (see docs/api.md: each claims PDF/A-2,
   * none is a PDF 2.0 file, and all have the same one output intent); `'drop'`: the result claims no PDF/A level.
   * The claim is carried, not validated.
   */
  pdfa?: 'keep' | 'drop';
  /**
   * Changes to the default limits: those of `Limits` apply to each input on its own (`timeoutMs` to the reading
   * and copying of each input), those of `MergeLimits` to the merged file.
   */
  limits?: Partial<Limits & MergeLimits>;
  /** Stops the whole call, as for `open`. */
  signal?: AbortSignal;
  /** Time for the whole call, in milliseconds (at least 1). Without it, each input and the writing are bounded by `limits.timeoutMs` alone. */
  timeoutMs?: number;
}

/**
 * Why an entry of an input was left out of the merged file. A fixed word.
 *
 * - `document-level`: data about the whole document that a merged file does not carry;
 * - `structure`: the logical structure (tags) is not carried, so the result is not a tagged file;
 * - `page-data`: data attached to a page that is not needed to show or print it;
 * - `named-destination`: a link led to a named destination, and names are not carried.
 */
export type MergeDropReason = 'document-level' | 'structure' | 'page-data' | 'named-destination';

/** What was left out of the merged file, by kind (see docs/api.md for the entries each covers). A fixed word. */
export type MergeDropKind =
  | 'outline'
  | 'page-labels'
  | 'named-destinations'
  | 'attachments'
  | 'name-trees'
  | 'viewer-settings'
  | 'document-info'
  | 'open-action'
  | 'structure'
  | 'metadata'
  | 'output-intents'
  | 'language'
  | 'version'
  | 'threads'
  | 'application-data'
  | 'thumbnails'
  | 'page-metadata'
  | 'beads'
  | 'link-destinations';

/** One kind of entry left out of the merged file. */
export interface MergeDrop {
  kind: MergeDropKind;
  reason: MergeDropReason;
  /** How many entries of that kind were left out: one for an entry of the document, one per page or per link for the others. */
  count: number;
}

/** What the merge did with one input. */
export interface MergeInputReport {
  /** The input's pages, without the blank page added after it. */
  pages: number;
  /** Whether a blank page was added after it (`padToEven`). */
  padded: boolean;
  /**
   * Whether the input was returned as it is: the only input of the call. Its bytes are the result, unchanged
   * (earlier revisions included), so nothing is dropped from it.
   */
  unchanged: boolean;
  /** What was left out, by kind, in the fixed order of `MergeDropKind`. Empty when `unchanged`. */
  dropped: MergeDrop[];
  /**
   * The names of the input's embedded files, none of which is in the result: each file's `/UF`, else its `/F`, or
   * `null` when it has neither. Text from the file: treat it as untrusted input. Empty when `unchanged`.
   */
  attachments: (string | null)[];
  /** Definitions of objects that an incremental update replaced: left behind, never copied. 0 when `unchanged`. */
  replacedDefinitions: number;
  /**
   * The claims besides PDF/A that the input's XMP metadata makes, none of which the result carries, in the order of
   * `MergeClaim`. Empty when `unchanged`.
   */
  claims: MergeClaim[];
}

/**
 * A claim besides PDF/A that an input's XMP metadata makes, and the result does not carry (it has XMP metadata of
 * its own, or none). A fixed word.
 *
 * - `pdf-ua`: a PDF/UA part (`pdfuaid:part`); the result is not a tagged file;
 * - `e-invoice`: an e-invoice declaration (Factur-X, ZUGFeRD), as `readMetadata().eInvoice` reads it; the invoice
 *   file it names is not carried either.
 */
export type MergeClaim = 'pdf-ua' | 'e-invoice';

/**
 * Why the result claims no PDF/A level. A fixed word; every one but the first two is about the input that
 * `pdfaInput` names, the first input that breaks the rule (checked in this order for that input).
 *
 * - `not-requested`: the caller passed `pdfa: 'drop'`;
 * - `unchanged`: the result is the only input, as it was given; it keeps whatever claim it had;
 * - `no-claim`: the input's XMP metadata claims no PDF/A level (or it has none);
 * - `other-part`: it claims a PDF/A part other than 2;
 * - `other-conformance`: it claims PDF/A-2 with a conformance level other than A, B or U, or none;
 * - `pdf-2.0`: it is a PDF 2.0 file (its header or its catalog's `/Version`);
 * - `no-output-intent`: its catalog has no output intent, or one whose `/S` is not `/GTS_PDFA1`;
 * - `several-output-intents`: its catalog has more than one output intent;
 * - `no-profile`: its output intent has no ICC profile (`/DestOutputProfile`) that can be decoded;
 * - `bad-output-intent`: its output intent, or something it reaches, is outside the form a merge accepts (it holds
 *   something a merge refuses, or it is damaged); the input is merged as it would be without the claim;
 * - `other-profile`: its decoded ICC profile differs from the first input's;
 * - `other-condition`: its `/OutputConditionIdentifier` differs from the first input's.
 */
export type MergePdfaReason =
  | 'not-requested'
  | 'unchanged'
  | 'no-claim'
  | 'other-part'
  | 'other-conformance'
  | 'pdf-2.0'
  | 'no-output-intent'
  | 'several-output-intents'
  | 'no-profile'
  | 'bad-output-intent'
  | 'other-profile'
  | 'other-condition';

export interface MergeReport {
  /** One entry per input, in order. */
  inputs: MergeInputReport[];
  /** Why `pdfa` is `null`; `null` when the result claims a PDF/A level. */
  pdfaReason: MergePdfaReason | null;
  /**
   * The input `pdfaReason` is about, counted from 0: the first input that breaks the rule, or the only input when
   * `unchanged`; `null` for `not-requested` and when the result claims a PDF/A level.
   */
  pdfaInput: number | null;
}

export interface MergeResult {
  /** The merged file. */
  bytes: Uint8Array;
  /**
   * The PDF/A level the result claims: `{ part: 2, conformance: 'B' }` when every input allows it (the claim is
   * carried, not validated), else `null` (`report.pdfaReason` says why). Always `null` for one input given back
   * as it was, whatever it claims.
   */
  pdfa: { part: 2; conformance: 'B' } | null;
  report: MergeReport;
}

/**
 * A merged file built one input at a time (`createMerger`): inputs are added and taken out again, with the exact
 * length of the file known after each step, and the file is written by `finish`. One call at a time: a call made
 * while another runs, and any call after `finish` has resolved, rejects (or, for `remove`, throws) with
 * `PdfToolsError('INVALID_ARGUMENT')`.
 */
export interface Merger {
  /**
   * Reads one input as `merge` reads each, checks it against the same accepted form and limits, and copies what its
   * pages reach; the merger keeps no reference to `bytes`. Resolves to the input's id (never given again by this
   * merger), its pages without padding, and whether a blank page follows it. An add that rejects, for any reason,
   * leaves the merger as it was. `signal` and `timeoutMs` bound this call.
   */
  add(bytes: Uint8Array, call?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ id: number; pages: number; padded: boolean }>;
  /**
   * Takes an input out: its pages, and every object no other input uses, are not in the file; the file is then the
   * one a merger that never had the input would write. Throws `INVALID_ARGUMENT` for an id the merger does not hold.
   */
  remove(id: number): void;
  /** The exact length in bytes that `finish` would give now: 0 with no input; after `finish`, that of the file it gave. */
  readonly size: number;
  /** The pages of the file now, blank pages included; after `finish`, those of the file it gave. */
  readonly pages: number;
  /**
   * Writes the merged file of the inputs present, in the order they were added, with the report of `merge` for them.
   * Rejects with `INVALID_ARGUMENT` when the merger holds no input. One input is written as a merged file of one
   * input: only `merge` gives a single input back unchanged. A finish that rejects leaves the merger as it was;
   * after one that resolves, the merger takes no more calls.
   */
  finish(call?: { signal?: AbortSignal; timeoutMs?: number }): Promise<MergeResult>;
}

/** The options of `readPageImage`: those of `open` without `password` (an encrypted file is refused, not opened), and the page. */
export interface PageImageOptions {
  /** Changes to the default limits. */
  limits?: Partial<Limits>;
  /** Stops the work, as for `open`. */
  signal?: AbortSignal;
  /** The page, counted from 0. Default 0, the first page. */
  pageIndex?: number;
}

/**
 * Why a page is not one full-page image `readPageImage` returns. A fixed word, never text from the file.
 *
 * - `ENCRYPTED`: the file is encrypted (with or without a password to open it).
 * - `NOT_SINGLE_READING`: the file, or an object read on the way to the image, can be read in more than one way:
 *   more than one revision, a linearized file, a file that needed repair, an object defined twice or found only
 *   by scanning, a reference that leads nowhere, a repeated key, a stream whose `/Length` does not give its data.
 * - `NO_PAGE`: the file has no page of that index.
 * - `NO_IMAGE`: the page has no content, or its content paints no image.
 * - `MORE_THAN_ONE_IMAGE`: the content paints a second image, or a second stencil mask.
 * - `OTHER_CONTENT`: something else is on the page or can change what is shown.
 * - `NOT_WHOLE_PAGE`: the image does not cover the page, edge to edge.
 * - `UNSUPPORTED_FILTER`: the image is not stored as exactly one `/DCTDecode` stream.
 * - `UNSUPPORTED_IMAGE`: the image dictionary is outside the accepted form (bit depth, colour space, masks...).
 * - `TOO_LARGE`: the image has a side outside 1 to 20 000 pixels, or more than 40 000 000 pixels.
 */
export type PageImageRefusal =
  | 'ENCRYPTED'
  | 'NOT_SINGLE_READING'
  | 'NO_PAGE'
  | 'NO_IMAGE'
  | 'MORE_THAN_ONE_IMAGE'
  | 'OTHER_CONTENT'
  | 'NOT_WHOLE_PAGE'
  | 'UNSUPPORTED_FILTER'
  | 'UNSUPPORTED_IMAGE'
  | 'TOO_LARGE';

/**
 * More about a refusal, where there is more to say: the first rule the page broke, in the fixed order of the
 * checks. A fixed word, never text from the file.
 *
 * - with `NOT_SINGLE_READING`: `'linearized'` (linearized files are refused in this version), `'revisions'`
 *   (more than one revision);
 * - with `OTHER_CONTENT`: `'page-keys'` (a page dictionary entry outside the accepted ones, a `/Rotate` that is
 *   not a multiple of 90, a `/UserUnit` other than 1, no usable `/MediaBox`), `'annotations'`, `'content-filter'`
 *   (a content stream with a filter other than one `/FlateDecode`, or with decode parameters),
 *   `'content-limits'` (more content than the fixed caps allow), `'text'` (a text operator), `'images'` (an
 *   inline image, or a stencil mask outside the accepted form), `'paint'` (a path or a shading is painted),
 *   `'operators'` (any other operator or operand);
 * - with `NOT_WHOLE_PAGE`: `'crop-box'`, `'placement'`, `'clip'`;
 * - with `UNSUPPORTED_FILTER`: the image's filter when it is one of the six named, `'filter-chain'` for
 *   `/DCTDecode` in a chain, `'other'` for anything else.
 */
export type PageImageDetail =
  | 'linearized'
  | 'revisions'
  | 'page-keys'
  | 'annotations'
  | 'content-filter'
  | 'content-limits'
  | 'text'
  | 'images'
  | 'paint'
  | 'operators'
  | 'crop-box'
  | 'placement'
  | 'clip'
  | 'JBIG2Decode'
  | 'JPXDecode'
  | 'CCITTFaxDecode'
  | 'FlateDecode'
  | 'LZWDecode'
  | 'RunLengthDecode'
  | 'filter-chain'
  | 'other';

/** The filter of a stencil mask: one of the standard filter names, or `null` for none. */
export type PageImageMaskFilter =
  | 'ASCIIHexDecode'
  | 'ASCII85Decode'
  | 'LZWDecode'
  | 'FlateDecode'
  | 'RunLengthDecode'
  | 'CCITTFaxDecode'
  | 'JBIG2Decode'
  | 'DCTDecode'
  | 'JPXDecode'
  | null;

/** What `readPageImage` found: the page's one full-page image, or why the page is not of that form. */
export type PageImage =
  | {
      ok: true;
      pageIndex: number;
      /** The page's clockwise rotation when shown. Reported, not applied to the image. */
      rotate: PageSize['rotate'];
      image: {
        /** Pixels, as the image dictionary says (the image data is not read). */
        width: number;
        height: number;
        /** Colour components: 1 for grey, 3 for RGB. */
        components: 1 | 3;
        colorSpace: 'DeviceGray' | 'DeviceRGB' | 'ICCBased';
        filter: 'DCTDecode';
        /**
         * The image stream's bytes as stored, not decoded: a JPEG file. A view of the library's own copy of the
         * input, never of the caller's buffer; it keeps that whole copy (`data.buffer`) alive while it is held.
         */
        data: Uint8Array;
      };
      /** A stencil mask painted over the image, when there is one: described, not composited, its data not returned. */
      mask: null | { width: number; height: number; filter: PageImageMaskFilter };
    }
  | {
      ok: false;
      pageIndex: number;
      reason: PageImageRefusal;
      /** Present only where the reason has more to say. */
      detail?: PageImageDetail;
    };

/** Where a stamp sits on the visible page, as the viewer sees it. */
export type StampPosition = 'bottom-left' | 'bottom-center' | 'bottom-right' | 'top-left' | 'top-center' | 'top-right';

/** The limit of `stamp` besides those of reading. */
export interface StampLimits {
  /**
   * Bytes the stamp may add to the file, beyond 1,024 per page. Default 5 000 000.
   */
  maxAddedBytes: number;
  /**
   * The most distinct content streams (form XObjects, tiling patterns, Type 3 glyph procedures, soft-mask groups) one
   * page may reach through its resources, at any depth; each is read to check it. Default 10 000.
   */
  maxReachedStreams: number;
  /** The most levels of resources nested inside a page's own (a form's resources inside the page's, and so on). Default 32. */
  maxResourceDepth: number;
}

export interface StampOptions {
  /**
   * The text: 1 to 500 characters after NFC with soft hyphens (U+00AD) removed, not only white space; DŽ (U+01C4)
   * counts as two (it is drawn as D and Ž). Broken at spaces only; a control character (tab, line break) has no glyph.
   */
  text: string;
  position?: StampPosition;
  /** Points, 4 to 24. Default 7. */
  size?: number;
  /** RGB, each 0 to 1. Default [0.35, 0.35, 0.35]. */
  color?: [number, number, number];
  /** Points from the edges of the visible page, 0 to 144. Default 12 from the top or bottom edge, 24 from the sides. */
  margin?: number;
  /** A character the font has no glyph for: refuse (`MISSING_GLYPH`, the default) or draw "?" and report it. */
  missingGlyph?: 'refuse' | 'replace';
  /** The limits of reading, `maxPages` (default 10 000 for `stamp`), `maxAddedBytes`, `maxReachedStreams` and `maxResourceDepth`. */
  limits?: Partial<Limits & StampLimits>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface StampReport {
  /** The pages, as `open()` counts them (`pageCount`); a page object reached through two `/Kids` counts twice, and a stream listed among `/Kids` (no page, not stamped) counts too. */
  pages: number;
  /** The lines the text was broken into (at most 3). */
  lines: number;
  /** Whether the text was cut with "…" to fit. */
  truncated: boolean;
  /** The characters drawn as "?", each once. */
  replaced: string[];
  /** Whether the file needed repair to be read (its last cross-reference section was sound: it took an ordinary update). */
  repaired: boolean;
  encrypted: boolean;
  signed: boolean;
  certifiedNoChanges: boolean;
  activeContent: ActiveKind[];
  pdfaClaim: boolean;
}

export interface StampResult {
  bytes: Uint8Array;
  report: StampReport;
}

/** The limits of `imageToPdf`. */
export interface ImageLimits {
  /** The input's length in bytes. Default 50 000 000. */
  maxBytes: number;
  /** Width times height in pixels. Default 100 000 000. */
  maxPixels: number;
  /** Width in pixels. Default 20 000. */
  maxWidth: number;
  /** Height in pixels. Default 20 000. */
  maxHeight: number;
  /** Bytes a PNG decodes to (its filtered rows), checked before any is decoded. Default 400 000 000. */
  maxDecodedBytes: number;
  /** Time for the whole call, in milliseconds. Default 30 000. */
  timeoutMs: number;
}

export interface ImageToPdfOptions {
  /** The page: `'A4'` (595.28 by 841.89 points, portrait), or `[width, height]` in points, each 72 to 14 400. Default `'A4'`. */
  page?: 'A4' | [number, number];
  /** Points left free at each edge of the page, 0 to 144; twice it must be less than the page's width and height. Default 36. */
  margin?: number;
  limits?: Partial<ImageLimits>;
  signal?: AbortSignal;
  timeoutMs?: number;
}
