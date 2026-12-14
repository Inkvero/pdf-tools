// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

/** What a fixture's call must give: `ok: true`, a refusal by reason and detail, or an error by code. */
export type Expectation = 'ok' | { reasons: string[]; detail?: string; orThrows?: string[] } | { throws: string[] };

export interface Fixture {
  id: string;
  group: string;
  desc: string;
  expect: Expectation;
  /** The options of the call, as given (some are invalid on purpose). */
  options: Record<string, unknown>;
  /** The description the file is built from. */
  model: unknown;
  /** Set when the independent reader cannot judge the file (a damaged or repaired file): any refusal is right. */
  oracleUnsure?: boolean;
  /** Set when the independent reader reads classic files only and the file is not one (object or cross-reference streams). */
  noByteOracle?: boolean;
  /** A command-line tool the fixture is built with; without it the fixture is skipped. */
  needs?: string;
  bytes(): Uint8Array;
}

export function fixtures(): Fixture[];
