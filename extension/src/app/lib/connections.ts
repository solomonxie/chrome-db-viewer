// Loading, saving and opening connections. Secrets are resolved here and handed to the
// driver in options; they are never written back to IndexedDB.

import type { ConnectionConfig, Driver } from "@core/types";
import { createDriver } from "@core/registry";
import { createDemoDriver, DEMO_CONNECTION, DEMO_CONNECTION_ID, isDemo } from "../demo/demoDriver";
import * as db from "../store/db";
import { copySecret, forgetSecret, readSecret, type SecretMode } from "../store/secrets";
import { moveToTrash } from "../store/trash";
import { forgetSchemaCache } from "../store/schemaCache";
import { forgetCatalog } from "../store/catalogClient";
import { ENGINE } from "./format";
import { openConnectionTab } from "./route";
import { loadShowDemo } from "./demoSetting";
import { devConnections, isDevConnectionId } from "./devConnections";

export type { SavedConnection } from "../store/db";

export async function listConnections(): Promise<db.SavedConnection[]> {
  let rows: db.SavedConnection[] = [];
  try {
    rows = await db.getAll("connections");
  } catch {
    /* IndexedDB unavailable (tests, private mode) */
  }
  // A dev connection's order, favorites and last use live in IndexedDB on top of the file's settings.
  const local = new Map(rows.filter((r) => isDevConnectionId(r.id)).map((r) => [r.id, r]));
  const dev = (await devConnections()).map((c) => withLocal(c, local.get(c.id)));
  const saved = [...rows.filter((r) => r.id !== DEMO_CONNECTION_ID && !isDevConnectionId(r.id)), ...dev];
  // Settings → Connections can hide the demo; a #c_demo link still opens it (loadConnection).
  if (!(await loadShowDemo())) return saved;
  const demo: db.SavedConnection = { ...DEMO_CONNECTION, group: "Demo", createdAt: 0 };
  return [...saved, demo];
}

export async function loadConnection(id: string): Promise<db.SavedConnection | undefined> {
  if (id === DEMO_CONNECTION_ID) return { ...DEMO_CONNECTION, group: "Demo", createdAt: 0 };
  if (isDevConnectionId(id)) {
    const dev = (await devConnections()).find((c) => c.id === id);
    const local = await db.get("connections", id).catch(() => undefined);
    return dev ? withLocal(dev, local) : undefined;
  }
  return db.get("connections", id);
}

function withLocal(dev: db.SavedConnection, local: db.SavedConnection | undefined): db.SavedConnection {
  return { ...dev, favorites: local?.favorites, lastUsedAt: local?.lastUsedAt, order: local?.order };
}

export async function saveConnection(cfg: db.SavedConnection): Promise<void> {
  if (cfg.id === DEMO_CONNECTION_ID) return;
  await db.put("connections", cfg);
}

/**
 * Opens a connection in its one tab (focusing it when it's already open) and records when it
 * was last used. The tab opens first, while the click still counts as a user gesture for the
 * window.open fallback.
 */
export async function openConnection(c: db.SavedConnection): Promise<void> {
  await openConnectionTab(c.id);
  if (!isDemo(c)) await saveConnection({ ...c, lastUsedAt: Date.now() }).catch(() => {});
}

/** Order inside a group, shared by the popup, the pickers and Settings: the order set in
 *  Settings › Connections, then (never ordered) oldest first, then name. */
export function compareConnections(a: db.SavedConnection, b: db.SavedConnection): number {
  const oa = a.order ?? Infinity;
  const ob = b.order ?? Infinity;
  if (oa !== ob) return oa < ob ? -1 : 1;
  return (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.name.localeCompare(b.name);
}

/**
 * Moves a connection to place `to` (0-based) in its group and saves the group's new order
 * (0, 1, 2 … for every connection in it, so never-ordered ones get a place too). Returns the
 * list with the moved group updated, or null when nothing changes.
 */
export async function moveConnection(all: db.SavedConnection[], id: string, to: number): Promise<db.SavedConnection[] | null> {
  const c = all.find((x) => x.id === id);
  if (!c || isDemo(c)) return null;
  const group = all.filter((x) => listGroupOf(x) === listGroupOf(c) && !isDemo(x)).sort(compareConnections);
  const from = group.findIndex((x) => x.id === id);
  const at = Math.max(0, Math.min(group.length - 1, to));
  if (at === from) return null;
  group.splice(from, 1);
  group.splice(at, 0, c);
  const changed = group.map((x, k) => ({ ...x, order: k }));
  for (const x of changed) if (x.order !== all.find((y) => y.id === x.id)?.order) await saveConnection(x);
  const byId = new Map(changed.map((x) => [x.id, x]));
  return all.map((x) => byId.get(x.id) ?? x);
}

/** The group a connection is listed under: its own group, else its engine ("PostgreSQL",
 *  "BigQuery" …), so connections of one engine sit together. */
export function listGroupOf(c: db.SavedConnection): string {
  if (isDemo(c)) return "Demo";
  return c.group?.trim() || (ENGINE[c.driver]?.name ?? c.driver);
}

/** Group order shared by the popup, the pickers and Settings: A-Z, Demo last. */
export function compareGroups(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "Demo") return 1;
  if (b === "Demo") return -1;
  return a.localeCompare(b);
}

/** Every secret ref a connection uses: `c_<id>` and `c_<id>_<what>` (refresh token, key, SSH key). */
export function connectionSecretRefs(c: db.SavedConnection): string[] {
  const out = new Set<string>();
  const own = `c_${c.id}`;
  if (c.secretRef) out.add(c.secretRef);
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v === own || v.startsWith(own + "_")) out.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(c.options);
  return [...out];
}

