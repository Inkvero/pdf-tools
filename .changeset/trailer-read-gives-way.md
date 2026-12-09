---
'@inkvero/pdf-tools': patch
---

`open()` and `inspect()` now give the event loop its turns, see an abort, and end with `TIMEOUT` at `timeoutMs` while
they read the trailers that stand as keywords in a file, also in comments. A file with many `trailer` keywords in
comments before a long run of comment lines or whitespace held the event loop for the whole call, did not see an abort,
and ended with `TIMEOUT` seconds after the limit. Such a file still spends the whole time limit, now with the event loop
free and the `TIMEOUT` on time. A file whose trailers took longer than `timeoutMs` to read now ends with `TIMEOUT` at the
limit, where before it ended later or, when the check happened not to fall in time, was read. Every other file is read
exactly as before.
