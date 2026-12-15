---
'@inkvero/pdf-tools': patch
---

Document the limits of `readPageImage` completely and exactly: the bounds on the matrix in force (a scale from 1/100,000 to 100,000, a move within ±100,000), which `cm` count for a stencil mask (those still in force when it is painted, not one a `Q` has closed), the filter names a mask may have, and what is not checked about a mask (its painted size and what its data paints). No change in behaviour.
