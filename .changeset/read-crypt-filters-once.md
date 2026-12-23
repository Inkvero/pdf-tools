---
'@inkvero/pdf-tools': patch
---

The crypt filters of an encrypted file are now read in time in proportion to their number, and the time limit is checked throughout their reading. Before, an encryption dictionary with a great many crypt filters could hold the event loop, before any password was checked, for far longer than `timeoutMs`. The results of `open()`, `inspect()`, `readMetadata()` and `readEmbeddedFiles()` are unchanged.
