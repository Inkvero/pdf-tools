---
'@inkvero/pdf-tools': patch
---

A member of an object stream is filed under its own number and again under the number of every compressed-object
entry that names its stream and index. Each such copy now counts as a definition against `maxObjects`, the check
for a copy already filed takes constant time, and the loop that files them checks `timeoutMs` and the abort signal
and gives the event loop its turns. Before, the copies were counted against no limit and each was compared with
every definition of its number: a small file with many object streams of one number and many entries naming them
could hold the event loop for many seconds past `timeoutMs`, ignore an abort, or exhaust the heap and end the
process.

Files that file more copies than `maxObjects` allows are now refused with `LIMIT_EXCEEDED` (`maxObjects`) where the
previous version crashed, timed out, inspected them, or refused them otherwise. A file within the limits that timed
out only because of this loop may now be inspected. Every other file is read exactly as before.
