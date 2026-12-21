// Copyright 2026 The Inkvero Authors
// SPDX-License-Identifier: Apache-2.0

// One input's pages, copied for a merged file: every object its pages reach, written with the serialiser, each
// reference noted as a slot (where it goes in the object's bytes and which object it points to) rather than as a
// number. Numbers are given only when the merged file is written, so that the objects of one input never depend on
// what was added before or after it.
//
// Objects are visited depth first, from each page in order, following references in the order they are written;
// that order is the order in which the merged file numbers them. The same walk finds the cycles (Tarjan's strongly
// connected components), so that each object's content key is made after the keys of everything it points to:
//
// - an object in no cycle gets a key from its own bytes, where its slots point, the keys of their targets and its
//   stream data (SHA-256). Objects with equal keys are written once: an object equal to one kept already (from this
//   input or an earlier one) is not kept again, and references to it lead to the one kept;
// - pages, annotations and every object in a cycle are kept as they are, by identity: each is its own object.
//
// What is copied is decided by the rules a merge accepts inputs by (mergeable.ts): each definition met is checked,
// each object's value may come back with entries left out, and a stream's data is what its /Length gives. The rules
// check each value in steps, where the copy meets it (a reference where the writer meets it), so that the checks run
// in the order they would at once and a file outside the form in two ways is refused for the same one.

import { createHash } from 'node:crypto';
import type { PageNode } from './document.ts';
import { limitError, PdfToolsError } from './errors.ts';
import { INHERITED, type Inheritance } from './mergeable.ts';
import type { Definition, Reader } from './reader.ts';
import { ByteWriter, writeEntrySteps, writeName, writeStreamDictSteps, writeValueSteps, type RefSteps } from './serialise.ts';
import { PdfDict, PdfRef, type PdfValue } from './values.ts';
import type { Work } from './work.ts';

/** A slot's target that is the merged file's page tree, which belongs to no input. */
export const ROOT = -1;

/** The objects one input adds: ids `first` to `first + count - 1`. */
export interface Chunk {
  readonly first: number;
  readonly count: number;
  /** The objects' bytes one after another: object `k` (id `first + k`) from `bodyAt[k]` to `bodyAt[k + 1]`. */
  readonly bodies: Uint8Array;
  readonly bodyAt: Int32Array;
  /**
   * The slots, two numbers each: the offset in the object's bytes where the reference goes, and the id it points
   * to (or ROOT). Object `k`'s are the numbers from `slotAt[k]` to `slotAt[k + 1]`.
   */
  readonly slots: Int32Array;
  readonly slotAt: Int32Array;
  /** Each object's stream data (a copy of its own), or undefined. */
  readonly data: (Uint8Array | undefined)[];
  /** Each object's content key, or undefined for one kept by identity. */
  readonly keys: (string | undefined)[];
}

/** What one input adds to a merger. */
export interface CopiedInput {
  chunk: Chunk;
  /** Every object the input's pages reach, by id, each once, in the order of the walk (the padding page last). */
  order: Int32Array;
  /** The input's pages by id, in order, then the padding page if there is one. */
  pages: Int32Array;
  padded: boolean;
  /**
   * The output intent, when one was copied: its id, and every object it reaches that the pages do not, by id, each
   * once, in the order of the walk. These are written only when the merged file carries this input's output intent.
   */
  intent: { root: number; order: Int32Array } | undefined;
  /**
   * Whether the output intent was left out because it, or something it reaches, is outside the form a merge accepts
   * (`NOT_MERGEABLE` or `DAMAGED` from its copy): then nothing of it is kept, as if it had not been asked for.
   */
  intentRefused: boolean;
}

/** The objects kept already, as `copyInput` looks them up. */
export interface KeptIndex {
  /** The next id to give. */
  readonly count: number;
  /** The id of the object kept with content key `key`. */
  find(key: string): number | undefined;
}

