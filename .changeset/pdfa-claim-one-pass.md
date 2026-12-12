---
'@inkvero/pdf-tools': patch
---

The PDF/A claim in the XMP packet (`inspect().pdfa`) is now read in time linear in the size of the metadata, and it checks `timeoutMs` and the abort signal and gives the event loop a turn, at least every few milliseconds of work. Before, the time it took could grow faster than the size of the metadata, in one step that neither the time limit nor an abort could interrupt. Results are unchanged.
