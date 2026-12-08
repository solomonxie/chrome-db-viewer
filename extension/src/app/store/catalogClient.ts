// The page's side of the catalog worker. One worker for the page, shared by its connections.
// Where Worker isn't available (tests), the same functions run in-process.

import type { ObjectNode } from "@core/types";
import type { PackedCatalog } from "@core/catalog";
import type { CatalogEnvelope, CatalogInfo, CatalogReply, CatalogRequest, CatalogResult } from "./catalogProtocol";

export type { CatalogInfo };

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (r: CatalogResult) => void; reject: (e: Error) => void }>();

function useWorker(): Worker | null {
  if (worker) return worker;
  if (typeof Worker === "undefined" || typeof window === "undefined" || !("indexedDB" in globalThis)) return null;
  try {
    worker = new Worker(new URL("./catalogWorker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  worker.onmessage = (ev: MessageEvent<CatalogReply>) => {
    const p = pending.get(ev.data.seq);
    if (!p) return;
    pending.delete(ev.data.seq);
    if (ev.data.ok) p.resolve(ev.data.result);
    else p.reject(new Error(ev.data.error));
  };
  worker.onerror = (ev) => {
    const err = new Error(ev.message || "Catalog worker failed");
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    worker = null;
  };
  return worker;
}

/** Whether the list lives in a worker (false: in this page, as in tests). */
export const catalogInWorker = () => !!useWorker();

async function call(req: CatalogRequest, transfer: Transferable[] = []): Promise<CatalogResult> {
  const w = useWorker();
  if (!w) {
    const { handleCatalog } = await import("./catalogCore");
    return handleCatalog(req);
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const env: CatalogEnvelope = { seq: id, req };
    w.postMessage(env, transfer);
  });
}

export const loadCatalog = (id: string) => call({ op: "load", id }) as Promise<CatalogInfo>;

/** Hands a fresh list to the worker; its arrays move there (transferred), so the page lets go of them. */
const buffers = (p: PackedCatalog) => [p.starts.buffer, p.parentOf.buffer, p.types.buffer, p.kids.buffer, p.hayStarts.buffer] as Transferable[];

export function putCatalog(id: string, packed: PackedCatalog, notes: string[], at: number, scope?: string): Promise<CatalogInfo> {
  return call({ op: "put", id, packed, notes, at, scope }, worker ? buffers(packed) : []) as Promise<CatalogInfo>;
}

/** What a listing in progress has so far (a builder snapshot): searchable, not saved. */
export function putPartialCatalog(id: string, packed: PackedCatalog): Promise<CatalogInfo> {
  return call({ op: "partial", id, packed }, worker ? buffers(packed) : []) as Promise<CatalogInfo>;
}

export const searchCatalogIn = (id: string, needle: string, limit: number) => call({ op: "search", id, needle, limit }) as Promise<ObjectNode[]>;

export const childrenOfIn = (id: string, path: string[], limit: number) => call({ op: "children", id, path, limit }) as Promise<{ items: ObjectNode[]; total: number }>;

export const closeCatalog = (id: string) => void call({ op: "close", id }).catch(() => {});

export const forgetCatalog = (id: string) => call({ op: "forget", id }).then(() => undefined);