/** What decides what is copied: the checks of each definition and object, and the values written. */
export interface CopyRules {
  /** Each reference the copy follows, with the definition in force for its number, before that definition is used; throws to refuse the input. */
  reference(ref: PdfRef, d: Definition): void;
  /** Each definition the copy meets (also one whose value is null), once, before its value is used; throws to refuse the input. */
  definition(d: Definition): void;
  /** A reference that leads to the catalog or to a page tree node above the pages: throws to refuse the input, or returns, and the reference is written null. */
  cut(): void;
  /** The value to write for an object the pages reach (or an attribute a page inherits), in steps. */
  objectSteps(value: PdfValue): Generator<void, PdfValue, void>;
  /** The value to write for a page dictionary, in steps. */
  pageSteps(page: PdfDict): Generator<void, PdfDict, void>;
  /** The data to write for a stream. */
  data(dict: PdfDict): Uint8Array;
}

export interface CopySettings {
  /** Add a blank A4 portrait page after an input with an odd number of pages. */
  padToEven: boolean;
  /** The page entries that are not copied (besides `/Parent`, which is written anew). */
  pageDrops: ReadonlySet<string>;
  rules: CopyRules;
  /** How many new objects the input's pages may add (`room`), and the limit that bounds it (`maxMergedObjects`). */
  objects: { room: number; limit: number };
  /**
   * How many bytes the new objects the input's pages reach may add to the merged file (`room`: the limit less the
   * part of the file no add takes away, as it stands before this one), and the limit (`maxMergedBytes`).
   */
  bytes: { room: number; limit: number };
  /** The attributes each page inherits (from `checkDocument`). */
  inherited: Inheritance;
  /**
   * The output intent to copy after the pages (as the catalog's `/OutputIntents` holds it), if any, and the rules
   * its objects are copied by (those of the pages, noting what they find apart, so that a refused intent notes nothing).
   */
  intent?: { value: PdfValue; rules: CopyRules };
}

/** The blank A4 portrait page, before and after its slot for `/Parent`. */
const BLANK_HEAD = new Uint8Array(Buffer.from('<</Type/Page/Parent ', 'latin1'));
const BLANK_TAIL = new Uint8Array(Buffer.from('/MediaBox[0 0 595.28 841.89]/Resources<<>>>>', 'latin1'));

/** How much is hashed, written or copied between two steps. */
const BYTE_STEP = 64 * 1024;
/** References written between two steps, inside an object that holds many. */
const REF_STEP = 1024;

const PLAIN = 0;
/** An annotation: kept by identity. */
const IDENTITY = 1;
/** A page: kept by identity, written with its attributes made explicit. */
const PAGE = 2;

/** Writes a whole number as 4 bytes (little-endian) into a hash's input. */
function int32(w: ByteWriter, n: number): void {
  w.room(4);
  const b = w.bytes;
  const at = w.length;
  b[at] = n & 0xff;
  b[at + 1] = (n >>> 8) & 0xff;
  b[at + 2] = (n >>> 16) & 0xff;
  b[at + 3] = (n >>> 24) & 0xff;
  w.length = at + 4;
}

/** What `find` gives for an object met for the first time, which the rules check before it is a node (`walkNew`). */
const NEW = -2;

const internal = (reason: string): PdfToolsError => new PdfToolsError('INTERNAL', 'an internal error occurred; please report it', { reason });

/** The copy of one input: its objects as local nodes, numbered in the order the walk first meets them. */
class InputCopy {
  private readonly reader: Reader;
  private readonly work: Work;
  private readonly kept: KeptIndex;
  private readonly settings: CopySettings;
  /** Page tree nodes above the pages, and the catalog: a reference to one from what the pages reach is `rules.cut`. */
  private readonly cut = new Set<PdfDict>();
  /** The definitions checked by `rules.definition`. */
  private readonly checked = new Set<Definition>();
  /** The rules in force: the pages', then the output intent's. */
  private rules: CopyRules;
  /** The object `find` last gave NEW for: its definition and value. */
  private newDefinition: Definition | undefined;
  private newValue: PdfValue = null;

