// A connection's every object name, packed (DESIGN.md §3.3). BigQuery accounts can hold millions
// of tables; as ObjectNode objects that is ~1.7 GB, enough to crash the tab. Packed it is ~100 MB:
//
// - `parents`: each distinct parent path once, levels joined by SEP ("proj␁dataset"); "" for a
//   top-level object. Typically ~1 per 25 objects.
// - `names`: every object's own name, joined by "\n", with `starts` giving each one's offset.
// - `parentOf`, `types`, `kids`: per object, an index into `parents`, a type code, and whether it
//   has children (a project or dataset).
// - `hay`: the search text: normalized "parent␁name" per object, joined by "\n" with `hayStarts`.
//
// Objects are built only for what is shown (search hits, a place's contents). Plain arrays and
// typed arrays only, so the whole thing goes through postMessage and IndexedDB as is.

import type { ObjectNode, ObjectType } from "./types";

export const SEP = "\u0001";

const TYPES: ObjectType[] = ["database", "schema", "group", "table", "view", "materialized_view", "function", "dictionary", "dataset", "key", "file"];
const TYPE_CODE = new Map(TYPES.map((t, i) => [t, i]));

export interface PackedCatalog {
  count: number;
  parents: string[];
  names: string;
  starts: Uint32Array;
  parentOf: Uint32Array;
  types: Uint8Array;
  kids: Uint8Array;
  hay: string;
  hayStarts: Uint32Array;
}

export const norm = (s: string) => s.toLowerCase().replace(/-/g, "_");

/** A Uint32/Uint8 array that grows by doubling. */
class Grow<T extends Uint32Array | Uint8Array> {
  n = 0;
  constructor(private arr: T, private readonly make: (size: number) => T) {}
  push(v: number): void {
    if (this.n === this.arr.length) {
      const next = this.make(this.arr.length * 2);
      next.set(this.arr);
      this.arr = next;
    }
    this.arr[this.n++] = v;
  }
  done(): T {
    return this.arr.slice(0, this.n) as T;
  }
  /** What's filled so far, not copied. */
  view(): T {
    return this.arr.subarray(0, this.n) as T;
  }
}

/**
 * Adds objects one at a time (a BigQuery region's rows as they arrive) straight into the packed
 * layout: text into chunks joined at the end, numbers into growing typed arrays. At no point are
 * there millions of separate strings or objects (that alone took ~1.2 GB at 2.6M names).
 */
export class CatalogBuilder {
  private parents: string[] = [];
  private parentIx = new Map<string, number>();
  private names: string[] = [];
  private hay: string[] = [];
  private namesLen = 0;
  private hayLen = 0;
  private nameChunks: string[] = [];
  private hayChunks: string[] = [];
  private starts = new Grow(new Uint32Array(1024), (n) => new Uint32Array(n));
  private hayStarts = new Grow(new Uint32Array(1024), (n) => new Uint32Array(n));
  private parentOf = new Grow(new Uint32Array(1024), (n) => new Uint32Array(n));
  private types = new Grow(new Uint8Array(1024), (n) => new Uint8Array(n));
  private kids = new Grow(new Uint8Array(1024), (n) => new Uint8Array(n));
  /** Places (projects / datasets) already added, so one listed twice is kept once. Few of them. */
  private places = new Set<string>();

  get count(): number {
    return this.types.n;
  }

  add(nodes: Iterable<Pick<ObjectNode, "path" | "type" | "hasChildren">>): void {
    for (const n of nodes) this.addOne(n.path, n.type, n.hasChildren);
  }

  addOne(path: string[], type: ObjectType, hasChildren: boolean): void {
    const parent = path.length > 1 ? path.slice(0, -1).join(SEP) : "";
    const name = path[path.length - 1] ?? "";
    if (hasChildren) {
      const key = parent + SEP + name;
      if (this.places.has(key)) return;
      this.places.add(key);
    }
    let p = this.parentIx.get(parent);
    if (p === undefined) {
      p = this.parents.length;
      this.parents.push(parent);
      this.parentIx.set(parent, p);
    }
    this.starts.push(this.namesLen);
    this.namesLen += name.length + 1;
    this.names.push(name);
    const h = norm(parent ? parent + SEP + name : name);
    this.hayStarts.push(this.hayLen);
    this.hayLen += h.length + 1;
    this.hay.push(h);
    // Join every few thousand, so short strings don't pile up.
    if (this.names.length >= 4096) this.flush();
    this.parentOf.push(p);
    this.types.push(TYPE_CODE.get(type) ?? TYPE_CODE.get("table")!);
    this.kids.push(hasChildren ? 1 : 0);
  }

