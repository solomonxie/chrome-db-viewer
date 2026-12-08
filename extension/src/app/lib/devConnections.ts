// Local dev page only (`npx vite`): connections the dev server lists from the untracked
// extension/.dev/connections.json, signed in with the developer's own gcloud login
// (auth method "dev-gcloud"). In the built extension import.meta.env.DEV is false and this is empty.

import type { SavedConnection } from "../store/db";

export const DEV_CONNECTIONS_URL = "/__dev/connections";

/** Read on every call (a small local file), so edits to it show without reloading the page. */
export function devConnections(): Promise<SavedConnection[]> {
  if (!import.meta.env.DEV || typeof fetch === "undefined" || typeof location === "undefined" || !location.protocol.startsWith("http")) {
    return Promise.resolve([]);
  }
  return fetch(DEV_CONNECTIONS_URL, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : []))
    .then((list: unknown) => (Array.isArray(list) ? (list as SavedConnection[]) : []))
    .catch(() => []);
}

export const isDevConnectionId = (id: string) => id.startsWith("dev_");
