// Messages between the page and the catalog worker (catalogWorker.ts). The worker holds each
// connection's packed list of every object name (src/core/catalog.ts), saves and loads it, and
// answers searches, so the page never holds millions of names.

import type { ObjectNode } from "@core/types";
import type { PackedCatalog } from "@core/catalog";

export interface CatalogInfo {
  /** Names in the list; 0 when there's none yet. */
  count: number;
  notes: string[];
  /** When it was listed; 0 when never. */
  at: number;
  /** Driver.catalogScope() when it was listed; a different one now means list again. */
  scope?: string;
}

export type CatalogRequest =
  /** Load the saved list for this connection (once per open); answers its info. */
  | { op: "load"; id: string }
  /** A freshly listed catalog: keep it, save it; answers its info. */
  | { op: "put"; id: string; packed: PackedCatalog; notes: string[]; at: number; scope?: string }
  /** What a listing in progress has so far: held for searches, not saved. */
  | { op: "partial"; id: string; packed: PackedCatalog }
  | { op: "search"; id: string; needle: string; limit: number }
  | { op: "children"; id: string; path: string[]; limit: number }
  /** Drop the list from memory (the connection tab closed); the saved copy stays. */
  | { op: "close"; id: string }
  /** Drop it from memory and storage (the connection was deleted). */
  | { op: "forget"; id: string };

export type CatalogResult = CatalogInfo | ObjectNode[] | { items: ObjectNode[]; total: number } | null;

export interface CatalogEnvelope {
  seq: number;
  req: CatalogRequest;
}

export type CatalogReply = { seq: number; ok: true; result: CatalogResult } | { seq: number; ok: false; error: string };