  // ---- the local nodes, by index ----
  private readonly values: PdfValue[] = [];
  private readonly kinds: number[] = [];
  private readonly frames: (PageNode | undefined)[] = [];
  private readonly byDef = new Map<Definition, number>();
  private readonly bodyStart: number[] = [];
  private readonly bodyEnd: number[] = [];
  private readonly slotStart: number[] = [];
  private readonly slotEnd: number[] = [];
  private readonly data: (Uint8Array | undefined)[] = [];
  /** The id each node is kept as (or leads to). */
  private readonly result: number[] = [];
  /** Each node's content key, or its identity (`I` and its id). */
  private readonly key: string[] = [];

  /**
   * Every node's bytes, one after another (but for those found equal to one kept, cut off the end when they are
   * last); and the slots, two numbers each (offset in the node's bytes, target node).
   */
  private readonly writer = new ByteWriter(1 << 16);
  private readonly slots: number[] = [];
  /** Where the bytes of the node being written start. */
  private current = 0;
  /** References written since the last step, and the writer's length then. */
  private sinceStep = 0;
  private stepAt = 0;
  /** The node of each `/Resources` dictionary a node of the page tree holds itself, by that node: one object for all its pages. */
  private readonly shared = new Map<PageNode, number>();

  // ---- what is kept ----
  /** The nodes kept as new objects, in the order of their ids. */
  private readonly fresh: number[] = [];
  /** New objects the pages reach (the others are the output intent's, which the merged file may not write), and their bytes as charged. */
  private pagesFresh = 0;
  private pagesBytes = 0;
  /** Whether the walk is in the pages (not in the output intent). */
  private inPages = true;
  private readonly freshKeys: (string | undefined)[] = [];
  private readonly local = new Map<string, number>();
  /** What a content key is made of besides an object's bytes and data: their lengths and its slots. */
  private readonly hashInput = new ByteWriter(1024);

  constructor(reader: Reader, work: Work, kept: KeptIndex, settings: CopySettings) {
    this.reader = reader;
    this.work = work;
    this.kept = kept;
    this.settings = settings;
    this.rules = settings.rules;
  }

  /** A new local node. */
  private node(value: PdfValue, kind: number, frame: PageNode | undefined): number {
    const v = this.values.length;
    this.values.push(value);
    this.kinds.push(kind);
    this.frames.push(frame);
    this.bodyStart.push(0);
    this.bodyEnd.push(0);
    this.slotStart.push(0);
    this.slotEnd.push(0);
    this.data.push(undefined);
    this.result.push(-1);
    this.key.push('');
    return v;
  }

  /** `rules.definition`, once for each definition. */
  private met(d: Definition): void {
    if (this.checked.has(d)) return;
    this.checked.add(d);
    this.rules.definition(d);
  }

  /**
   * The node of the object `ref` leads to, following a chain of references as `Reader.resolve` does, each
   * reference and definition on the way checked; undefined when it leads to nothing (written as null). NEW for an
   * object met for the first time: `walkNew` checks it and makes its node.
   */
  private find(ref: PdfRef): number | undefined {
    const { reader } = this;
    let definition = reader.inForce(ref.num);
    let value: PdfValue = definition ? definition.value : null;
    if (definition) {
      this.rules.reference(ref, definition);
      this.met(definition);
    }
    for (let hops = 1; value instanceof PdfRef; hops += 1) {
      if (hops >= this.work.limits.maxDepth) return undefined;
      const next: PdfRef = value;
      definition = reader.inForce(next.num);
      value = definition ? definition.value : null;
      if (definition) {
        this.rules.reference(next, definition);
        this.met(definition);
      }
    }
    if (definition === undefined || value === null) return undefined;
    const t = this.byDef.get(definition);
    if (t !== undefined) return t;
    if (value instanceof PdfDict && this.cut.has(value)) {
      this.rules.cut();
      return undefined;
    }
    this.newDefinition = definition;
    this.newValue = value;
    return NEW;
  }

  /** The node of the object `find` gave NEW for (`definition`, `value`): its value as the rules make it, in steps. */
  private *walkNew(definition: Definition, value: PdfValue): Generator<void, number, void> {
    const t = this.node(yield* this.rules.objectSteps(value), PLAIN, undefined);
    this.byDef.set(definition, t);
    return t;
  }

