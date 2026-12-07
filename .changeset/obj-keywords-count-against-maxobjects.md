---
"@inkvero/pdf-tools": patch
---

Count the `obj` keywords looked at while scanning for object headers against `maxObjects`.

The scan for object headers looks at every `obj` that stands as a keyword anywhere in the file, also in
comments, strings and stream data. These keywords are now counted on their own against `maxObjects`, like the
cross-reference entries: a file with more of them than `maxObjects` is refused with `LIMIT_EXCEEDED`
(`details.limit: 'maxObjects'`) where it was inspected before, which changes the result for such files. A file
with at most that many `obj` keywords is read exactly as before; a well-formed file with N objects written
directly has N of them.

Before, a file of `obj` keywords within every limit could make `open()` take several hundred MB of memory; its
work and memory are now bounded by `maxObjects`.
