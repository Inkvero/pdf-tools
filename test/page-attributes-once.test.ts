// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// The attributes pages inherit, as a merge works them out: once for each node of the page tree, from the node above
// it, however many pages are under it. The result is the one a walk up from each page to the root gives, for page
// trees generated from fixed seeds (attributes given, given as null, or by a reference that leads nowhere, at any
// depth); and a deep node under many pages has its entries looked into once. The files are made in code.

import { analyse, readPages, type PageNode, type Reading } from '../src/document.ts';
import { INHERITED, inheritance } from '../src/mergeable.ts';
import { readArguments } from '../src/options.ts';
import type { Reader } from '../src/reader.ts';
import { PdfDict } from '../src/values.ts';
import { drive, Work } from '../src/work.ts';
import { buildPdf, type PdfObject } from './support/build.ts';

/** Runs `steps` to the end and gives its value. */
function run<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The reader of `bytes`, its pages, and the budget. */
async function opened(bytes: Uint8Array): Promise<{ reader: Reader; leaves: PageNode[]; work: Work }> {
  const snapshot = readArguments(bytes, {});
  const work = new Work(snapshot.limits, undefined);
  const reading: Partial<Reading> = {};
  await drive(analyse(snapshot, work, reading), work);
  const { reader, catalog } = reading as Reading;
  const leaves: PageNode[] = [];
  await drive(readPages(reader, catalog, 0, leaves), work);
  return { reader, leaves, work };
}

/** For each attribute, the nearest node from `leaf` up that gives it: as a reader that walks up from each page finds it. */
function walkedUp(reader: Reader, leaf: PageNode): ({ value: unknown; holder: PageNode } | undefined)[] {
  return INHERITED.map((key) => {
    for (let n: PageNode | undefined = leaf; n !== undefined; n = n.up) {
      if (n.node.has(key) && reader.resolve(n.node.get(key)) !== null) return { value: n.node.get(key), holder: n };
    }
    return undefined;
  });
}

/** A seeded generator of whole numbers below `n`. */
function random(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** Some of the inherited attributes, each given, given as null, or by a reference to nothing. */
function attributes(rand: (n: number) => number): string {
  const out: string[] = [];
  const forms: Record<string, string[]> = {
    Resources: ['<< /Font << >> >>', 'null', '999 0 R', '<< >>'],
    MediaBox: ['[0 0 595 842]', '[0 0 612 792]', 'null', '999 0 R'],
    CropBox: ['[10 10 500 700]', 'null'],
    Rotate: ['90', '0', 'null', '999 0 R'],
  };
  for (const key of INHERITED) if (rand(3) === 0) out.push(`/${key} ${forms[key][rand(forms[key].length)]}`);
  return out.join(' ');
}

/** A page tree of random shape: nodes with 1 to 4 kids, pages at any depth, attributes anywhere. */
function randomTree(rand: (n: number) => number): Uint8Array {
  const objects: PdfObject[] = [
    { num: 1, body: '<< /Type /Catalog /Pages 10 0 R >>' },
    { num: 4, dict: '', stream: 'BT /F1 12 Tf 72 760 Td (Registration form) Tj ET\n' },
  ];
  let next = 10;
  const node = (num: number, parent: number | undefined, depth: number): number => {
    // (At most a few hundred objects in all.)
    const isPage = depth > 0 && (depth >= 12 || objects.length > 300 || rand(3) === 0);
    const up = parent === undefined ? '' : `/Parent ${parent} 0 R`;
    if (isPage) {
      objects.push({ num, body: `<< /Type /Page ${up} /Contents 4 0 R ${attributes(rand)} >>` });
      return 1;
    }
    const kids: number[] = [];
    let count = 0;
    for (let k = 1 + rand(4); k > 0; k -= 1) {
      const kid = (next += 1);
      kids.push(kid);
      count += node(kid, num, depth + 1);
    }
    objects.push({ num, body: `<< /Type /Pages ${up} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${count} ${attributes(rand)} >>` });
    return count;
  };
  node(10, undefined, 0);
  return buildPdf({ objects });
}

describe('the attributes pages inherit', () => {
  it('are those a walk up from each page gives, for generated page trees', async () => {
    const rand = random(17);
    let pages = 0;
    for (let i = 0; i < 40; i += 1) {
      const o = await opened(randomTree(rand));
      const inherited = run(inheritance(o.reader, o.leaves, o.work));
      for (const leaf of o.leaves) {
        const got = inherited.get(leaf)!.map((g) => g && { value: g.value, holder: g.holder });
        expect(got).toEqual(walkedUp(o.reader, leaf));
        // (The same objects, not only equal ones.)
        got.forEach((g, k) => {
          const want = walkedUp(o.reader, leaf)[k];
          expect(g?.holder).toBe(want?.holder);
          expect(g?.value).toBe(want?.value);
        });
      }
      pages += o.leaves.length;
    }
    expect(pages).toBeGreaterThan(200);
  });

  it('are worked out once for each node: a chain of 40 nodes above 300 pages looks into each node once', async () => {
    const objects: PdfObject[] = [{ num: 1, body: '<< /Type /Catalog /Pages 10 0 R >>' }, { num: 4, dict: '', stream: 'BT ET\n' }];
    const depth = 40;
    const pages = Array.from({ length: 300 }, (_, i) => 100 + i);
    for (let i = 0; i < depth; i += 1) {
      const kids = i + 1 < depth ? `${11 + i} 0 R` : pages.map((p) => `${p} 0 R`).join(' ');
      objects.push({ num: 10 + i, body: `<< /Type /Pages ${i > 0 ? `/Parent ${9 + i} 0 R` : '/MediaBox [0 0 595 842]'} /Kids [${kids}] /Count ${pages.length} >>` });
    }
    for (const p of pages) objects.push({ num: p, body: `<< /Type /Page /Parent ${9 + depth} 0 R /Contents 4 0 R >>` });
    const o = await opened(buildPdf({ objects }));
    expect(o.leaves).toHaveLength(300);
    // How often each node of the chain is asked for an attribute.
    const looks = new Map<PdfDict, number>();
    for (let n = o.leaves[0].up; n !== undefined; n = n.up) {
      const node = n.node;
      const has = node.has.bind(node);
      looks.set(node, 0);
      node.has = (key: string): boolean => {
        looks.set(node, looks.get(node)! + 1);
        return has(key);
      };
    }
    const inherited = run(inheritance(o.reader, o.leaves, o.work));
    expect(looks.size).toBe(depth);
    for (const n of looks.values()) expect(n).toBeLessThanOrEqual(INHERITED.length);
    // Every page has the root's media box.
    const root = o.leaves[0].up!;
    let top = root;
    while (top.up !== undefined) top = top.up;
    for (const leaf of o.leaves) expect(inherited.get(leaf)![1]?.holder).toBe(top);
  });
});
