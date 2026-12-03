---
"@inkvero/pdf-tools": minor
---

`readEmbeddedFiles()` describes each embedded file of the document (name, media type, relationship, decoded size, whether the attachment list and the catalog's `/AF` list it) and says whether that description is `complete`: the files counted by `inspect()`, every one, each read only one way. `readMetadata()` gains `eInvoice`, the Factur-X or ZUGFeRD e-invoice the XMP metadata declares. `inspect()` and the rest of `readMetadata()` are unchanged.
