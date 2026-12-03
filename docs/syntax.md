# How odd syntax is read

PDF files are often written sloppily, and readers tolerate different things. An inspection must see what a
tolerant reader sees, so the value parser reads odd syntax the way pdf.js (6.5.438, `core/parser.js`) reads it, the
most widely deployed tolerant reader. qpdf is the second reference. For each case:

- **as pdf.js**: read the same way as pdf.js; qpdf agrees, or is stricter in a way that cannot hide content;
- **both ways**: pdf.js and qpdf read it differently, and the difference can change what a dictionary holds: the
  object is read both ways, and both readings are inspected (an action counts if either reading has it);
- **unresolved**: pdf.js gives up on the object; as much of it as can be read is inspected, and the object counts
  under `unresolved`.

| Syntax | pdf.js | qpdf | Here |
| --- | --- | --- | --- |
| a dictionary key that is not a name (`5 6`, `(a) (b)`, `[`) | skips the token and goes on | pairs items in order (a non-name key takes its value along) | both ways |
| a key without a value before `>>` | takes `>>` as the value and reads on to the next `>>` | the value is null, the dictionary ends | both ways |
| a bare word as a value (`/X foo`), braces (`{ }`) | a command object | an unknown token | as pdf.js (the word is a value of its own) |
| a vertical tab (0x0b) | an ordinary character (part of a name or word) | whitespace | both ways |
| `--5` | -5 (the second minus is ignored) | not a number | as pdf.js |
| `1-2` | 12 (a minus in the middle is ignored) | not a number | as pdf.js |
| `+.5`, `1.` | 0.5, 1 | 0.5, 1 | as pdf.js |
| `4.5.6` | 4.5, then 0.6 | not a number | as pdf.js |
| a lone `-`, `+` or `.` before SP, HT, CR, LF, `(`, `<` or the end of data | 0 | not a number | as pdf.js |
| a lone `-`, `+` or `.` before anything else (NUL, FF, a letter...) | gives up on the object | not a number | unresolved (read as 0) |
| `1e5` | 1, then the word `e5` | not a number | as pdf.js |
| a sign followed by something else (`-x`) | gives up on the object | not a number | unresolved (0, then the word) |
| a name with `#` not followed by two hex digits | keeps the `#` and what follows | keeps it | as pdf.js |
| a hex string with other characters | ignores them | ignores them | as pdf.js |
| a string or hex string not closed at the end of data | keeps what there is | keeps what there is | as pdf.js |
| the end of data inside an array or dictionary | gives up on the object | keeps what there is | unresolved (what there is is inspected) |
| a stray `)` | gives up on the object | a bad token | unresolved (the `)` is skipped) |
| a word of more than 128 characters | gives up on the object | a long token | unresolved |
| `stream` data | starts after the end of the line holding `stream` (the first CR, LF or CR LF after it) | the same, with checks | as pdf.js |
| a direct `/Length` | used when the next token at that length is `endstream`, else the data runs to the next end found as below | similar | as pdf.js |
| a `/Length` by reference | resolved through the cross-reference table, then as a direct one | similar | read once for each candidate definition of the length object (the one in force first, at most four), after every object of the file is known; each reading is inspected |
| the end of stream data when `/Length` does not fit | the first `end` followed by `stream`, or by `steam` or `strea` and then SP, HT, CR or LF (not NUL or FF); the whole word that starts there is skipped | ends at `endstream` | as pdf.js |
| `endstream` only within the last 9 bytes of the data | not found (pdf.js does not look there): gives up on the object | found | read with that end, unresolved |
| a stream without any end | gives up on the object | keeps the dictionary | unresolved (the dictionary is inspected) |
| a stream after a dictionary that is not the object's top-level value (nested in a dictionary or an array) | reads a stream | ends the dictionary and reads on in the data | unresolved always; read as pdf.js does (for each candidate length), as qpdf does, and with every stream ending at the first `endstream`; every reading is inspected |
| an object-stream member longer than its slot (`offsets[i+1] - offsets[i]`) | gives up on that member | reads on | read on, unresolved |
| bad tokens right after an object's value (pdf.js reads two tokens ahead and gives up on a bad one, such as a `)` after the final `>>`) | gives up on the object | reads the object | read, not counted (the library sees more) |
| a comment | runs to the first CR or LF | the same | as pdf.js |
| octal escapes `\400` to `\777` in a string | keeps the character code (above 255) | keeps the low byte | the low byte; strings never decide a kind (an action type must be a name), so this cannot hide anything |
| object headers (`+4 0 obj`, `4.0 0 obj`, `00004 0 obj`, `4 -0 obj`, comments or whitespace between the tokens) | reads the numbers as numbers | the same, also with a vertical tab | as both; a header whose numbers are not a valid object number is `DAMAGED` |
| two integers followed by `R` | a reference | a reference | as pdf.js |
| `obj` followed by nothing at all | nothing to read | nothing to read | not counted |

`test/syntax.test.ts` puts each of these into every position that holds or leads to an action, and
`test/differential.test.ts` checks against pdf.js and qpdf that where either reader sees an action, it is counted.
