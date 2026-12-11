---
'@inkvero/pdf-tools': patch
---

The reader now gives the event loop a turn, and checks `timeoutMs` and the abort signal, inside its passes over all
cross-reference entries: reading a cross-reference table, settling the entries in force, counting the definitions a
later one replaces, and the checks of the entries behind `readEmbeddedFiles()`'s `complete`. On a file with a table of
a few hundred thousand entries each of these passes held the event loop for tens of milliseconds at once; on a table of
200 000 entries the longest wait falls from about 46 ms to about 12 ms. Results are unchanged.
