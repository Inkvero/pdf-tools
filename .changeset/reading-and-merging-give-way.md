---
'@inkvero/pdf-tools': patch
---

Reading and merging now give the event loop a turn in several places that could hold it for 50 ms or more on large inputs: RC4-encrypted streams and strings are decrypted 1 MiB at a time, a large XMP packet is turned into text 1 MiB at a time, an object with many values is read in steps of 1,024 values, and a merge checks the keys of a large dictionary in steps and gives a turn between an input's `/Lang` and its PDF/A profile and between consecutive Flate filters. A keyword longer than 1 MiB is read 1 MiB at a time, with a turn in between, and the search for the ends of stream data inside an object stream gives a turn at least every 1 MiB it searches. A merger holds one string for each `/Lang` and output condition its inputs share, so `remove()` no longer compares long values in full. Results are unchanged; the only new outcome is a `TIMEOUT` or `ABORTED` that now arrives where the work had no turn before.
