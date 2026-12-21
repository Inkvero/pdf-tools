// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The package's name and version, read from package.json when the package is built (the bundle holds the two
// strings, not the file), so that what this version writes is the same on every run.

import pkg from '../package.json' with { type: 'json' };

/** The name and version of this package, as written into the files it makes (`@inkvero/pdf-tools 0.4.0`). */
export const PRODUCER: string = `${pkg.name} ${pkg.version}`;
