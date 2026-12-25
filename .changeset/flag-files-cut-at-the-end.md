---
'@inkvero/pdf-tools': minor
---

Flag files that were likely cut off. `inspect()` now reports `structure.truncated`: `true` when the file does not end where a PDF ends (`%%EOF`, then only white space, within its last 1,024 bytes), for example after a broken upload or download, so the caller can ask for the file again. A file refused as `DAMAGED` by `open()` or `inspect()` for the same reason has `details.truncated: true`; the key is absent otherwise. It is a hint, not a proof: bytes after `%%EOF` set it for a whole file, a file cut right after an earlier revision's `%%EOF` reads as that older file without it, and more white space at the end than fits in the last 1,024 bytes sets it. Nothing else is read, refused or repaired differently.

Every `inspect()` result gains the new key (`false` for a whole file), and `Inspection.structure` has a new required property, so TypeScript code that builds an `Inspection` itself (test doubles, wrappers) must add it.
