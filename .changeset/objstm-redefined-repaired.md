---
"@inkvero/pdf-tools": patch
---

`inspect()` now reports `structure.repaired: true` for a file in which an incremental update redefines or frees an object stream that cross-reference entries still point into (the stream's number redefined as something other than an object stream holding those objects, freed, or listed at an offset where no definition of it starts); before, such a file was reported as not repaired. This changes what `inspect()` returns for such files, as released since 0.1.0. The objects are still read from the earlier object stream, as before, so the active-content counts, `pages`, `readMetadata()` and `readEmbeddedFiles()` are unchanged. Well-formed files are unaffected.
