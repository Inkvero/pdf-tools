// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

import type { ModelVerdict } from './page-image-model.mjs';

export interface Mutant {
  id: string;
  seed: number;
  index: number;
  baseId: string;
  steps: string[];
  desc: string;
  model: unknown;
  options: Record<string, unknown>;
  readonly bytes: Uint8Array;
  readonly verdict: ModelVerdict;
}

export function mutantAt(seed: number, index: number): Mutant;
export function mutants(range?: { seed?: number; count?: number; start?: number }): Generator<Mutant, void, void>;
