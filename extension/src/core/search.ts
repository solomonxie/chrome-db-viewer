// Schema search over a list of ObjectNodes: packs them (src/core/catalog.ts) and searches that.
// The app keeps the packed form itself; this is for callers and tests with a plain list.

import type { ObjectNode } from "./types";
import { childrenPacked, packCatalog, searchPacked, type PackedCatalog } from "./catalog";

export { SEARCH_LIMIT, searchTerms, searchWords, termRanges } from "./catalog";

const packs = new WeakMap<ObjectNode[], PackedCatalog>();

function packed(objects: ObjectNode[]): PackedCatalog {
  let c = packs.get(objects);
  if (!c) {
    c = packCatalog(objects);
    packs.set(objects, c);
  }
  return c;
}

export function searchCatalog(objects: ObjectNode[], needle: string, limit?: number): ObjectNode[] {
  return searchPacked(packed(objects), needle, limit);
}

export function childrenIn(objects: ObjectNode[], parent: string[], limit: number): { items: ObjectNode[]; total: number } {
  return childrenPacked(packed(objects), parent, limit);
}
