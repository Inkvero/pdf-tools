---
'@inkvero/pdf-tools': patch
---

Reading a file holds less memory per object: [MEASURE heap, live bytes per object] instead of about
1.7 KB, so the memory a server reserves for files with many objects falls with it (a page tree of 200,000 nodes
peaks at [MEASURE heap, MB] instead of about 430 MB of heap). The reader keeps one record for an object number defined
once, keeps the counts of a definition only while a second reading of it may need them, lets go of the tables used
only while the file's structure is read, builds every array and dictionary at its exact size, and shares the strings
of repeated dictionary keys within a call. No result, refusal or limit changes. `docs/server.md` gains a table of the
memory the worst file takes at several settings of `maxObjects`.
