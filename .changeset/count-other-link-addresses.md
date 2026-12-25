---
'@inkvero/pdf-tools': minor
---

`inspect()` counts link addresses that are not ordinary web or mail links in a new kind, `active.uriOther`. A URI
action counts there when its address is not a string beginning with `http://`, `https://` or `mailto:`, made only of
bytes 0x21 to 0x7E and at most 2,048 bytes long: for example `javascript:`, `file:` or `data:` addresses, addresses
without a scheme, or a `/URI` that is not a string. A caller can now accept ordinary links and refuse every other
address. `active.uri` still counts every URI action, so no existing count changes. `merge()` accepts these links as
it did before.

`ActiveKind` gains the member `'uriOther'` (and `ActiveCounts` the field): code that maps every `ActiveKind`
exhaustively, for example with a `Record<ActiveKind, …>` or a `switch` checked for completeness, must add it.
