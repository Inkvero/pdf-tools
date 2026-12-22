---
'@inkvero/pdf-tools': patch
---

`merge` and `createMerger` now give the event loop a turn while they check large objects that pages refer to, and see the time limit and the abort signal inside that check. A page whose resources refer to many large arrays held the event loop for well over 100 ms before. The checks of the whole input (the catalog's name trees, the definitions of objects in object streams, the search for signatures, the attributes pages inherit, a PDF/A profile's filters, the page tree) and the writing of the merged catalog now give way too. A name tree that many `/Names` entries lead to, and the definitions of an object stream many of whose objects the pages reach, are looked through once, not once per entry or object, so such inputs no longer run past the time limit. `remove()` is faster on inputs with many objects. The merged bytes, the report and the PDF/A claim are unchanged.