  /** As `find`, with an object met for the first time checked (in steps) and made a node. */
  private *target(ref: PdfRef): Generator<void, number | undefined, void> {
    const t = this.find(ref);
    return t === NEW ? yield* this.walkNew(this.newDefinition!, this.newValue) : t;
  }

  /** A slot for node `t` where the writer is, or `null` for a reference that leads to nothing kept. */
  private slot(w: ByteWriter, t: number | undefined): void {
    if (t === undefined) w.text('null');
    else this.slots.push(w.length - this.current, t);
    this.sinceStep += 1;
  }

  /**
   * References in the bytes being written: a slot, at once, or after the steps that check an object met for the first
   * time (the writer runs them where it meets the reference).
   */
  private readonly ref: RefSteps = (w, r) => {
    const t = this.find(r);
    if (t !== NEW) {
      this.slot(w, t);
      return undefined;
    }
    return this.slotNew(w, this.newDefinition!, this.newValue);
  };

  private *slotNew(w: ByteWriter, definition: Definition, value: PdfValue): Generator<void, void, void> {
    this.slot(w, yield* this.walkNew(definition, value));
  }

  /**
   * Whether to give a step inside the object being written: after every REF_STEP references and every BYTE_STEP
   * bytes written, with a checkpoint.
   */
  private readonly due = (): boolean => {
    if (this.sinceStep < REF_STEP && this.writer.length - this.stepAt < BYTE_STEP) return false;
    this.sinceStep = 0;
    this.stepAt = this.writer.length;
    this.work.checkpoint();
    return true;
  };

  /**
   * The pages as local nodes, in order, with their annotations marked to be kept by identity; one step per page,
   * and per 4,096 nodes of the page tree.
   */
  *pages(catalog: PdfDict, leaves: PageNode[]): Generator<void, number[], void> {
    this.cut.add(catalog);
    let nodes = 0;
    for (const leaf of leaves) {
      for (let up = leaf.up; up && !this.cut.has(up.node); up = up.up) {
        this.cut.add(up.node);
        if ((++nodes & 4095) === 0) yield;
      }
      yield;
    }
    const pages: number[] = [];
    for (const leaf of leaves) {
      yield;
      const definition = leaf.via instanceof PdfRef ? this.reader.resolveWithDefinition(leaf.via).definition : undefined;
      if (definition !== undefined) this.met(definition);
      const known = definition === undefined ? undefined : this.byDef.get(definition);
      // A page the tree lists twice is copied twice: each place in the tree is a page of its own (references to it
      // lead to the first).
      const v = this.node(yield* this.rules.pageSteps(leaf.node), PAGE, leaf);
      if (definition !== undefined && known === undefined) this.byDef.set(definition, v);
      pages.push(v);
    }
    let steps = 0;
    for (const leaf of leaves) {
      yield;
      const annots = this.reader.resolve(leaf.node.get('Annots'));
      if (!Array.isArray(annots)) continue;
      for (const a of annots) {
        if ((++steps & 4095) === 0) yield;
        if (!(a instanceof PdfRef)) continue;
        const t = yield* this.target(a);
        if (t !== undefined && this.kinds[t] === PLAIN) this.kinds[t] = IDENTITY;
      }
    }
    return pages;
  }

  /** Writes node `v`'s bytes and notes its slots; a step after every REF_STEP references. */
  private *write(v: number): Generator<void, void, void> {
    const w = this.writer;
    this.current = w.length;
    this.bodyStart[v] = w.length;
    this.slotStart[v] = this.slots.length;
    const value = this.values[v];
    if (this.kinds[v] === PAGE) {
      yield* this.writePage(w, this.frames[v]!, value as PdfDict);
    } else if (value instanceof PdfDict && value.stream) {
      const data = this.rules.data(value);
      yield* writeStreamDictSteps(w, value, data.length, this.ref, this.due);
      this.data[v] = data;
    } else {
      yield* writeValueSteps(w, value, this.ref, this.due);
    }
    this.bodyEnd[v] = w.length;
    this.slotEnd[v] = this.slots.length;
  }

