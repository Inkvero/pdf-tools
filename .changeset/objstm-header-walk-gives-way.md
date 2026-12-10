---
'@inkvero/pdf-tools': patch
---

A stream may be an object stream whatever its `/Type`, so the reader looks at every candidate of its `/N` and
`/First`, following a reference through every definition of the object it names. These walks are now counted with
the other steps of reading object streams: the event loop gets its turns, `timeoutMs` is checked and an abort is
seen. Files that held the event loop for seconds or ran past `timeoutMs` this way now end with `TIMEOUT` on time and
can be aborted. Reading a member of an object stream also gives the event loop a turn between its value and the
check of the rest of its slot. No result changes.