  private flush(): void {
    if (!this.names.length) return;
    this.nameChunks.push(this.names.join("\n") + "\n");
    this.hayChunks.push(this.hay.join("\n") + "\n");
    this.names = [];
    this.hay = [];
  }

  /**
   * A copy of what has been added so far, while adding goes on (a listing that takes minutes is
   * searchable as it arrives). Copies, so it can be handed to the worker.
   */
  snapshot(): PackedCatalog {
    this.flush();
    const names = this.nameChunks.join("");
    const hay = this.hayChunks.join("");
    // Joined once, kept as one chunk so the next snapshot doesn't join them all again.
    this.nameChunks = [names];
    this.hayChunks = [hay];
    const withEnd = (g: Grow<Uint32Array>, end: number) => {
      const out = new Uint32Array(g.n + 1);
      out.set(g.view());
      out[g.n] = end;
      return out;
    };
    return {
      count: this.types.n,
      parents: [...this.parents],
      names,
      starts: withEnd(this.starts, this.namesLen),
      parentOf: this.parentOf.view().slice(),
      types: this.types.view().slice(),
      kids: this.kids.view().slice(),
      hay,
      hayStarts: withEnd(this.hayStarts, this.hayLen),
    };
  }

  build(): PackedCatalog {
    this.flush();
    this.starts.push(this.namesLen);
    this.hayStarts.push(this.hayLen);
    const out: PackedCatalog = {
      count: this.types.n,
      parents: this.parents,
      names: this.nameChunks.join(""),
      starts: this.starts.done(),
      parentOf: this.parentOf.done(),
      types: this.types.done(),
      kids: this.kids.done(),
      hay: this.hayChunks.join(""),
      hayStarts: this.hayStarts.done(),
    };
    this.nameChunks = [];
    this.hayChunks = [];
    this.parentIx.clear();
    this.places.clear();
    return out;
  }
}

export function packCatalog(objects: Iterable<Pick<ObjectNode, "path" | "type" | "hasChildren">>): PackedCatalog {
  const b = new CatalogBuilder();
  b.add(objects);
  return b.build();
}

export const EMPTY_CATALOG: PackedCatalog = packCatalog([]);

const nameAt = (c: PackedCatalog, i: number) => c.names.slice(c.starts[i]!, c.starts[i + 1]! - 1);
const pathAt = (c: PackedCatalog, i: number): string[] => {
  const parent = c.parents[c.parentOf[i]!]!;
  return parent ? [...parent.split(SEP), nameAt(c, i)] : [nameAt(c, i)];
};

/** One object as an ObjectNode (meta: where it lives, "project.dataset"). */
export function nodeAt(c: PackedCatalog, i: number): ObjectNode {
  const path = pathAt(c, i);
  return { path, name: path[path.length - 1]!, type: TYPES[c.types[i]!] ?? "table", hasChildren: c.kids[i] === 1, meta: path.length > 1 ? path.slice(0, -1).join(".") : undefined };
}

export function unpackCatalog(c: PackedCatalog): ObjectNode[] {
  return Array.from({ length: c.count }, (_, i) => nodeAt(c, i));
}

/** A project / dataset named by its path, for a match that holds before the listed object. */
export function placeNode(path: string[]): ObjectNode {
  return { path, name: path[path.length - 1]!, type: path.length === 1 ? "database" : "dataset", hasChildren: true, meta: path.length > 1 ? path.slice(0, -1).join(".") : undefined };
}

// ---- Search -----------------------------------------------------------------------------------
// The box's text is split at spaces into words, lower case; "-" and "_" count as the same
// character (BigQuery dataset names can't hold "-", but people paste UUIDs with them).
// - A word with no dot must appear somewhere in the object's path.
// - A word with dots ("events.a1b2c3d4.pro") reads left to right along the path: each part in
//   the same level as the part before or a deeper one, so ".pro" after a dataset id never matches
//   the project before it.
// - Each match comes back once, at the shallowest place that holds every word: a project whose
//   name matches is one result, not each of its tables.
// - When nothing contains the words as typed, letters in order within one name count instead
//   ("acme-adhoc" finds acme-bq-adhoc), the way the tree filters.

/** Most hits a search returns. */
export const SEARCH_LIMIT = 200;

/** Every part of every word, for highlighting. */
export function searchTerms(needle: string): string[] {
  return norm(needle)
    .split(/[\s.]+/)
    .filter(Boolean);
}

