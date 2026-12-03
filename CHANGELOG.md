# @inkvero/pdf-tools

## 0.1.0

### Minor Changes

- 9aed25c: First release: `open()` and `inspect()` read a PDF under limits (bytes, pages, objects, values, decompressed bytes, nesting, time, abort signal) and report its pages, version, encryption, declared PDF/A conformance, structure and metadata fields, and count its active content (JavaScript, launch, URI, submit-form, import-data, go-to-remote and go-to-embedded actions, embedded files, XFA, rich media, 3D, media, open actions and additional actions) in every object of every revision, object streams and encrypted files included. `readMetadata()` returns the metadata text. Every failure is a `PdfToolsError` with a code.