  /**
   * A page (`page`, the value to write for `frame.node`): its entries in order, `/Parent` leading to the merged
   * page tree, the dropped entries left out; then each inherited attribute the page does not have itself, from the
   * nearest node above it that has it, and `/Resources<<>>` when none has resources. An attribute given as null (or
   * as a reference to nothing) counts as not given. A `/Resources` dictionary a node holds itself is written once,
   * as an object of its own that each page below it refers to, so that what the node holds is not written again
   * for every page.
   */
  private *writePage(w: ByteWriter, frame: PageNode, page: PdfDict): Generator<void, void, void> {
    const { reader } = this;
    const given = (node: PdfDict, key: string): boolean => node.has(key) && reader.resolve(node.get(key)) !== null;
    const inherited = this.settings.inherited.get(frame);
    if (inherited === undefined) throw internal('inherited');
    let parent = false;
    const writeParent = (): void => {
      writeName(w, 'Parent');
      w.byte(0x20);
      this.slots.push(w.length - this.current, ROOT);
      parent = true;
    };
    w.byte(0x3c);
    w.byte(0x3c);
    for (const [key, value] of page.entries) {
      if (key === 'Parent') {
        if (!parent) writeParent();
        continue;
      }
      if (this.settings.pageDrops.has(key)) continue;
      if (INHERITED.includes(key) && !given(page, key)) continue;
      yield* writeEntrySteps(w, key, value, this.ref, this.due);
    }
    if (!parent) writeParent();
    for (let i = 0; i < INHERITED.length; i += 1) {
      const key = INHERITED[i];
      const from = inherited[i];
      // (Written above: the page's own.)
      if (from?.holder === frame) continue;
      if (from === undefined) {
        // (No resources anywhere: an empty dictionary, which readers take as the default anyway.)
        if (key === 'Resources') w.text('/Resources<<>>');
        continue;
      }
      if (key === 'Resources' && from.value instanceof PdfDict) {
        let t = this.shared.get(from.holder);
        if (t === undefined) {
          t = this.node(yield* this.rules.objectSteps(from.value), PLAIN, undefined);
          this.shared.set(from.holder, t);
        }
        writeName(w, key);
        w.byte(0x20);
        this.slots.push(w.length - this.current, t);
        this.sinceStep += 1;
        continue;
      }
      yield* writeEntrySteps(w, key, yield* this.rules.objectSteps(from.value), this.ref, this.due);
    }
    w.byte(0x3e);
    w.byte(0x3e);
  }

  // ---- the walk's state, kept from one call of `walk` to the next ----
  private readonly index: number[] = [];
  private readonly low: number[] = [];
  private readonly onStack: boolean[] = [];
  private readonly selfLoop: boolean[] = [];
  private readonly cursor: number[] = [];
  private counter = 0;

  /**
   * The walk: depth first from each root in order, each node written when it is first met, each strongly connected
   * component settled when the walk leaves it, after everything it points to; a checkpoint and a step for each node
   * met, each node left and each node of a component kept as it is. A further call goes on with the nodes the calls
   * before met, as one walk over all the roots would.
   */
  *walk(roots: number[], order: number[]): Generator<void, void, void> {
    const { index, low, onStack, selfLoop, cursor } = this;
    const stack: number[] = [];
    const calls: number[] = [];
    const visit = (v: number): Generator<void, void, void> => {
      index[v] = this.counter;
      low[v] = this.counter;
      this.counter += 1;
      order.push(v);
      stack.push(v);
      onStack[v] = true;
      this.work.checkpoint();
      return this.enter(v, calls);
    };
    for (const root of roots) {
      if (index[root] !== undefined) continue;
      yield* visit(root);
      yield;
      while (calls.length > 0) {
        const v = calls[calls.length - 1];
        if (cursor[v] < this.slotEnd[v]) {
          const w = this.slots[cursor[v] + 1];
          cursor[v] += 2;
          if (w === ROOT) continue;
          if (index[w] === undefined) {
            yield* visit(w);
            yield;
          } else if (onStack[w]) {
            if (w === v) selfLoop[v] = true;
            if (index[w] < low[v]) low[v] = index[w];
          }
          continue;
        }
        calls.pop();
        if (low[v] === index[v]) {
          const members: number[] = [];
          let m: number;
          do {
            m = stack.pop()!;
            onStack[m] = false;
            members.push(m);
          } while (m !== v);
          if (members.length === 1 && !selfLoop[v] && this.kinds[v] === PLAIN) {
            yield* this.settleByContent(v);
          } else {
            for (const member of members) {
              this.keep(member, undefined);
              this.work.checkpoint();
              yield;
            }
          }
        }
        if (calls.length > 0) {
          const u = calls[calls.length - 1];
          if (low[v] < low[u]) low[u] = low[v];
        }
        this.work.checkpoint();
        yield;
      }
    }
  }

