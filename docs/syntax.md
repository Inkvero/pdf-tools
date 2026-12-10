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
| a name written in more than 4,096 bytes after its `/` (escapes counted as written) | reads it whole, with a warning over 127 bytes | reads it whole | unresolved: read without its decoded value (its first 4,097 bytes as written, which equal no name of the accepted form); never a dictionary key |
| a number written in more than 4,096 bytes (signs and points included) | reads its value | an integer: the object is null (overflow); a real number: kept as written | unresolved: read without a value (NaN), never part of a reference |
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

`test/syntax.test.ts` puts each of these into every position that holds or leads to an action (the two rows on length are
tested in `test/long-tokens.test.ts`, as a key, a value, a whole object and in an object stream), and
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

This library reads headers as follows:

- **forwards**, in the sequence of objects and at cross-reference offsets: with pdf.js's number rules, any length
  (no cap rejects a header), with whitespace (VT included) and comments allowed between the tokens and nothing
  required where the tokens split by themselves, then `obj` followed by a delimiter, whitespace, a digit or the
  end of data. This is the union of what the readers above accept at an offset;
- **the scan anywhere in the file** (strings, stream data, junk): before each `obj` keyword it enumerates every
  number that may start its header (see [Which number a header defines](#which-number-a-header-defines)) and
  reads each forwards as above; every start that reaches this `obj` is a header, and the sequence of objects,
  skipping junk, goes on at the earliest of them. This finds everything pdf.js's rebuild, Poppler, Ghostscript and
  qpdf's rebuild find;
- a header whose numbers are not a valid object number and generation is `DAMAGED`.

Every `obj` keyword that is not the header of a definition read this way is classified once. The rule does not
choose how the bytes before it are tokenised: it asks whether there is **any** reading of them as
`<number> [separators] obj` (or `<number> [separators] <number> [separators] obj`, of which only the generation
needs to be visible), where the separators are the whitespace bytes of any reader (NUL, HT, LF, VT, FF, CR, SP)
and comments, and a comment may begin at **any** `%`, also one that another reading puts inside a string, a
name or an array, and runs to the next CR or LF. That reading exists exactly when:

- **on the `obj`'s own line**, the last byte before it that is not whitespace is a number character
  (`0-9 + - .`); or
- **only whitespace precedes it on its own line**, and going up: past lines that may be only separators (blank,
  all whitespace, or whose first byte that is not whitespace is a `%`), some line on the way, or the first line
  that may not be only separators, may end in a number, that is it holds a number character followed by only
  whitespace up to its end or up to some `%`.

Such an `obj` counts as `unresolved`, as does any `obj` in bytes the sequence of objects skipped as junk. Any
other `obj` is ignored: on its own line the byte before it is something no number ends with. On its own line only
this direct look-back applies, because an `obj` after a `%` on its own line is inside that comment for a reader
that tokenises, whichever `%` starts it. Rebuilds that match headers by pattern (pdf.js, Poppler) do find
`%c 7 0 obj`, with only whitespace between the tokens; the scan reads that header as a definition too, so it is
inspected, not ignored. With anything else between the numbers and `obj` (`%c 7 0 %d obj`, `7 0 %d obj`) no
reader takes it: Ghostscript, qpdf, Poppler and pdf.js all leave that page unreached (`test/differential.test.ts`,
"hidden pages behind odd header lines"). Examples counted: `(%) 7 %c` / `0 obj`, `[(%)] 7 %c` / `0 obj`, `(abc` / `%) 7 %c` /
`0 obj`, `7` / `%c` / `0` / `obj`, `7` followed by any number of `%` lines and `obj`. Examples ignored: the word
`obj` in text, `(100% obj)`, `(Total obj)`.

One forward pass keeps, for the current line, the kind of the last byte that is not whitespace, whether a number
may end the line so far, whether the line may be only separators, and whether some line above may end in a number
through lines that may be only separators; each `obj` is decided in O(1) when the pass reaches it, so the check is
linear in the size of the file with no backward walk (9.5 million `%` lines between a number and `obj` take 0.16 s).

### Which number a header defines

Readers can disagree about the number a header defines, not only about whether it is one. In `9 %c 8` / `0 obj`,
qpdf's rebuild and Ghostscript's repair skip the comment and read object 9; a reader that takes the `%` as
anything but a comment start (it may sit in a string
that ends after it, as in `(%) 9 %c 8`) reads 8. So for every `obj` keyword, also one that belongs to a definition already read, the library
enumerates every reading of the bytes before it as `<number> [separators] <number> [separators] obj`, with the
same separators as above (whitespace of any reader, and a comment from **any** `%` to the line end), where a
number after a `%` on its line may be a token or comment content:

- the generation is the number right before `obj` on its own line (the last token of its run, as pdf.js splits
  `+4+0`), or, when only whitespace precedes `obj` there, any number on the lines above that may end its line
  (followed by only whitespace up to the line end or up to some `%`), going up past lines that may be only
  separators to the first that may not;
- the object number is found the same way before the generation: the token before it in the same run, the number
  right before it on its line, or, when only whitespace precedes it there, any number that may end a line above.

Every start is read forwards with the lexer's exact rules; a reading the lexer does not confirm becomes a
definition of its number anyway, holding the value after `obj`, so detection sees that value under each number
(the union of candidate definitions). An `obj` with **more than one** reading, or with a `%` anywhere on the
lines its header spans, counts as `unresolved` in addition: no choice a reader makes can then give a clean report.
This includes a top-level header with comments between its tokens (`7 0 %c` / `obj`): it is read, and counts.
Examples: `9 %c 8` / `0 obj` (readings 9 and 8), `9 %8` / `0 obj`, `9` / `%c 8` / `0 obj`, `9`, NUL, `%8` /
`0 obj`, `1 %2` / `0 obj`.

The forward readers are covered by the same enumeration: every header they read ends in an `obj` keyword, and
the readings of that keyword include the forward reading and every number a comment or a `%` in a string could
hide, so a header read at a cross-reference offset or in the sequence of objects is unambiguous only when no
other number could be taken.

At most 16 readings of one `obj` become definitions; an `obj` with more counts as `unresolved`, and the readings
of an ambiguous `obj` are charged to `maxObjects`. The walk back from an `obj` covers its own line and the lines
above that may be only separators, up to the first that may not; such a line holds no other `obj` whose walk
passes it, so every byte is walked a bounded number of times and the enumeration is linear in the size of the file
(19 MB of `1 %2` / `0 obj` lines stop at `maxObjects` in 0.3 s).

**The accepted cost.** A document whose visible text contains an object header spelled out (`1 0 obj`), stored
uncompressed (as `qpdf --qdf` or `--stream-data=uncompress` writes it), is reported as `unresolved`: the scan
reads the header in the content stream as a definition that cannot be decoded. Over the 238 files of the sweep
in SECURITY.md ("Known limits"), with the texts `obj`, `1 0 obj`, `50% obj`, `%` then `12 0 obj`, and `(Total 1 0 obj) Tj` planted
in the visible text of every generated document, the 18 files reported as `unresolved` are all of this shape;
the classifier above added no count to any file, and no header in the corpus had more than one reading or a `%`
among its lines. In compressed or binary data a false count needs the three bytes
`obj` with a fitting byte after and a number before: measured at 5.1 % of planted `obj` words in random bytes, which
gives about 3·10⁻⁴ counts per MB (one per 3 GB); 1 GB of random stream data and the 5.3 MB of compressed streams
in the corpus gave none.

One more rule catches what any header rule might still miss: an in-use cross-reference entry whose offset does
not lead to a definition of its object, when that object is defined nowhere else in the file, counts as
`unresolved` (when the object is found elsewhere, as after bytes inserted into a file, the file is only
repaired).

A reference to an object that is defined nowhere and that no in-use entry claims stays null (ISO 32000
§7.3.10), whatever its position, except in the action positions listed in the README.
