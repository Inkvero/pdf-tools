---
'@inkvero/pdf-tools': patch
---

The general-purpose filters (ASCIIHex, ASCII85, RunLength, LZW and the TIFF and PNG predictors) now check `timeoutMs` and the abort signal, and give the event loop a turn, at least every few milliseconds of work in every decoder loop. Before, each decoded in one step of up to several hundred milliseconds on a file within the default limits. The time limit and an abort now take effect during decoding. Results are unchanged.

After `abort()` runs, a call rejects with `ABORTED` and never resolves with data. Before, a call could resolve while an abort was pending when decoding was its last step. The event loop now gets one more turn before each call resolves; the time limit bounds the library's work, so a call whose work ended within it does not fail with `TIMEOUT` because of that turn.