  /**
   * Node `v` as a new object (with its content key, or by identity). One the pages reach is counted first against
   * the room for objects and for bytes: its bytes as the merged file writes them besides the digits of numbers (as
   * `fixedLength` in merger.ts counts them) and its 20-byte entry in the cross-reference table. That is never more
   * than it adds to the part of the file no later add takes away, so it refuses only an add the merged file's
   * extent would refuse, and it does so before the copy goes on.
   */
  private keep(v: number, key: string | undefined): void {
    if (this.inPages) {
      const { room, limit } = this.settings.objects;
      if (this.pagesFresh >= room) throw limitError('maxMergedObjects', limit, 'the merged file would have too many objects');
      let bytes = 20 + 15 + this.bodyEnd[v] - this.bodyStart[v];
      for (let s = this.slotStart[v]; s < this.slotEnd[v]; s += 2) bytes += this.slots[s + 1] === ROOT ? 5 : 4;
      const data = this.data[v];
      if (data !== undefined) bytes += 18 + data.length;
      if (this.pagesBytes + bytes > this.settings.bytes.room) throw limitError('maxMergedBytes', this.settings.bytes.limit, 'the merged file would be too large');
      this.pagesFresh += 1;
      this.pagesBytes += bytes;
    }
    const id = this.kept.count + this.fresh.length;
    this.fresh.push(v);
    this.freshKeys.push(key);
    this.result[v] = id;
    this.key[v] = key ?? `I${id};`;
    if (key !== undefined) this.local.set(key, id);
  }

  /** Writes node `v` (in steps), then puts it on the walk's stack of calls. */
  private *enter(v: number, calls: number[]): Generator<void, void, void> {
    yield* this.write(v);
    this.cursor[v] = this.slotStart[v];
    calls.push(v);
  }

  /**
   * Node `v`, in no cycle: its content key, then the object kept with that key, or itself as a new one. The key is
   * the SHA-256 of its length, its bytes, its slots (each one's offset and the key of its target) and its stream
   * data, hashed where they are, a step after every BYTE_STEP bytes. A node found equal to one kept is not needed
   * any more: when its bytes are the last the writer holds, they are cut off it at once.
   */
  private *settleByContent(v: number): Generator<void, void, void> {
    const { writer } = this;
    const h = this.hashInput;
    const hash = createHash('sha256');
    const start = this.bodyStart[v];
    const end = this.bodyEnd[v];
    h.length = 0;
    int32(h, end - start);
    hash.update(h.bytes.subarray(0, h.length));
    for (let at = start; at < end; at += BYTE_STEP) {
      hash.update(writer.bytes.subarray(at, Math.min(end, at + BYTE_STEP)));
      if (at + BYTE_STEP < end) {
        this.work.checkpoint();
        yield;
      }
    }
    h.length = 0;
    int32(h, (this.slotEnd[v] - this.slotStart[v]) / 2);
    for (let s = this.slotStart[v]; s < this.slotEnd[v]; s += 2) {
      int32(h, this.slots[s]);
      const t = this.slots[s + 1];
      h.text(t === ROOT ? 'R' : this.key[t]);
      if (h.length >= BYTE_STEP) {
        hash.update(h.bytes.subarray(0, h.length));
        h.length = 0;
        this.work.checkpoint();
        yield;
      }
    }
    hash.update(h.bytes.subarray(0, h.length));
    const data = this.data[v];
    if (data === undefined) {
      hash.update('N');
    } else {
      hash.update('S');
      for (let at = 0; at < data.length; at += BYTE_STEP) {
        hash.update(data.subarray(at, Math.min(data.length, at + BYTE_STEP)));
        this.work.checkpoint();
        yield;
      }
    }
    const key = `H${hash.digest('latin1')}`;
    const found = this.kept.find(key) ?? this.local.get(key);
    if (found === undefined) {
      this.keep(v, key);
      return;
    }
    this.result[v] = found;
    this.key[v] = key;
    this.data[v] = undefined;
    // (Everything written after it was in its own component, settled already, and cut off too: else it is kept.)
    if (end === writer.length && this.slotEnd[v] === this.slots.length) {
      writer.length = start;
      this.slots.length = this.slotStart[v];
      if (this.stepAt > start) this.stepAt = start;
    }
  }

