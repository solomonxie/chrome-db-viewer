// What the catalog worker does, as plain functions: the worker (catalogWorker.ts) runs these off
// the page; tests and pages without Worker run them in-process (catalogClient.ts).

import { childrenPacked, EMPTY_CATALOG, searchPacked, type PackedCatalog } from "@core/catalog";
import type { CatalogInfo, CatalogRequest, CatalogResult } from "./catalogProtocol";
import { forgetSchemaCatalog, readSchemaCatalog, writeSchemaCatalog } from "./schemaCatalog";

interface Held {
  packed: PackedCatalog;
  notes: string[];
  at: number;
  scope?: string;
}

const held = new Map<string, Held>();

const info = (h: Held | undefined): CatalogInfo => ({ count: h?.packed.count ?? 0, notes: h?.notes ?? [], at: h?.at ?? 0, scope: h?.scope });

export async function handleCatalog(req: CatalogRequest): Promise<CatalogResult> {
  switch (req.op) {
    case "load": {
      if (!held.has(req.id)) {
        const row = await readSchemaCatalog(req.id);
        // Rows saved before the packed form ({objects}) have no `packed`: listed again.
        if (row?.packed) held.set(req.id, { packed: row.packed, notes: row.notes, at: row.at, scope: row.scope });
      }
      return info(held.get(req.id));
    }
    case "put": {
      const h = { packed: req.packed, notes: req.notes, at: req.at, scope: req.scope };
      held.set(req.id, h);
      await writeSchemaCatalog({ id: req.id, ...h });
      return info(h);
    }
    case "partial": {
      // at 0: not a finished listing, so the page keeps saying it's still listing.
      const h = { packed: req.packed, notes: [], at: 0 };
      held.set(req.id, h);
      return info(h);
    }
    case "search":
      return searchPacked(held.get(req.id)?.packed ?? EMPTY_CATALOG, req.needle, req.limit);
    case "children":
      return childrenPacked(held.get(req.id)?.packed ?? EMPTY_CATALOG, req.path, req.limit);
    case "close":
      held.delete(req.id);
      return null;
    case "forget":
      held.delete(req.id);
      await forgetSchemaCatalog(req.id);
      return null;
  }
}
