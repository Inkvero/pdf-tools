---
"@inkvero/pdf-tools": patch
---

`readEmbeddedFiles()` now reports `complete: true` for a file whose embedded files an incremental update attached by rewriting only the catalog, as some invoice toolkits save a document and then add its invoice: up to 8 definitions of the catalog, the one in force listed by the cross-reference chain and last in the file, every older one a plain dictionary listed at its exact offset by an earlier section, under the same generation, without any `/Names` or `/AF` key, and with the same keys and equal values as the one in force apart from `/Names`, `/AF` and `/Metadata` (at most 4 096 values compared). Every other rule of `complete` is unchanged: an older catalog with `/Names` or `/AF`, an update that changes any other key of the catalog, and an update that rewrites any other object the description reads keep the report not complete. `files`, `inspect()`, `readMetadata()` and the errors are unchanged.
