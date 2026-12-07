---
"@inkvero/pdf-tools": patch
---

Report `structure.repaired: true` when the trailer dictionaries of a file disagree on `/Encrypt`, or on the file
identifier (`/ID`) of an encrypted file: the trailer the last `startxref` leads to drops `/Encrypt`, sets it to
`null`, or gives another one than another trailer (another object, or the same dictionary written directly
instead of by reference), or, in an encrypted file, it drops `/ID` or gives another first identifier string
than another trailer.

Each trailer key is taken from the newest trailer that has it, so a file whose newest trailer drops `/Encrypt`
is still decrypted with the handler an older trailer names, where a reader that takes the newest trailer as it
is reads it as not encrypted. That reading does not change; the file is now marked. This changes what
`inspect()` returns for such files, which were reported as not repaired since 0.1.0.

Nothing else changes: `encrypted`, every count, `pages`, `readMetadata()` and `readEmbeddedFiles()`, including
`complete` (already `false` for a file with `/Encrypt` in any trailer), are the same, and so are whether
`open()` succeeds and its error code. Files whose trailers agree are not affected, including linearized
encrypted files (where only the first-page trailer has `/Encrypt`), files whose older trailers leave out
`/Encrypt` or `/ID`, an identifier written in another notation (upper- or lower-case hex, or a literal string),
and plain files whose identifier changes or is dropped in an update.

Every trailer dictionary the library reads counts, also one found by scanning that no cross-reference section
uses: for example the text `trailer << /Encrypt ... >>` inside the data of a stream stored without a filter. A
value two trailers are compared by is limited to 256 values nested 8 deep with 4,096 bytes of strings; a larger
one counts as differing.
