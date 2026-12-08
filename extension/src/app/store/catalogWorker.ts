// The catalog worker: holds each open connection's packed list of every object name, off the
// page's thread and heap, and answers the Schema pane's searches (catalogProtocol.ts).

import type { CatalogEnvelope, CatalogReply } from "./catalogProtocol";
import { handleCatalog } from "./catalogCore";

self.onmessage = async (ev: MessageEvent<CatalogEnvelope>) => {
  const { seq, req } = ev.data;
  let reply: CatalogReply;
  try {
    reply = { seq, ok: true, result: await handleCatalog(req) };
  } catch (e) {
    reply = { seq, ok: false, error: (e as Error).message || String(e) };
  }
  (self as unknown as Worker).postMessage(reply);
};
