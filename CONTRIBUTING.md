# Contributing to Inkvero PDF tools

Thanks for your interest. Bug reports, documentation fixes and code are all welcome. Before 1.0 the API is not settled yet, so please open an issue to discuss a feature before sending a pull request for it.

By taking part you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md). Security problems are not reported in issues: see [SECURITY.md](SECURITY.md).

## Setup

```sh
git clone https://github.com/Inkvero/pdf-tools
cd pdf-tools
npm ci
```

Use Node `>=22` (`.nvmrc` pins 26). The library is one package at the repository root:

```
src/       the library
test/      tests (vitest); test/support makes every test file in code
docs/      the reference documentation
scripts/   release tooling
```

## Before opening a pull request

```sh
npm run typecheck
npm run lint
npm test
npm run test:release   # the release script's unit tests
npm run build
```

CI runs the same commands on Node 22, 24 and 26.

Some tests compare the results with other PDF readers, and some test files are written by qpdf:

- [qpdf](https://qpdf.sourceforge.io/) counts pages, lists every object as JSON, and writes linearised, object-stream and encrypted test files.
- [Poppler](https://poppler.freedesktop.org/)'s `pdfinfo` counts pages.
- pdf.js (a development dependency) counts pages and finds attachments and scripts.
- saxes (a development dependency) is the reference for the well-formedness check of embedded XML files.

Install qpdf and Poppler with your package manager (`brew install qpdf poppler`, `apt-get install qpdf poppler-utils`). When one is missing, the tests that need it are skipped; in CI (when the `CI` environment variable is set) a missing tool fails them instead.

The mutation fuzz runs 3000 cases with a fixed seed. To run more, or another seed: `FUZZ_SEED=7 FUZZ_CASES=20000 npx vitest run test/fuzz.test.ts`.

## Test files

Every PDF the tests use is made in code, by `test/support/build.ts` (hand-assembled bytes), pdf-lib or qpdf. Please do not add PDF files to the repository, and never a document that is not yours to publish. A test for a bug found in a real file reproduces the relevant structure in code.

## Code

- Everything is TypeScript with `strict` on.
- Add or update a test for the behaviour you change. A change to how files are read needs a hostile-input test too: what happens when the input is huge, deeply nested, truncated or lies about itself.
- Nothing taken from the file may reach an error message, `details` or the inspection.
- A change to the published package needs a changeset (`npx changeset`, see [.changeset/README.md](.changeset/README.md)).

## Dependencies

A new runtime dependency needs a reason in the pull request description and a licence compatible with Apache-2.0, and an entry in [NOTICE](NOTICE) if its licence asks for attribution. A dependency must never fetch anything from the network at run time.

## Licence and file headers

This project is licensed under the [Apache License 2.0](LICENSE). By submitting a contribution you agree that it is licensed under the same terms (section 5 of the licence); there is no separate contributor licence agreement.

New source files start with this short header:

```ts
// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0
```

Use the year the file was created, and keep the header of an existing file as it is. Code copied or adapted from another project keeps that project's copyright notice and licence; say so in the pull request.

## Commits and pull requests

- Keep a pull request to one topic. Small pull requests are reviewed faster.
- Write commit messages in the imperative ("Count actions in object streams"), with a short body when the reason is not obvious.
- Link the issue the pull request resolves (`Resolves #123`).

## Reporting bugs

Use the [bug report form](https://github.com/Inkvero/pdf-tools/issues/new/choose). The most useful reports include the version, the Node.js version and operating system, and the smallest PDF (ideally made in code) and code that reproduce the problem.
