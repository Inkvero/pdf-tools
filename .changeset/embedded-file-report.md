---
"@inkvero/pdf-tools": minor
---

`readEmbeddedFiles()` describes each embedded file of the document (name, media type, relationship, decoded size, whether the attachment list and the catalog's `/AF` list it, and for an XML file a strict well-formedness check without DTD and its root element) and says whether that description is `complete`: for a plain file (not encrypted, `%PDF-` at byte 0, embedded files uncompressed or Flate without parameters), the files counted by `inspect()`, every one, each read only one way by every reader that follows the file's structure (encrypted files, and signed or incrementally updated files that rewrite what the description reads, are not complete). `readMetadata()` gains `eInvoice`, the Factur-X or ZUGFeRD e-invoice the XMP metadata declares, read as RDF gives it to the document. The type of the XML check is exported as `XmlCheck`. `inspect()` and the rest of `readMetadata()` are unchanged.
