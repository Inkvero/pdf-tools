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
| object headers | see [Object headers](#object-headers) below | | |
| two integers followed by `R` | a reference | a reference | as pdf.js |
| `obj` followed by nothing at all | nothing to read | nothing to read | not counted |

`test/syntax.test.ts` puts each of these into every position that holds or leads to an action, and
`test/differential.test.ts` checks against pdf.js and qpdf that where either reader sees an action, it is counted.

## Object headers

An object header is two numbers and the keyword `obj`. What each reader accepts:

- **pdf.js**, at a cross-reference offset: its lexer reads three tokens, and requires an integer equal to the
  object number, an integer equal to the generation, and the keyword `obj`. Tokens are read as everywhere: a
  number ends at any byte that cannot continue it, so `5 0obj` is 5, 0, `obj`, `+4+0 obj` is 4, 0, `obj`,
  `0000…5` (any length) is 5; whitespace (SP, HT, CR, LF, FF, NUL) and comments may stand between the tokens, or
  nothing where the tokens split by themselves.
- **pdf.js**, rebuilding a broken file: it looks for `/^(\d+)\s+(\d+)\s+obj\b/` at each position where a
  token may start, a subset of the above.
- **qpdf**: reads the same tokens with its own tokenizer, takes the vertical tab as whitespace, and allows
  comments between the tokens; its rebuild scans the file token by token and finds headers with comments
  between the tokens too.
- **Poppler and Ghostscript**: read headers with their own lexers, which split numbers and keywords as pdf.js
  does.

This library accepts the union, in every path (the sequence of objects, cross-reference offsets, and the scan
for headers anywhere in the file):

- the header is read forwards with pdf.js's number rules, any length (no cap rejects a header), with
  whitespace (VT included) and comments allowed between the tokens and nothing required where the tokens split
  by themselves, then `obj` followed by a delimiter, whitespace, a digit or the end of data;
- the scan finds candidates before each `obj` keyword by looking back over whitespace and number characters,
  and again also over comments (a `%` earlier on the same line, at most 8 lines), then reads each candidate
  forwards as above;
- a header whose numbers are not a valid object number and generation is `DAMAGED`.

Two rules catch what any header rule might still miss:

- an in-use cross-reference entry whose offset does not lead to a definition of its object, when that object
  is defined nowhere else in the file, counts as `unresolved` (a reader with another header rule may read an
  object there; when the object is found elsewhere, as after bytes inserted into a file, the file is only
  repaired);
- bytes the sequence of objects skips as junk that hold the keyword `obj` count as `unresolved`.

A reference to an object that is defined nowhere and that no in-use entry claims stays null (ISO 32000
§7.3.10), whatever its position, except in the action positions listed in the README.