  /**
   * The node of the output intent, as the catalog's `/OutputIntents` holds it: a reference (followed and checked as
   * every reference is) or a dictionary; undefined for anything else. From here on, new objects are the intent's,
   * copied by `rules`.
   */
  *intentRoot(value: PdfValue, rules: CopyRules): Generator<void, number | undefined, void> {
    this.inPages = false;
    this.rules = rules;
    if (value instanceof PdfRef) return yield* this.target(value);
    if (value instanceof PdfDict && !value.stream) return this.node(yield* this.rules.objectSteps(value), PLAIN, undefined);
    return undefined;
  }

  /** How many new objects are kept now: a mark to go back to with `back`. */
  mark(): number {
    return this.fresh.length;
  }

  /**
   * Back to `mark`, after the walk from it was given up: the objects it kept are not kept, and later ones are not found
   * equal to them. Everything before the mark is as it was: the walk from it settled only nodes it met first.
   */
  back(mark: number): void {
    const first = this.kept.count + mark;
    for (let k = mark; k < this.fresh.length; k += 1) {
      const key = this.freshKeys[k];
      if (key !== undefined && this.local.get(key) === first + (k - mark)) this.local.delete(key);
    }
    this.fresh.length = mark;
    this.freshKeys.length = mark;
    this.rules = this.settings.rules;
  }

  /** The padding page: a blank A4 portrait page, kept by identity. */
  pad(): number {
    this.inPages = true;
    const v = this.node(null, PAGE, undefined);
    const w = this.writer;
    this.bodyStart[v] = w.length;
    this.slotStart[v] = this.slots.length;
    w.raw(BLANK_HEAD);
    this.slots.push(w.length - this.bodyStart[v], ROOT);
    w.raw(BLANK_TAIL);
    this.bodyEnd[v] = w.length;
    this.slotEnd[v] = this.slots.length;
    this.keep(v, undefined);
    return v;
  }

  /** The new objects packed into one chunk, each stream's data copied; one step per object, and per BYTE_STEP bytes copied. */
  *pack(): Generator<void, Chunk, void> {
    const n = this.fresh.length;
    let bodyBytes = 0;
    let slotNumbers = 0;
    for (const v of this.fresh) {
      bodyBytes += this.bodyEnd[v] - this.bodyStart[v];
      slotNumbers += this.slotEnd[v] - this.slotStart[v];
    }
    const bodies = new Uint8Array(bodyBytes);
    const bodyAt = new Int32Array(n + 1);
    const slots = new Int32Array(slotNumbers);
    const slotAt = new Int32Array(n + 1);
    const data: (Uint8Array | undefined)[] = [];
    let b = 0;
    let s = 0;
    for (let k = 0; k < n; k += 1) {
      const v = this.fresh[k];
      bodyAt[k] = b;
      slotAt[k] = s;
      const start = this.bodyStart[v];
      const end = this.bodyEnd[v];
      for (let at = start; at < end; at += BYTE_STEP) {
        bodies.set(this.writer.bytes.subarray(at, Math.min(end, at + BYTE_STEP)), b + at - start);
        if (at + BYTE_STEP < end) {
          this.work.checkpoint();
          yield;
        }
      }
      b += end - start;
      for (let i = this.slotStart[v]; i < this.slotEnd[v]; i += 2) {
        const t = this.slots[i + 1];
        const id = t === ROOT ? ROOT : this.result[t];
        if (id < 0 && id !== ROOT) throw internal('slot');
        slots[s] = this.slots[i];
        slots[s + 1] = id;
        s += 2;
      }
      // (A copy, never a view: a view would keep the whole input in memory.)
      const d = this.data[v];
      if (d === undefined) {
        data.push(undefined);
      } else {
        const own = new Uint8Array(d.length);
        for (let at = 0; at < d.length; at += BYTE_STEP) {
          own.set(d.subarray(at, Math.min(d.length, at + BYTE_STEP)), at);
          if (at + BYTE_STEP < d.length) {
            this.work.checkpoint();
            yield;
          }
        }
        data.push(own);
      }
      this.work.checkpoint();
      yield;
    }
    bodyAt[n] = b;
    slotAt[n] = s;
    return { first: this.kept.count, count: n, bodies, bodyAt, slots, slotAt, data, keys: this.freshKeys };
  }