export function searchWords(needle: string): string[][] {
  return norm(needle)
    .split(/\s+/)
    .map((w) => w.split(".").filter(Boolean))
    .filter((w) => w.length > 0);
}

/** inSequence within text[from, to), with no substring made. */
function inSequenceIn(text: string, part: string, from: number, to: number): boolean {
  // A plain walk: indexOf on the joined text would run past `to` (across every later name)
  // whenever a letter is missing here.
  let j = 0;
  const n = part.length;
  let want = part.charCodeAt(0);
  for (let i = from; i < to; i++) {
    if (text.charCodeAt(i) === want) {
      if (++j === n) return true;
      want = part.charCodeAt(j);
    }
  }
  return false;
}

/** `part`'s letters appear in `text` in order (others may sit between them). One indexOf per letter. */
function inSequence(text: string, part: string): boolean {
  let at = -1;
  for (let j = 0; j < part.length; j++) {
    at = text.indexOf(part[j]!, at + 1);
    if (at < 0) return false;
  }
  return true;
}

/** The level the word's last part matched in (parts left to right, same level or deeper), or -1. */
function wordDepth(levels: string[], parts: string[], loose: boolean): number {
  let level = 0;
  for (const part of parts) {
    while (level < levels.length && !(loose ? inSequence(levels[level]!, part) : levels[level]!.includes(part))) level++;
    if (level >= levels.length) return -1;
  }
  return level;
}

export function searchPacked(c: PackedCatalog, needle: string, limit = SEARCH_LIMIT): ObjectNode[] {
  const words = searchWords(needle);
  if (!words.length || !c.count) return [];
  const exact = scan(c, words, limit, false);
  if (exact.length) return exact;
  const loose = words.map((w) => w.filter((p) => p.length >= 3)).filter((w) => w.length);
  return loose.length ? scanLoose(c, loose, limit) : [];
}

/**
 * The letters-in-order fallback, cheaply. Every word's parts are matched along the path levels,
 * letters in order inside one level. What a parent ("proj␁dataset") can do for each word is worked
 * out once per distinct parent (~1 per 25 names): done in the parent (and how deep), or which
 * parts are left over for the object's own name. Per object, only those leftover parts are checked,
 * against its own short name.
 */
