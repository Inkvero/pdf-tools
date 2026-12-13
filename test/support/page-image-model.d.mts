// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

export interface ModelExpected {
  pageIndex: number;
  rotate: 0 | 90 | 180 | 270;
  image: { width: number; height: number; components: 1 | 3; colorSpace: string; filter: string; data: Uint8Array };
  mask: null | { width: number; height: number; filter: string | null };
}

export interface ModelVerdict {
  /** `true`: the page has the accepted form; `false`: `ok: true` is a false accept; `null`: the rules leave it open. */
  inForm: boolean | null;
  why?: string;
  expected?: ModelExpected;
}

export function oracle(model: unknown, options?: Record<string, unknown>): ModelVerdict;
