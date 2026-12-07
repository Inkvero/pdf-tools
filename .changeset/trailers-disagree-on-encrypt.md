---
"@inkvero/pdf-tools": patch
---

Report `structure.repaired: true` when the trailer dictionaries of a file disagree on `/Encrypt`, or on the file
identifier (`/ID`) of an encrypted file: the trailer the last `startxref` leads to drops `/Encrypt`, sets it to
`null`, or gives another one (another object, or the same dictionary written directly instead of by reference),
or, in an encrypted file, it drops `/ID` or gives another first identifier string than an older trailer.

Each trailer key is taken from the newest trailer that has it, so such a file is still decrypted with the handler
an older trailer names, where a reader that takes the newest trailer as it is reads it as not encrypted. That
reading does not change; the file is now marked. This changes what `inspect()` returns for such files, which were
reported as not repaired since 0.1.0.

Nothing else changes: `encrypted`, every count, `pages`, `readMetadata()` and `readEmbeddedFiles()`, including
`complete` (already `false` for an encrypted file), are the same, and so are whether `open()` succeeds and its
error code. Well-formed files are not affected, including linearized encrypted files (where only the first-page
trailer has `/Encrypt`), files whose older trailers leave out `/Encrypt` or `/ID`, an identifier written in
another notation (upper- or lower-case hex, or a literal string), and plain files whose identifier changes or is
dropped in an update.
