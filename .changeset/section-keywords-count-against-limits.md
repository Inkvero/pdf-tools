---
"@inkvero/pdf-tools": patch
---

Count the `xref`, `trailer` and `startxref` keywords and the ends of stream data that the scan keeps against
`maxSections` and `maxObjects`.

The scan keeps every `xref`, `trailer` and `startxref` that stands as a keyword, and every end of stream data
(`endstream`, and `endsteam` or `endstrea` before SP, HT, CR or LF), anywhere in the file: also in stream data,
strings, comments and names. Each of the three keywords is now counted on its own against `maxSections`, and the
ends of stream data, the three spellings together, against `maxObjects`; none is added to what those limits
counted before. A file with more than `maxSections` of one of the three keywords, or more than `maxObjects`
ends of stream data, is refused with `LIMIT_EXCEEDED` (`details.limit: 'maxSections'` or `'maxObjects'`) where
it was inspected before, which changes the result for such files.

These are counted before anything else is read (after the `obj` keywords, the ends of stream data first, then
`xref`, `trailer` and `startxref`), so a file over a count gets this error whatever else is wrong with it: where
`open()` rejected it as `ENCRYPTED`, `WRONG_PASSWORD`, `DAMAGED` or `LIMIT_EXCEEDED` under another limit before,
it now rejects it as `LIMIT_EXCEEDED` under `maxSections` or `maxObjects`. When several counts are over, the
first in that order names the limit. Input without a PDF header stays `NOT_PDF`. A file with more
cross-reference sections than `maxSections` is refused under `maxSections` as before; when its sections are
tables, the message is now the one of the keyword count.

A file within the counts is read exactly as before. A well-formed file has one end of stream data for each
stream object and at most one of each keyword for each cross-reference section, so no such file reaches a count
earlier than it reached the limits on objects and sections.

The search for these keywords and ends no longer keeps the offset of every raw occurrence first: before, a file
full of one of them within every limit could make `open()` take several hundred MB of memory.