  /**
   * Every object `order` lists, by id, each once, in the order of the walk, without those in `seen` (which gets
   * them); then `extra`. One step per 4,096.
   */
  *ids(order: number[], extra: number | undefined, seen: Set<number>): Generator<void, Int32Array, void> {
    const out: number[] = [];
    let steps = 0;
    for (const v of order) {
      if ((++steps & 4095) === 0) yield;
      const id = this.result[v];
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    if (extra !== undefined) out.push(this.result[extra]);
    return Int32Array.from(out);
  }

  idOf(v: number): number {
    return this.result[v];
  }
}

/**
 * Copies what the pages of an input reach, as the objects a merger adds. `leaves` are its pages as `readPages`
 * found them. Nothing of the input's buffer is kept: bytes are written anew, stream data copied. Each input value is
 * written once. A checkpoint of `work` and a step per object written (and inside one, per 1,024 references and per
 * 64 KB written or decoded), per object the walk leaves, per object packed, and per 64 KB hashed or copied.
 */
export function* copyInput(reader: Reader, work: Work, catalog: PdfDict, leaves: PageNode[], kept: KeptIndex, settings: CopySettings): Generator<void, CopiedInput, void> {
  const copy = new InputCopy(reader, work, kept, settings);
  const roots = yield* copy.pages(catalog, leaves);
  const order: number[] = [];
  yield* copy.walk(roots, order);
  // The output intent, after everything the pages reach: what it shares with them is numbered with them. An intent
  // outside the accepted form (a refusal or damage found in its copy) is left out, and nothing of it is kept.
  const split = order.length;
  let intent: number | undefined;
  let intentRefused = false;
  if (settings.intent !== undefined) {
    const mark = copy.mark();
    try {
      intent = yield* copy.intentRoot(settings.intent.value, settings.intent.rules);
      if (intent !== undefined) yield* copy.walk([intent], order);
    } catch (error) {
      if (!(error instanceof PdfToolsError) || (error.code !== 'NOT_MERGEABLE' && error.code !== 'DAMAGED')) throw error;
      copy.back(mark);
      order.length = split;
      intent = undefined;
      intentRefused = true;
    }
  }
  const padded = settings.padToEven && roots.length % 2 === 1;
  const blank = padded ? copy.pad() : undefined;
  const chunk = yield* copy.pack();
  const pages = new Int32Array(roots.length + (blank === undefined ? 0 : 1));
  for (let i = 0; i < roots.length; i += 1) pages[i] = copy.idOf(roots[i]);
  if (blank !== undefined) pages[roots.length] = copy.idOf(blank);
  const seen = new Set<number>();
  const pageOrder = yield* copy.ids(order.slice(0, split), blank, seen);
  const intentOrder = intent === undefined ? undefined : yield* copy.ids(order.slice(split), undefined, seen);
  return { chunk, order: pageOrder, pages, padded, intent: intent === undefined ? undefined : { root: copy.idOf(intent), order: intentOrder! }, intentRefused };
}
