---
'@inkvero/pdf-tools': minor
---

`inspect().pdfa`, the PDF/UA claim `merge()` reports in `report.inputs[i].claims`, and `readMetadata().eInvoice` are now read from the structure of the XMP packet by one reader, instead of by patterns over its text: a claim is read only from packets of the usual XMP form; any other packet gives `null`. The usual form is the one XMP writers produce (`x:xmpmeta` holding 1 to 8 `rdf:RDF`, top-level `rdf:Description` elements with `rdf:about`, plain values, structs and arrays; the seven rules and their limits are in `docs/api.md`, "The PDF/A claim"), and inside it the claim is the one a full RDF/XML reading of the packet gives. A part, conformance or invoice property is read only as an attribute of a top-level `rdf:Description` or as its child element with a plain value, in any of the packet's `rdf:RDF` elements; one of those namespaces written anywhere else gives no claim. The well-formedness of a packet is checked once for all the claims read from it.

This changes the result for some packets. Each of the following now gives no claim (`pdfa` and the PDF/UA claim `null`), and where the packet is outside the usual form also no declaration (`eInvoice` `null`), where earlier versions could give one. Readers of XMP disagree about such packets, or the packet does not say one thing for sure, so a claim read from it is one that other software may not see:

- a declaration inside an XML comment, a processing instruction, a CDATA section or text;
- a declaration under a prefix bound to another namespace (`xa:part=` beside a bound `a`), which also no longer hides the real one, or under a prefix beginning with `xml`;
- a packet with a comment or processing instruction inside `rdf:RDF` or inside a description;
- a packet that is not well-formed XML, or whose bytes are not valid UTF-8 (a Latin-1 byte in a title, for example);
- a packet in any other form outside the usual one, for example an `rdf:datatype`, a typed node, an `rdf:RDF` nested in another one or wrapped in an element other than `x:xmpmeta`, an attribute on `rdf:RDF` (`xml:lang` included) or `xml:lang` on `x:xmpmeta`, white space inside an `rdf:resource` element, or property attributes beside `rdf:resource`;
- a part or conformance written anywhere but the two forms above, even beside a claim that is written in them: in a nested description (with or without `rdf:about`), in a struct or an array, among the attributes of a property element, or as a typed node; for the PDF/UA claim the same holds for its part, and for `eInvoice` for the invoice properties;
- a packet that states `part` or `conformance` twice with different values, where the first value used to win, or one value in two languages;
- a value written as an empty element tag (`<pdfaid:conformance/>`; `<pdfaid:conformance></pdfaid:conformance>` is still an empty conformance), with a raw tab or end of line inside an attribute value, or with a raw carriage return inside an element value (XML parsers turn these into other characters, and not every RDF reader does so the same way; a character reference such as `&#9;` is read). `eInvoice` already gave `null` for these; `pdfa` and the PDF/UA claim now do too.

A packet in UTF-16 is still read for the PDF/A and PDF/UA claims when it starts with a byte order mark, but now only when it decodes cleanly.

One behaviour change gives more than before: a packet with several `rdf:RDF` elements side by side, whose invoice declaration stands in a later one, now gives `readMetadata().eInvoice` where it gave `null`.

`merge()` decides whether its result keeps a PDF/A claim on this reading, so an input that now gives no claim gives `pdfaReason` `'no-claim'`. Well-formed packets of the usual form that state their claim once read as before.
