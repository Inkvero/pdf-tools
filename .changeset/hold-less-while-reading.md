---
'@inkvero/pdf-tools': patch
---

Reading a file holds less memory per object (every "instead of" figure here is 0.5.0, measured the same way; the code
that reads objects and page trees is unchanged in 0.6.0 and 0.7.0): what a page tree keeps once read is at most 923
bytes per object instead of 1,546 bytes (live heap after a collection, the largest of 3 fresh processes on each of
four page trees), and while `open` reads a page tree of 200,000 nodes its heap peaks at 1.43 KB for each object of the
file instead of 2.28 KB (a file of fewer objects takes more for each, since part of the peak does not grow with the
objects), so the memory a server reserves for files with many objects falls with it: `inspect()` of that page tree
peaks at 281 MB of heap and 336 MB of resident memory, both above the start (the process before the call, with the
file read), instead of 446 MB of heap and 506 MB of resident memory (heap the highest `heapUsed` and resident memory
the highest resident memory, both sampled every millisecond in the same runs; the largest of 5 fresh processes, over
every set of 5 measured; one process reading one file with nothing else held, Node 26.13.1 on an Apple-silicon
laptop). Each is the largest of the runs measured, not a guarantee, so a memory bound that ends a process should leave
head room above it. The reader keeps one record for an object number defined once, keeps the counts of a definition
only while a second reading of it may need them, lets go of the tables used only while the file's structure is read,
builds every array and dictionary at its exact size, and shares the strings of repeated dictionary keys within a call.
No result, refusal or limit changes. `docs/server.md` gains a table of the memory the worst file takes at several
settings of `maxObjects`.
