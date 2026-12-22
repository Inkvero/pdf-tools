---
'@inkvero/pdf-tools': patch
---

The crypt filters of an encrypted file are now read in time in proportion to their number, and their reading checks the time limit. Before, an encryption dictionary with a great many crypt filters could hold the event loop, before any password was checked, for far longer than `timeoutMs`, and neither the time limit nor an abort was seen until it was done. The results of `open()`, `inspect()`, `readMetadata()` and `readEmbeddedFiles()` are unchanged.
