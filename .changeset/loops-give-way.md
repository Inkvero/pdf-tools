---
'@inkvero/pdf-tools': patch
---

Some loops over large inputs now give way to other work and stay under the time limit and an abort: the scan for object headers, the check of integers written directly in dictionaries, and the search in the PDF/A conformance claim of an XMP packet. The results of `open()`, `inspect()`, `readMetadata()` and `readEmbeddedFiles()` are unchanged. General speed on ordinary files is unchanged or better.
