---
'@inkvero/pdf-tools': minor
---

New function `readPageImage(bytes, options?)`. For a page that consists of exactly one JPEG image laid over the whole page (a scanned page), it resolves to a description of the image (size, components, colour space) and the image's stored bytes, without decoding them, and to the description of one stencil mask when the page has one. For any other page it resolves to `{ ok: false, reason }` with a fixed reason and, where there is more to say, a `detail`. It reads the file under the same limits, time limit and abort signal as `open`, refuses encrypted, linearized, repaired and multi-revision files, and works with files that use object streams and cross-reference streams. No existing function changes.
