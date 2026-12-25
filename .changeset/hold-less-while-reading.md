---
'@inkvero/pdf-tools': patch
---

Reading a file holds less memory per object: what a page tree keeps once read is about 0.9 KB per object instead of
about 1.5 KB, and the peak while `open` reads a file is about 0.8 to 1.5 KB of heap per object instead of about 1.4 to
2.3 KB, so the memory a server reserves for files with many objects falls with it (a page tree of 200,000 nodes peaks
at up to about 300 MB of heap instead of about 440 MB). The reader keeps one record for an object number defined once, keeps
the counts of a definition only while a second reading of it may need them, lets go of the tables used only while the
file's structure is read, builds every array and dictionary at its exact size, and shares the strings of repeated
dictionary keys within a call. No result, refusal or limit changes. `docs/server.md` gains a table of the memory the
worst file takes at several settings of `maxObjects`.