/** Moves a connection to the Trash, with its saved password, so it can be restored as it was. */
export async function deleteConnection(id: string): Promise<void> {
  const c = await db.get("connections", id);
  if (!c) return;
  await moveToTrash({ kind: "connection", name: c.name, where: ENGINE[c.driver]?.name ?? c.driver, rows: [{ store: "connections", row: c }] }, connectionSecretRefs(c));
  await db.del("connections", id);
  // The copy in the Trash keeps the values; the live refs go, as a deleted connection's would.
  for (const ref of connectionSecretRefs(c)) await forgetSecret(ref);
  await forgetSchemaCache(id);
  await forgetCatalog(id);
}

/**
 * A copy of `c` saved under a new id, named "<name> copy". Its secret refs (password, token,
 * key, refresh token, SSH key: all `c_<id>` or `c_<id>_<what>`) are renamed to the new id and
 * their values copied, so the copy connects without asking again. Secrets typed only for one
 * session live in the tab they were typed in, so from another page those can't be copied;
 * `missingSecret` says the copy will ask for its password.
 */
export async function duplicateConnection(c: db.SavedConnection): Promise<{ copy: db.SavedConnection; missingSecret: boolean }> {
  const id = db.uid();
  const oldRef = `c_${c.id}`;
  const refs = new Map<string, string>();
  const rename = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v !== oldRef && !v.startsWith(oldRef + "_")) return v;
      const to = `c_${id}` + v.slice(oldRef.length);
      refs.set(v, to);
      return to;
    }
    if (Array.isArray(v)) return v.map(rename);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rename(x)]));
    return v;
  };
  const copy: db.SavedConnection = {
    ...c,
    id,
    name: `${c.name} copy`,
    options: rename(c.options) as db.SavedConnection["options"],
    secretRef: c.secretRef ? (rename(c.secretRef) as string) : undefined,
    createdAt: Date.now(),
    lastUsedAt: undefined,
    order: c.order === undefined ? undefined : c.order + 0.5,
    favorites: undefined,
  };
  let missingSecret = false;
  for (const [from, to] of refs) {
    const ok = await copySecret(from, to);
    if (!ok && from === c.secretRef && needsSecret(c)) missingSecret = true;
  }
  await saveConnection(copy);
  return { copy, missingSecret };
}

/** The connection's settings as a .dbui.json download: no secrets, no per-browser state. */
export function exportConnection(c: db.SavedConnection): void {
  const rest: Partial<db.SavedConnection> = { ...c };
  delete rest.secretRef;
  delete rest.lastUsedAt;
  delete rest.order;
  delete rest.favorites;
  const blob = new Blob([JSON.stringify({ dbui: "connection", version: 1, connection: rest }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${c.name.replace(/[^\w.-]+/g, "_") || "connection"}.dbui.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function secretMode(cfg: ConnectionConfig): SecretMode {
  const m = cfg.options.secretMode;
  return m === "browser" || m === "keychain" ? m : "session";
}

export function needsSecret(cfg: ConnectionConfig): boolean {
  return !!cfg.secretRef && cfg.options.noSecret !== true;
}

/** Resolves the stored secret; null when the user has to type it this session. */
export async function resolveSecret(cfg: ConnectionConfig): Promise<string | null> {
  if (!cfg.secretRef) return null;
  try {
    return await readSecret(cfg.secretRef, secretMode(cfg));
  } catch {
    return null;
  }
}

export async function openDriver(cfg: ConnectionConfig): Promise<Driver> {
  if (isDemo(cfg)) return createDemoDriver();
  return createDriver(cfg.driver);
}

/** Config passed to driver.connect(): secret added under options.secret, in memory only. */
export function withSecret(cfg: ConnectionConfig, secret: string | null): ConnectionConfig {
  return secret === null ? cfg : { ...cfg, options: { ...cfg.options, secret } };
}

export function connectionSubtitle(cfg: ConnectionConfig): string {
  const o = cfg.options;
  const s = (k: string) => (typeof o[k] === "string" || typeof o[k] === "number" ? String(o[k]) : "");
  switch (cfg.driver) {
    case "bigquery":
      return [s("projectId") || s("project"), s("dataset")].filter(Boolean).join(" : ") || "No project set";
    case "clickhouse":
      return [s("url").replace(/^https?:\/\//, ""), s("database")].filter(Boolean).join(" : ");
    case "duckdb":
    case "sqlite":
    case "file":
      return s("fileName") || s("path") || "local file";
    default: {
      const host = s("host") ? `${s("host")}${s("port") ? ":" + s("port") : ""}` : "";
      return [host, s("database")].filter(Boolean).join(" : ");
    }
  }
}

/** Parses postgres://user@host:5432/db, redis://, clickhouse(s)://, http(s):// URLs. */
export function parseConnectionUrl(url: string): Partial<ConnectionConfig> | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const proto = u.protocol.replace(/:$/, "");
  const user = decodeURIComponent(u.username);
  const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
  const name = u.hostname || "connection";
  if (proto === "postgres" || proto === "postgresql") {
    return { driver: "postgres", name, options: { host: u.hostname, port: Number(u.port || 5432), user, database: db } };
  }
  if (proto === "redis" || proto === "rediss") {
    return { driver: "redis", name, options: { host: u.hostname, port: Number(u.port || 6379), user, database: db || "0", tls: proto === "rediss" } };
  }
  if (proto === "clickhouse" || proto === "clickhouses" || proto === "http" || proto === "https") {
    const secure = proto === "https" || proto === "clickhouses";
    const port = u.port || (secure ? "8443" : "8123");
    return {
      driver: "clickhouse",
      name,
      options: { url: `${secure ? "https" : "http"}://${u.hostname}:${port}`, user: user || "default", database: db || "default", protocol: "http" },
    };
  }
  return null;
}
