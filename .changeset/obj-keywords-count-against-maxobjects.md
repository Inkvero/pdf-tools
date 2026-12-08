---
"@inkvero/pdf-tools": patch
---

Count the `obj` keywords looked at while scanning for object headers against `maxObjects`.

The scan for object headers looks at every `obj` that stands as a keyword anywhere in the file, also in
comments, strings and stream data. These keywords are now counted on their own against `maxObjects`, like the
cross-reference entries: a file with more of them than `maxObjects` is refused with `LIMIT_EXCEEDED`
(`details.limit: 'maxObjects'`) where it was inspected before, which changes the result for such files. The
keywords are counted before anything else is read, so such a file gets this error whatever else is wrong with
it: where `open()` rejected it as `ENCRYPTED`, `WRONG_PASSWORD` or `DAMAGED` before, it now rejects it as
`LIMIT_EXCEEDED`. Input without a PDF header stays `NOT_PDF`.

A file with at most that many `obj` keywords is read exactly as before. A well-formed file has about one
keyword for each object written directly (objects inside object streams have none), so no such file reaches
the limit earlier than it reached the limit on objects.

Before, a file of `obj` keywords within every limit could make `open()` take more than 500 MB of memory; such a
file is now refused at 130 to 170 MB as a rule (183 MB at most seen). Keywords written as object headers cost
what object headers cost, as before. `SECURITY.md` has the measured figures, also for the keywords that are
not counted yet.