function scanLoose(c: PackedCatalog, words: string[][], limit: number): ObjectNode[] {
  // Per parent: -2 not worked out yet; -1 the parent leaves parts for the name; >= 0 the depth
  // at which the parent alone holds every word.
  const parentDepth = new Int32Array(c.parents.length).fill(-2);
  // For parents that leave parts: per word, the parts still to find in the name (the parent's
  // levels hold the parts before them, in order).
  const leftover = new Map<number, string[][] | null>();
  const out: ObjectNode[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < c.count; i++) {
    const p = c.parentOf[i]!;
    let pd = parentDepth[p]!;
    if (pd === -2) {
      const levels = c.parents[p] ? norm(c.parents[p]!).split(SEP) : [];
      pd = 0;
      const rest: string[][] = [];
      for (const w of words) {
        // As many parts as possible along the parent's levels, then the rest must be in the name.
        let level = 0;
        let k = 0;
        for (; k < w.length; k++) {
          while (level < levels.length && !inSequence(levels[level]!, w[k]!)) level++;
          if (level >= levels.length) break;
        }
        if (k === w.length) {
          if (level > pd) pd = level;
          rest.push([]);
        } else rest.push(w.slice(k));
      }
      if (rest.some((r) => r.length)) {
        parentDepth[p] = -1;
        leftover.set(p, rest);
        pd = -1;
      } else parentDepth[p] = pd;
    }
    let path: string[];
    let depth: number;
    if (pd >= 0) {
      // The parent alone matches: report it (once), whatever this name is.
      path = c.parents[p]!.split(SEP);
      depth = pd;
    } else {
      const rest = leftover.get(p);
      if (!rest) continue;
      // The leftover parts, in order, inside this object's own name (its hay after the parent).
      const end = c.hayStarts[i + 1]! - 1;
      const parentLen = c.parents[p] ? c.parents[p]!.length + 1 : 0;
      const a = c.hayStarts[i]! + parentLen;
      let ok = true;
      for (const r of rest) {
        // Several leftover parts of one word must all be in the name (they can't go deeper).
        for (const part of r) {
          if (!inSequenceIn(c.hay, part, a, end)) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (!ok) continue;
      path = pathAt(c, i);
      depth = path.length - 1;
    }
    const at = path.slice(0, depth + 1);
    const key = at.join(SEP);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pd < 0 ? nodeAt(c, i) : placeNode(at));
    if (out.length >= limit) break;
  }
  return out;
}

function scan(c: PackedCatalog, words: string[][], limit: number, loose: boolean): ObjectNode[] {
  const parts = [...new Set(words.flat())].sort((a, b) => b.length - a.length);
  const out: ObjectNode[] = [];
  const seen = new Set<string>();
  // A place already reported covers everything listed under it (entries of a place sit together).
  let covered = "";
  const hay = c.hay;
  const starts = c.hayStarts;
  // Exact: find the longest part once in the joined text and jump to the name it lands in, so
  // names without it are skipped wholesale instead of tested one by one.
  const lead = parts[0]!;
  let nextHit = loose ? 0 : hay.indexOf(lead);
  for (let i = 0; i < c.count; i++) {
    const a = starts[i]!;
    const b = starts[i + 1]! - 1;
    if (!loose) {
      if (nextHit < 0) break;
      if (nextHit >= starts[i + 1]!) {
        // Jump to the name holding the next occurrence (binary search on the offsets).
        let lo = i + 1;
        let hi = c.count - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (starts[mid]! <= nextHit) lo = mid;
          else hi = mid - 1;
        }
        i = lo - 1;
        continue;
      }
      // This name holds the lead part; the next search starts after it.
      nextHit = hay.indexOf(lead, starts[i + 1]!);
    }
    if (covered && hay.startsWith(covered, a)) continue;
    // Quick rejects within this name only (its own text, so a miss never scans past it).
    const own = hay.slice(a, b);
    let ok = true;
    for (const t of parts) {
      if (loose ? !inSequence(own, t) : t !== lead && !own.includes(t)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const levels = own.split(SEP);
    let depth = 0;
    for (const w of words) {
      const d = wordDepth(levels, w, loose);
      if (d < 0) {
        depth = -1;
        break;
      }
      if (d > depth) depth = d;
    }
    if (depth < 0) continue;
    const path = pathAt(c, i);
    const at = path.slice(0, depth + 1);
    if (at.length < path.length) covered = levels.slice(0, at.length).join(SEP) + SEP;
    const key = at.join(SEP);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(at.length === path.length ? nodeAt(c, i) : placeNode(at));
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * What's directly under `parent` (a project's datasets, a dataset's tables): the first `limit`
 * and how many there are. A level known only from deeper entries is listed as a dataset.
 */
export function childrenPacked(c: PackedCatalog, parent: string[], limit: number): { items: ObjectNode[]; total: number } {
  const prefix = norm(parent.join(SEP)) + SEP;
  const depth = parent.length;
  const items: ObjectNode[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let i = 0; i < c.count; i++) {
    if (!c.hay.startsWith(prefix, c.hayStarts[i]!)) continue;
    const path = pathAt(c, i);
    if (path.length <= depth) continue;
    const name = path[depth]!;
    if (seen.has(name)) continue;
    seen.add(name);
    total++;
    if (items.length < limit) items.push(path.length === depth + 1 ? nodeAt(c, i) : placeNode(path.slice(0, depth + 1)));
  }
  return { items, total };
}

/** The type of the object at `path`, or undefined. */
export function typeAt(c: PackedCatalog, path: string[]): ObjectType | undefined {
  const parent = path.slice(0, -1).join(SEP);
  const name = path[path.length - 1];
  for (let i = 0; i < c.count; i++) if (c.parents[c.parentOf[i]!] === parent && nameAt(c, i) === name) return TYPES[c.types[i]!];
  return undefined;
}

/**
 * Where the search's parts appear in `text` ("-" and "_" alike, any case): sorted, merged
 * [start, end) ranges, for highlighting a result the way it was matched.
 */
export function termRanges(text: string, needle: string): [number, number][] {
  const hay = norm(text);
  const ranges: [number, number][] = [];
  for (const t of new Set(searchTerms(needle))) {
    for (let at = hay.indexOf(t); at >= 0; at = hay.indexOf(t, at + 1)) ranges.push([at, at + t.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** A Driver.listAllObjects result as ObjectNodes, packed or not. For tests and small lists only. */
export function catalogObjects(r: { objects?: ObjectNode[]; packed?: PackedCatalog }): ObjectNode[] {
  return r.packed ? unpackCatalog(r.packed) : (r.objects ?? []);
}
