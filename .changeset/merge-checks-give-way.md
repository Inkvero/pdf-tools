---
'@inkvero/pdf-tools': patch
---

`merge` and `createMerger` now give the event loop a turn while they check large objects that pages refer to, and see the time limit and the abort signal inside that check. A page whose resources refer to many large arrays held the event loop for well over 100 ms before. `remove()` is faster on inputs with many objects. The merged bytes, the report and the PDF/A claim are unchanged.
