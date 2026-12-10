---
'@inkvero/pdf-tools': patch
---

An object holding a name written in more than 4,096 bytes after its `/`, or a number written in more than 4,096
bytes, now counts as `unresolved` and marks the file `repaired`, where it was read without either before (in a
trailer dictionary, as for a keyword over 128 bytes, the file is not marked `repaired`, and `complete` is `false`).
Such a token is read without its decoded value, as a keyword over 128 bytes already was: a number has the value NaN
and is never part of a reference; a name keeps its first 4,097 bytes as written, is never a dictionary key, so two
long names that begin alike are never taken as one, and can appear as those bytes where a result gives a name as
text (a media type, an `/AFRelationship`, a metadata field). No known real file comes near this length; the longest
names seen are 36 bytes, the longest numbers 16.

Long names, numbers and metadata strings no longer cost hundreds of MB. A name of 19 MB was built one character at a
time: it held the event loop for about a second and took 790 MB to over 2 GB of memory, whatever the limits. Names
up to 4,096 bytes are now decoded from a slice of the file, with the same values as before, and longer names and
numbers are scanned with the time limit checked as they go: the same file now takes about 120 MB with the event loop
held for under 150 ms, and an abort or `timeoutMs` takes effect during the scan. A literal string full of escapes
that readers read differently no longer keeps the offset of each one (280 MB for a string of 19 MB; now about
120 MB). Metadata text, in the information dictionary and in the XMP stream, is decoded without building a string
one character at a time, and `readMetadata()` returns new objects that share the text instead of copying it: a title
of 19 MB in PDFDocEncoding took about 890 MB and held the event loop for about a second when the file was opened and
its metadata read; it now takes about 190 MB, with the event loop held for about 70 ms. Every other file is read
exactly as before.
