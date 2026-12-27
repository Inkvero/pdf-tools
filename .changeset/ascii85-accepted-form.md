---
'@inkvero/pdf-tools': patch
---

Document the form of ASCII85 data the reader accepts (and that anything else, such as a last group of one character, is refused), and that `open()` does not decode page content, so a file that opens can still be refused by `stamp()`. No change of behaviour.
